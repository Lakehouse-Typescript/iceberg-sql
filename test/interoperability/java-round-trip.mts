import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';
import { icebergRestCatalog, SqlSession } from 'iceberg-sql';
import { RestCatalog } from 'iceberg-typescript/rest';

const classpath = process.env.ICEBERG_INTEROP_JAVA_CLASSPATH;
const restUrl = process.env.ICEBERG_REST_TEST_URL;
assert(
  classpath && restUrl,
  'Run the Java exchange through npm run test:interop:reference',
);
const referenceTimeout = Number(
  process.env.ICEBERG_INTEROP_JAVA_TIMEOUT_MS ?? '60000',
);
assert(
  Number.isInteger(referenceTimeout) &&
    referenceTimeout > 0 && referenceTimeout <= 2_147_483_647,
  'ICEBERG_INTEROP_JAVA_TIMEOUT_MS must be a positive 32-bit integer',
);
const referenceClasspath = classpath;
const url = restUrl;

const run = promisify(execFile);
const java = process.env.JAVA_HOME
  ? join(process.env.JAVA_HOME, 'bin', 'java')
  : 'java';
const exactId = 9_007_199_254_740_993n;
const seed = [
  [2n, 'north', 'keep'],
  [exactId, 'west', 'seed'],
];

async function javaFixture(context: TestContext, version: 1 | 2 | 3) {
  const namespace = 'java_interop_' + randomUUID().replaceAll('-', '');
  const options = { allowLocalFileIO: true };
  const observer = await RestCatalog.connect(url, options);
  await observer.createNamespace([namespace]);
  context.after(async () => {
    for await (const id of observer.iterateTables([namespace])) {
      await observer.dropTable(id, { purge: true });
    }
    await observer.dropNamespace([namespace]);
  });
  const reference = async (
    command: string,
    ...args: string[]
  ): Promise<unknown> => {
    const start = performance.now();
    try {
      const { stdout } = await run(
        java,
        [
          '-cp',
          referenceClasspath,
          'IcebergJavaExchange',
          command,
          url,
          namespace,
          ...args,
        ],
        { timeout: referenceTimeout },
      );
      if (stdout.trim()) {
        return JSON.parse(stdout);
      }
    } catch (cause) {
      const elapsed = Math.round(performance.now() - start);
      throw new Error(
        `Java Iceberg v${version} ${command} failed after ${elapsed} ms ` +
          `(timeout ${referenceTimeout} ms)`,
        { cause },
      );
    }
  };
  await reference('seed', String(version));
  const session = async (fetcher?: typeof fetch) =>
    new SqlSession().attachCatalog(
      'lake',
      icebergRestCatalog(
        await RestCatalog.connect(url, { ...options, fetch: fetcher }),
      ),
      [namespace],
    );
  return { namespace, reference, session };
}

async function head(sql: SqlSession): Promise<bigint> {
  const { rows } = await sql.query(
    "SELECT snapshot_id FROM orders.refs WHERE name = 'main'",
  );
  const id = rows[0]?.[0];
  assert(typeof id === 'bigint', 'Expected the current snapshot ID');
  return id;
}

function expectedSnapshot(
  id: bigint,
  parent: bigint | null,
  count: number,
  rows: (bigint | string)[][],
) {
  return {
    id: id.toString(),
    parent: parent?.toString() ?? null,
    count,
    rows: rows.map((row) => row.map(String)),
  };
}

const versions: readonly (1 | 2 | 3)[] = [1, 2, 3];
for (const version of versions) {
  test(
    'Java v' +
      `${version}` +
      ' seeds partitioned Avro and Parquet data and reads a SQL ' +
      'MERGE',
    async (context) => {
      const fixture = await javaFixture(context, version);
      const sql = await fixture.session();
      const first = await head(sql);
      assert.deepEqual(
        (await sql.query('SELECT * FROM orders ORDER BY id')).rows,
        seed,
      );
      assert.deepEqual(
        await fixture.reference('inspect'),
        expectedSnapshot(first, null, 1, seed),
      );

      const merged = await sql.execute(
        'MERGE INTO orders AS target\n' +
          "      USING (VALUES ($1, 'east', 'merged'), (7, 'west', " +
          "'created')) AS source(id, region, note)\n" +
          '      ON target.id = source.id\n' +
          '      WHEN MATCHED THEN UPDATE SET region = ' +
          'source.region, note = source.note\n' +
          '      WHEN NOT MATCHED THEN INSERT (id, region, note) ' +
          'VALUES (source.id, source.region, source.note)',
        {
          parameters: [exactId],
        },
      );
      const current = await head(sql);
      const rows = [
        [2n, 'north', 'keep'],
        [7n, 'west', 'created'],
        [exactId, 'east', 'merged'],
      ];
      assert(merged.kind === 'write');
      assert.equal(merged.operation, 'merge');
      assert(merged.metadataLocation);
      assert.notEqual(current, first);
      assert.deepEqual(
        await fixture.reference('inspect'),
        expectedSnapshot(current, first, 2, rows),
      );
      assert.deepEqual(
        await fixture.reference('inspect', first.toString()),
        expectedSnapshot(first, null, 2, seed),
      );
      assert.deepEqual(
        (await sql.query('SELECT * FROM orders ORDER BY id')).rows,
        rows,
      );
      assert.deepEqual(
        (
          await sql.query(
            'SELECT * FROM orders VERSION AS OF $1 ORDER BY id',
            {
              parameters: [first],
            },
          )
        ).rows,
        seed,
      );
    },
  );
}

test('a concurrent Java overwrite conflicts with a SQL MERGE and preserves both published snapshots', async (context) => {
  const fixture = await javaFixture(context, 3);
  const statuses: number[] = [];
  const path = `/namespaces/${fixture.namespace}/tables/orders`;
  const sql = await fixture.session(async (resource, init) => {
    const url = new URL(
      resource instanceof Request ? resource.url : resource,
    );
    if (!url.pathname.endsWith(path) || init?.method !== 'POST') {
      return fetch(resource, init);
    }
    if (!statuses.length) {
      await fixture.reference('overwrite');
    }
    const response = await fetch(resource, init);
    statuses.push(response.status);
    return response;
  });
  const first = await head(sql);
  await assert.rejects(
    sql.execute(
      'MERGE INTO orders AS target USING (VALUES ($1), (7)) AS ' +
        'source(id)\n' +
        '    ON target.id = source.id\n' +
        "    WHEN MATCHED THEN UPDATE SET note = 'sql'\n" +
        '    WHEN NOT MATCHED THEN INSERT (id, region, note) ' +
        "VALUES (source.id, 'east', 'sql')",
      {
        parameters: [exactId],
      },
    ),
    { icebergCode: 'COMMIT_CONFLICT' },
  );
  assert.deepEqual(statuses, [409]);

  const current = await head(sql);
  const rows = [
    [2n, 'north', 'keep'],
    [exactId, 'west', 'java'],
  ];
  assert.notEqual(current, first);
  assert.deepEqual(
    await fixture.reference('inspect'),
    expectedSnapshot(current, first, 2, rows),
  );
  assert.deepEqual(
    await fixture.reference('inspect', first.toString()),
    expectedSnapshot(first, null, 2, seed),
  );
  assert.deepEqual(
    (await sql.query('SELECT * FROM orders ORDER BY id')).rows,
    rows,
  );
  assert.deepEqual(
    (
      await sql.query('SELECT * FROM orders VERSION AS OF $1 ORDER BY id', {
        parameters: [first],
      })
    ).rows,
    seed,
  );
});
