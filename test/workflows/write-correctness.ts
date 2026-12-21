import assert from 'node:assert/strict';
import {
  binary, decimal, file, getSqlErrorCode, icebergLocalCatalog, SqlSession, time,
  timestamp,
} from '../../src/index.ts';
import type {
  IcebergLocalCatalog, SqlStruct, SqlVariant,
  SqlMap, SqlValue,
} from '../../src/index.ts';
import { partitionFields } from '../../src/iceberg/table-metadata.ts';
import { registerWritable, rows } from './lake.ts';
import type { Lake, Workflow } from './lake.ts';
import { openSqlite } from './sql-features.ts';
import { isList, isRecord } from '../helpers/fixture-values.ts';

interface PlannedDataFile {
  readonly file: {
    readonly columnFiles?: readonly unknown[];
    readonly recordCount?: bigint;
    readonly deletionVector?: { readonly cardinality?: bigint };
  };
}

interface FilePlanningTable {
  planFiles(): Promise<readonly PlannedDataFile[]>;
}

function hasFilePlanningTable(value: unknown): value is FilePlanningTable {
  return isRecord(value) && typeof value.planFiles === 'function';
}

async function withCatalog(
  lake: Lake,
  name: string,
  work: (sql: SqlSession, catalog: IcebergLocalCatalog) => Promise<void>,
) {
  const catalog = await openSqlite(
    lake.path(name + '.db'), lake.path(name + '-warehouse'),
  );
  try {
    const sql = new SqlSession().attachCatalog(
      'lake', icebergLocalCatalog(catalog), ['app'],
    );
    await sql.execute('CREATE NAMESPACE lake.app');
    await work(sql, catalog);
  } finally {
    catalog.close();
  }
}

export const writeCorrectness: Workflow[] = [
  {
    id: 59,
    title: 'Apply unmatched nullable MERGE keys in one snapshot',
    async run(lake) {
      const target = await (await lake.create('null-merge', [
        ['id', 'int', false], ['part', 'int'], ['label', 'string'],
      ])).append([
        { id: null, part: 1, label: 'old null' },
        { id: 1, part: 1, label: 'old match' },
      ]);
      const sql = registerWritable(new SqlSession(), 'target', target);
      await sql.execute(
        "MERGE INTO target t USING (VALUES (NULL, 1, 'a'), " +
        "(NULL, 1, 'b'), (1, 1, 'matched')) s(id, part, label) " +
        'ON t.id = s.id AND t.part = s.part ' +
        'WHEN MATCHED THEN UPDATE SET label = s.label ' +
        'WHEN NOT MATCHED BY SOURCE THEN DELETE ' +
        'WHEN NOT MATCHED THEN INSERT VALUES (s.id, s.part, s.label)',
      );
      await rows(sql, 'SELECT id, label FROM target ORDER BY label', [
        [null, 'a'], [null, 'b'], [1, 'matched'],
      ]);
      await rows(sql, 'SELECT COUNT(*) FROM target.snapshots', [[2n]]);
      await sql.execute(
        "MERGE INTO target t USING (VALUES (NULL, 1, 'c')) " +
        's(id, part, label) ON t.id = s.id ' +
        'WHEN NOT MATCHED THEN INSERT VALUES (s.id, s.part, s.label)',
      );
      await rows(sql, 'SELECT id, label FROM target ORDER BY label', [
        [null, 'a'], [null, 'b'], [null, 'c'], [1, 'matched'],
      ]);
    },
  },
  {
    id: 47,
    title: 'Keep MERGE comparisons exact through publication',
    async run(lake) {
      const target = await (await lake.create('exact-merge', [
        ['id', 'int'], ['label', 'string', false],
      ])).append([{ id: 1, label: 'original' }]);
      const sql = registerWritable(new SqlSession(), 'target', target);
      const update = (input: string) => sql.execute(
        `MERGE INTO target t USING (VALUES ${input}) s(id) ON t.id = s.id ` +
        "WHEN MATCHED THEN UPDATE SET label = 'updated'",
      );
      await update('(1.9)');
      await rows(sql, 'SELECT id, label FROM target', [[1, 'original']]);
      await rows(sql, 'SELECT COUNT(*) FROM target.snapshots', [[1n]]);
      await update('(1.0), (1.9)');
      await rows(sql, 'SELECT id, label FROM target', [[1, 'updated']]);
      await rows(sql, 'SELECT COUNT(*) FROM target.snapshots', [[2n]]);
      await assert.rejects(sql.execute(
        "MERGE INTO target t USING (SELECT '1' AS id WHERE FALSE) s " +
        'ON t.id = s.id WHEN NOT MATCHED BY SOURCE THEN DELETE',
      ), /cannot compare string with integer exactly/);
      await rows(
        sql, "SELECT id FROM target WHERE id IN (1, CAST('bad' AS INT))", [[1]],
      );
      await rows(sql, 'SELECT id, label FROM target', [[1, 'updated']]);
      await rows(sql, 'SELECT COUNT(*) FROM target.snapshots', [[2n]]);
    },
  },
  {
    id: 48,
    title: 'Bind quoted dots as part of a single table name',
    async run(lake) {
      await withCatalog(lake, 'quoted-tables', async (sql) => {
        await sql.execute('CREATE NAMESPACE lake.app.a');
        await sql.execute('CREATE TABLE lake.app.`a.b` AS SELECT 1 AS id');
        await sql.execute('CREATE TABLE lake.app.a.b AS SELECT 2 AS id');
        await rows(sql, 'SELECT x.id, y.id FROM lake.app.`a.b` x ' +
          'CROSS JOIN lake.app.a.b y', [[1, 2]]);
        await sql.execute(
          'INSERT INTO lake.app.a.b SELECT id FROM lake.app.`a.b`',
        );
        await rows(sql, 'SELECT id FROM lake.app.a.b ORDER BY id', [[1], [2]]);
        await rows(sql, 'SELECT id FROM lake.app.`a.b`', [[1]]);
        await rows(sql, 'SELECT COUNT(*) FROM lake.app.a.b.snapshots', [[2n]]);
      });
    },
  },
  {
    id: 49,
    title: 'Write defaults and bind mixed-case columns consistently',
    async run(lake) {
      await withCatalog(lake, 'field-defaults', async (sql, catalog) => {
        const defaults = {
          'initial-default': 'old', 'write-default': 'automatic',
        };
        await catalog.createTable(
          { namespace: ['app'], name: 'items' },
          {
            type: 'struct',
            'schema-id': 0,
            fields: [
              { id: 1, name: 'Id', type: 'int', required: true },
              { id: 2, name: 'Active', type: 'boolean', required: false },
              { id: 3, name: 'Label', type: 'string', required: true,
                ...defaults },
              { id: 4, name: 'Mixed', type: 'string', required: false },
              {
                id: 5, name: 'details', required: false,
                type: { type: 'struct', fields: [
                  { id: 6, name: 'note', type: 'string', required: false,
                    ...defaults },
                ] },
              },
            ],
          },
          { formatVersion: 3 },
        );
        await sql.execute(
          'INSERT INTO items (id, active, details) VALUES (1, TRUE, $1)',
          { parameters: [{ kind: 'struct', fields: {} }] },
        );
        await rows(sql, 'SELECT id FROM items WHERE active', [[1]]);
        await sql.execute("UPDATE items SET mixed = 'patched' WHERE active");
        await sql.execute(
          'MERGE INTO items t USING (VALUES (2)) s(id) ON t.id = s.id ' +
          'WHEN NOT MATCHED THEN INSERT (ID, ACTIVE, MiXeD, details) ' +
          "VALUES (s.id, FALSE, 'inserted', $1)",
          { parameters: [{ kind: 'struct', fields: { note: null } }] },
        );
        await assert.rejects(sql.execute(
          'MERGE INTO items t USING (VALUES (3)) s(id) ON t.id = s.id ' +
          'WHEN NOT MATCHED THEN INSERT (id, mixed, `Mixed`) ' +
          "VALUES (s.id, 'one', 'two')",
        ), /Mutation target columns must be unique/);
        await rows(
          sql, 'SELECT id, label, mixed, details.note FROM items ORDER BY id',
          [[1, 'automatic', 'patched', 'automatic'],
            [2, 'automatic', 'inserted', null]],
        );
        await rows(sql, 'SELECT COUNT(*) FROM items.snapshots', [[3n]]);
      });
    },
  },
  {
    id: 50,
    title: 'Reject map keys that collide after conversion',
    async run(lake) {
      await withCatalog(lake, 'map-keys', async (sql, catalog) => {
        await sql.execute(
          'CREATE TABLE items (id INT, pairs MAP<INT, STRING>)',
        );
        await sql.execute('INSERT INTO items (id) VALUES (1)');
        await assert.rejects(
          sql.execute('INSERT INTO items VALUES (2, $1)', {
            parameters: [{
              kind: 'map',
              entries: [[decimal('1.1'), 'first'], [decimal('1.9'), 'second']],
            }],
          }),
          /Iceberg map keys must be unique/,
        );
        await rows(sql, 'SELECT id FROM items', [[1]]);
        await rows(sql, 'SELECT COUNT(*) FROM items.snapshots', [[1n]]);
        await sql.execute('INSERT INTO items VALUES (2, $1)', {
          parameters: [{
            kind: 'map',
            entries: [[decimal('1.1'), 'first'], [decimal('2.9'), 'second']],
          }],
        });
        await rows(sql, 'SELECT pairs FROM items WHERE id = 2', [[{
          kind: 'map', entries: [[1, 'first'], [2, 'second']],
        }]]);
        await sql.execute('CREATE TABLE zeros (pairs MAP<DOUBLE, INT>)');
        await sql.execute('INSERT INTO zeros VALUES ($1)', {
          parameters: [{ kind: 'map', entries: [[-0, 1], [0, 2]] }],
        });
        await rows(sql, 'SELECT pairs FROM zeros', [[{
          kind: 'map', entries: [[-0, 1], [0, 2]],
        }]]);
        const defaults = {
          'initial-default': 'A', 'write-default': 'A',
        };
        await catalog.createTable(
          { namespace: ['app'], name: 'compound' },
          {
            type: 'struct',
            'schema-id': 0,
            fields: [{
              id: 1, name: 'pairs', required: true,
              type: {
                type: 'map', 'key-id': 2, 'value-id': 4,
                key: { type: 'struct', fields: [{
                  id: 3, name: 'code', type: 'string', required: false,
                  ...defaults,
                }] },
                value: 'int', 'value-required': true,
              },
            }],
          },
          { formatVersion: 3 },
        );
        const key = (fields: Record<string, SqlValue>): SqlStruct =>
          ({ kind: 'struct', fields });
        const pairs = (code: SqlValue): SqlMap => ({
          kind: 'map',
          entries: [[key({}), 1], [key({ code }), 2]],
        });
        const insert = (code: SqlValue) => sql.execute(
          'INSERT INTO compound VALUES ($1)', { parameters: [pairs(code)] },
        );
        await assert.rejects(insert('A'), /Duplicate map key/);
        await rows(sql, 'SELECT COUNT(*) FROM compound.snapshots', [[0n]]);
        await insert(null);
        await rows(sql, 'SELECT pairs FROM compound', [[{
          kind: 'map',
          entries: [[key({ code: 'A' }), 1], [key({ code: null }), 2]],
        }]]);
      });
    },
  },
  {
    id: 51,
    title: 'Round-trip binary, fixed, UUID, time and variant columns',
    async run(lake) {
      await withCatalog(lake, 'read-write-types', async (sql, catalog) => {
        await sql.execute(
          'CREATE TABLE types (id INT, bytes BINARY, fixed_bytes FIXED(3), ' +
          'identifier UUID, clock TIME, payload VARIANT, ' +
          'nested STRUCT<extra: BINARY>) ' +
          "TBLPROPERTIES ('format-version' = '3')",
        );
        const bytes = binary(Uint8Array.of(0, 255));
        const fixed = binary(Uint8Array.of(1, 2, 3));
        const identifier = '51563CDD-7D86-4B0E-A453-5F8C8486BEDC';
        const clock = time(1234567n);
        const variant: SqlVariant = {
          kind: 'variant',
          metadata: Uint8Array.of(1, 0, 0),
          value: Uint8Array.of(4),
        };
        const nested: SqlStruct = {
          kind: 'struct', fields: { extra: bytes },
        };
        await sql.execute(
          'INSERT INTO types VALUES (1, $1, $2, $3, $4, $5, $6)',
          { parameters: [bytes, fixed, identifier, clock, variant, nested] },
        );
        await sql.execute('INSERT INTO types SELECT 2, bytes, fixed_bytes, ' +
          'identifier, clock, payload, nested FROM types');
        await sql.execute(
          "CREATE TABLE copy TBLPROPERTIES ('format-version' = '3') " +
          'AS SELECT * FROM types',
        );
        const values = [
          bytes, fixed, identifier.toLowerCase(), clock, variant, nested,
        ];
        await rows(sql, 'SELECT * FROM copy ORDER BY id', [
          [1, ...values], [2, ...values],
        ]);
        const copy = await catalog.loadTable({
          namespace: ['app'], name: 'copy',
        });
        assert.deepEqual(
          copy.schema.fields.slice(1, 6).map(({ type }) => type),
          ['binary', 'fixed[3]', 'uuid', 'time', 'variant'],
        );
      });
    },
  },
  {
    id: 52,
    title: 'Reject queued writes bound before a schema change',
    async run(lake) {
      const table = await (await lake.create('write-schema-race', [
        ['id', 'int'], ['spare', 'int', false], ['amount', 'int'],
        ['other', 'int'],
      ])).append([{ id: 1, spare: 0, amount: 10, other: 90 }]);
      const sql = registerWritable(new SqlSession(), 'items', table);
      const update = 'UPDATE items SET amount = amount + 1 WHERE id = 1';
      const merge = 'MERGE INTO items t USING (VALUES (1)) s(id) ' +
        'ON t.id = s.id WHEN MATCHED THEN UPDATE SET amount = t.amount + 1';
      const insert = 'INSERT INTO items (id, amount, other) VALUES (2, 20, 80)';

      const [alter, ...writes] = await Promise.allSettled([
        sql.execute('ALTER TABLE items DROP COLUMN spare'),
        sql.execute(update),
        sql.execute(merge),
        sql.execute(insert),
      ]);
      assert.equal(alter.status, 'fulfilled');
      for (const result of writes) {
        assert(result.status === 'rejected', 'Expected a stale write to fail');
        const failure: unknown = result.reason;
        assert.equal(getSqlErrorCode(failure), 'INVALID_OPERATION');
        assert.match(String(failure), /schema changed/i);
      }
      await rows(sql, 'SELECT * FROM items', [[1, 10, 90]]);
      await rows(sql, 'SELECT COUNT(*) FROM items.snapshots', [[1n]]);

      await Promise.all([
        sql.execute(insert), sql.execute(update), sql.execute(merge),
      ]);
      await rows(sql, 'SELECT * FROM items ORDER BY id', [
        [1, 12, 90], [2, 20, 80],
      ]);
      await rows(sql, 'SELECT COUNT(*) FROM items.snapshots', [[4n]]);
    },
  },
  {
    id: 53,
    title: 'Preserve promoted array elements when materializing a union',
    async run(lake) {
      await withCatalog(lake, 'array-union', async (sql, catalog) => {
        await sql.execute('CREATE TABLE ints (id INT, items ARRAY<INT>)');
        await sql.execute(
          'CREATE TABLE decimals (id INT, items ARRAY<DECIMAL(4,1)>)',
        );
        await sql.execute('INSERT INTO ints VALUES (1, $1)', {
          parameters: [{ kind: 'list', elements: [1, null] }],
        });
        await sql.execute('INSERT INTO decimals VALUES (2, $1)', {
          parameters: [{ kind: 'list', elements: [decimal('2.5')] }],
        });
        for (const { name, left, right } of [
          { name: 'int_first', left: 'ints', right: 'decimals' },
          { name: 'decimal_first', left: 'decimals', right: 'ints' },
        ]) {
          await sql.execute(
            `CREATE TABLE ${name} AS SELECT id, items FROM ${left} ` +
              `UNION ALL SELECT id, items FROM ${right}`,
          );
          const copy = await catalog.loadTable({ namespace: ['app'], name });
          const list = copy.schema.fields[1]?.type;
          assert(list && typeof list === 'object' && 'element' in list);
          assert.match(String(list.element), /^decimal\(11,\s*1\)$/);
          await rows(sql, `SELECT id, items FROM ${name} ORDER BY id`, [
            [1, { kind: 'list', elements: [decimal('1.0'), null] }],
            [2, { kind: 'list', elements: [decimal('2.5')] }],
          ]);
        }
      });
    },
  },
  {
    id: 54,
    title: 'Materialize conditional nanosecond timestamps and float unions',
    async run(lake) {
      await withCatalog(lake, 'physical-types', async (sql, catalog) => {
        await sql.execute(
          'CREATE TABLE events (id INT, instant TIMESTAMP(9) WITH TIME ZONE) ' +
            "TBLPROPERTIES ('format-version' = '3')",
        );
        const instant = timestamp('2026-01-02T03:04:05.123456789Z');
        await sql.execute('INSERT INTO events VALUES (1, $1)', {
          parameters: [instant],
        });
        await sql.execute(
          "CREATE TABLE copy TBLPROPERTIES ('format-version' = '3') AS " +
            'SELECT COALESCE(instant, instant) AS coalesced, ' +
            'CASE WHEN id = 1 THEN instant ' +
            "ELSE CAST('invalid' AS TIMESTAMPTZ) END AS chosen " +
            'FROM events',
        );
        const copy = await catalog.loadTable({
          namespace: ['app'], name: 'copy',
        });
        assert.deepEqual(copy.schema.fields.map(({ type }) => type), [
          'timestamptz_ns', 'timestamptz_ns',
        ]);
        await rows(sql, 'SELECT * FROM copy', [[instant, instant]]);

        await sql.execute(
          'CREATE TABLE floats AS SELECT CAST(1.25 AS FLOAT) AS amount ' +
            'UNION ALL VALUES (16777216F + 1F)',
        );
        const floats = await catalog.loadTable({
          namespace: ['app'], name: 'floats',
        });
        assert.equal(floats.schema.fields[0]?.type, 'float');
        await rows(sql, 'SELECT amount FROM floats ORDER BY amount', [
          [1.25], [16777216],
        ]);

        await sql.execute(
          'CREATE TABLE rounded AS SELECT ROUND(1.234F, 2) AS single, ' +
            'ABS(CAST(-1.25 AS DECIMAL(8,2))) AS exact',
        );
        const rounded = await catalog.loadTable({
          namespace: ['app'], name: 'rounded',
        });
        assert.deepEqual(rounded.schema.fields.map(({ type }) => type), [
          'float', 'decimal(8, 2)',
        ]);
        await rows(sql, 'SELECT single = 1.23F FROM rounded', [[true]]);
      });
    },
  },
  {
    id: 55,
    title: 'Bind partition fields by stored IDs across identifier casing',
    async run(lake) {
      await withCatalog(lake, 'partition-casing', async (sql, catalog) => {
        const id = { namespace: ['app'], name: 'partitioned' };
        await sql.execute(
          'CREATE TABLE partitioned (`Region` STRING, `AccountId` INT) ' +
            "PARTITIONED BY (region) TBLPROPERTIES ('format-version' = '2')",
        );
        await sql.execute(
          'ALTER TABLE partitioned ADD PARTITION FIELD bucket(8, accountid)',
        );
        const evolved = await catalog.loadTable(id);
        assert(evolved.metadata);
        const fields = partitionFields(evolved.metadata);
        assert.deepEqual(fields.map((field) => field['source-id']), [
          evolved.schema.fields[0]?.id, evolved.schema.fields[1]?.id,
        ]);
        assert.deepEqual(fields.map(({ name }) => name), [
          'Region', 'AccountId_bucket',
        ]);
        await sql.execute(
          'ALTER TABLE partitioned DROP PARTITION FIELD accountid_bucket',
        );
        const current = await catalog.loadTable(id);
        assert(current.metadata);
        const active = partitionFields(current.metadata);
        assert.deepEqual(active.map(({ name }) => name), ['Region']);
      });
    },
  },
  {
    id: 56,
    title: 'Materialize decimal LEAST and GREATEST results',
    async run(lake) {
      await withCatalog(lake, 'decimal-extrema', async (sql, catalog) => {
        await sql.execute(
          'CREATE TABLE extrema AS SELECT LEAST(1, 2.5) AS low, ' +
            'GREATEST(3, 2.5) AS high',
        );
        const table = await catalog.loadTable({
          namespace: ['app'], name: 'extrema',
        });
        assert.deepEqual(
          table.schema.fields.map(
            ({ type }) => String(type).replaceAll(' ', ''),
          ),
          ['decimal(11,1)', 'decimal(11,1)'],
        );
        await rows(sql, 'SELECT * FROM extrema', [
          [decimal('1.0'), decimal('3.0')],
        ]);
      });
    },
  },
  {
    id: 57,
    title: 'Preserve SQL evaluation when planning an Iceberg filter',
    async run(lake) {
      const table = await (await lake.create('filter-errors', [
        ['id', 'int'], ['day', 'date'],
      ])).append([{ id: 1, day: 0 }]);
      const sql = registerWritable(new SqlSession(), 'events', table);
      await rows(sql, 'SELECT id FROM events WHERE id = 1 ' +
        "OR id = CAST('bad' AS INT)", [[1]]);
      await rows(sql, 'SELECT COUNT(*) FROM events WHERE FALSE ' +
        "AND day = 'bad'", [[0n]]);
      await assert.rejects(sql.query('SELECT id FROM events WHERE ' +
        "id = CAST('bad' AS INT) AND id = 2"), /Invalid integer/);
      await assert.rejects(sql.query('SELECT id FROM events WHERE ' +
        "id IN (CAST('bad' AS INT)) AND id = 2"), /Invalid integer/);
      await assert.rejects(sql.execute(
        "DELETE FROM events WHERE id = CAST('bad' AS INT)",
      ), /Invalid integer: bad/);
      await rows(sql, 'SELECT id FROM events', [[1]]);
    },
  },
  {
    id: 58,
    title: 'Keep Iceberg string range scans aligned with SQL ordering',
    async run(lake) {
      let table = await lake.create('string-order', [
        ['id', 'int'], ['label', 'string', false],
      ]);
      for (const record of [
        { id: 1, label: '\uE000' },
        { id: 2, label: '😀' },
        { id: 3, label: 'a' },
        { id: 4, label: null },
      ]) {
        table = await table.append([record]);
      }
      const sql = registerWritable(new SqlSession(), 'events', table);
      await rows(sql, 'SELECT id FROM events ORDER BY label', [
        [4], [3], [1], [2],
      ]);
      const predicate = "label > '\uE000'";
      await rows(sql, 'SELECT id FROM events WHERE ' + predicate, [[2]]);
      await rows(sql, 'SELECT id FROM events WHERE CASE WHEN ' + predicate +
        ' THEN TRUE ELSE FALSE END', [[2]]);
      const countSql = 'SELECT COUNT(*) FROM events WHERE ' + predicate;
      assert.equal((await sql.explain(countSql)).operator, 'CountRows');
      await rows(sql, countSql, [[1n]]);
    },
  },
  {
    id: 60,
    title: 'Create and mutate native v4 tables with FILE and column files',
    async run(lake) {
      await withCatalog(lake, 'native-v4', async (sql, catalog) => {
        await sql.execute(
          'CREATE TABLE assets (' +
            'id BIGINT NOT NULL, payload FILE, label STRING) ' +
            "TBLPROPERTIES ('format-version' = '4', " +
            "'write.delete.mode' = 'merge-on-read')",
        );
        const created = await catalog.loadTable({
          namespace: ['app'], name: 'assets',
        });
        assert.equal(created.metadata?.['format-version'], 4);
        assert.deepEqual(
          created.schema.fields.map(({ id, name, type }) => [id, name, type]),
          [[1, 'id', 'long'], [2, 'payload', 'file'], [9, 'label', 'string']],
        );

        const payload = file({
          uri: null,
          offset: null,
          size: null,
          content_type: 'text/plain',
          checksum: null,
          inline: binary(Uint8Array.of(65, 66, 67)),
        });
        await sql.execute(
          "INSERT INTO assets VALUES (1, $1, 'new'), (2, NULL, 'kept')",
          { parameters: [payload] },
        );
        await rows(sql, 'SELECT payload FROM assets WHERE id = 1', [
          [payload],
        ]);
        await assert.rejects(
          sql.query('SELECT id FROM assets WHERE payload = $1', {
            parameters: [payload],
          }),
          /Values are not comparable: file, file/,
        );
        await rows(
          sql,
          'SELECT root_manifest IS NOT NULL FROM assets.snapshots',
          [[true]],
        );
        await sql.execute(
          "UPDATE assets SET label = 'column update' WHERE id = 1",
          { update: { columnFiles: true } },
        );
        await rows(sql, 'SELECT label FROM assets WHERE id = 1', [
          ['column update'],
        ]);
        const current = await catalog.loadTable({
          namespace: ['app'], name: 'assets',
        });
        assert.ok(hasFilePlanningTable(current));
        const [task] = await current.planFiles();
        assert.equal(task?.file.columnFiles?.length, 1);

        await sql.execute(
          'CREATE TABLE legacy (id BIGINT NOT NULL) ' +
            "TBLPROPERTIES ('format-version' = '3')",
        );
        await sql.execute('INSERT INTO legacy VALUES (17)');
        await sql.execute(
          "CALL lake.system.upgrade_table(table => 'app.legacy', " +
            'format_version => 4)',
        );
        let upgraded = await catalog.loadTable({
          namespace: ['app'], name: 'legacy',
        });
        assert.equal(upgraded.metadata?.['format-version'], 4);
        await sql.execute('INSERT INTO legacy VALUES (18)');
        upgraded = await catalog.loadTable({
          namespace: ['app'], name: 'legacy',
        });
        assert.equal(upgraded.metadata?.['format-version'], 4);
        await rows(sql, 'SELECT id FROM legacy ORDER BY id', [[17n], [18n]]);

        await sql.execute('DELETE FROM assets WHERE id = 1');
        await rows(sql, 'SELECT COUNT(*) FROM assets', [[1n]]);
        const afterDelete = await catalog.loadTable({
          namespace: ['app'], name: 'assets',
        });
        assert.ok(hasFilePlanningTable(afterDelete));
        const remainingTasks = await afterDelete.planFiles();
        assert.equal(remainingTasks.length, 1);
        assert.equal(remainingTasks[0]?.file.recordCount, 2n);
        assert.equal(
          remainingTasks[0]?.file.deletionVector?.cardinality,
          1n,
        );
        await rows(sql, 'SELECT id FROM assets', [[2n]]);
      });
    },
  },
  {
    id: 61,
    title: 'Define and validate v4 constraints through SQL',
    async run(lake) {
      await withCatalog(lake, 'v4-constraints', async (sql, catalog) => {
        await sql.execute(
          'CREATE TABLE guarded (' +
            'id BIGINT, label STRING, ' +
            'CONSTRAINT positive_id CHECK (id > 0), ' +
            'CONSTRAINT unique_id UNIQUE (id), ' +
            'CONSTRAINT primary_id PRIMARY KEY (id)) ' +
            "TBLPROPERTIES ('format-version' = '4')",
        );
        const created = await catalog.loadTable({
          namespace: ['app'], name: 'guarded',
        });
        assert.equal(created.metadata?.['format-version'], 4);
        assert.equal(created.schema.fields[0]?.required, true);
        const storedConstraints = created.metadata &&
            'constraints' in created.metadata
          ? created.metadata.constraints
          : undefined;
        assert.ok(isList(storedConstraints));
        assert.deepEqual(
          storedConstraints.filter(isRecord).map(({ name, type }) => [
            name,
            type,
          ]),
          [
            ['positive_id', 'check'],
            ['unique_id', 'unique'],
            ['primary_id', 'primary-key'],
          ],
        );

        await sql.execute("INSERT INTO guarded VALUES (1, 'ok')");
        await assert.rejects(
          sql.execute("INSERT INTO guarded VALUES (-1, 'bad')"),
          /Constraint positive_id would be violated/,
        );
        await assert.rejects(
          sql.execute("INSERT INTO guarded VALUES (1, 'duplicate')"),
          /Constraint unique_id would be violated/,
        );
        await sql.execute(
          'ALTER TABLE guarded ADD CONSTRAINT allowed_labels ' +
            "CHECK (label IN ('ok', 'ready'))",
        );
        await sql.execute(
          'ALTER TABLE guarded ADD CONSTRAINT nonbad_label ' +
            "CHECK (label <> 'bad')",
        );
        await sql.execute('INSERT INTO guarded VALUES (2, NULL)');
        await sql.execute("INSERT INTO guarded VALUES (3, 'ready')");
        await assert.rejects(
          sql.execute("INSERT INTO guarded VALUES (4, 'unknown')"),
          /Constraint allowed_labels would be violated/,
        );
        await sql.execute(
          'ALTER TABLE guarded VALIDATE CONSTRAINT allowed_labels',
        );
        await sql.execute(
          'ALTER TABLE guarded DROP CONSTRAINT allowed_labels',
        );
        await sql.execute(
          'ALTER TABLE guarded ADD CONSTRAINT null_comparison ' +
            'CHECK (label = NULL)',
        );
        await sql.execute("INSERT INTO guarded VALUES (4, 'unknown')");
        await rows(sql, 'SELECT id FROM guarded ORDER BY id', [
          [1n], [2n], [3n], [4n],
        ]);
      });
    },
  },
  {
    id: 62,
    title: 'Use v4 write defaults through SQL table operations',
    async run(lake) {
      await withCatalog(lake, 'v4-defaults', async (sql, catalog) => {
        await sql.execute(
          'CREATE TABLE events (' +
            "id BIGINT NOT NULL, label STRING DEFAULT 'created', " +
            'event_time TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP) ' +
            "TBLPROPERTIES ('format-version' = '4')",
        );
        await sql.execute('INSERT INTO events (id) VALUES (1), (2)');
        await rows(sql, 'SELECT label FROM events ORDER BY id', [
          ['created'], ['created'],
        ]);
        await rows(sql, 'SELECT COUNT(DISTINCT event_time) FROM events', [
          [1n],
        ]);

        await sql.execute(
          "ALTER TABLE events ADD COLUMN state STRING DEFAULT 'pending'",
        );
        await rows(sql, 'SELECT state FROM events ORDER BY id', [
          ['pending'], ['pending'],
        ]);
        await sql.execute(
          "ALTER TABLE events ALTER COLUMN state SET DEFAULT 'ready'",
        );
        await sql.execute('INSERT INTO events (id) VALUES (3)');
        await sql.execute(
          'ALTER TABLE events ALTER COLUMN state DROP DEFAULT',
        );
        await sql.execute('INSERT INTO events (id) VALUES (4)');
        await rows(sql, 'SELECT state FROM events ORDER BY id', [
          ['pending'], ['pending'], ['ready'], [null],
        ]);
        await sql.execute(
          'ALTER TABLE events ADD COLUMN arrived_at TIMESTAMPTZ ' +
            'DEFAULT CURRENT_TIMESTAMP',
        );
        const current = await catalog.loadTable({
          namespace: ['app'], name: 'events',
        });
        const currentSchema = current.metadata?.schemas?.find(
          ({ 'schema-id': id }) =>
            id === current.metadata?.['current-schema-id'],
        );
        const arrivedAt = currentSchema?.fields.find(
          ({ name }) => name === 'arrived_at',
        );
        assert.equal(
          arrivedAt && 'initial-default' in arrivedAt
            ? arrivedAt['initial-default']
            : undefined,
          undefined,
        );
        assert.deepEqual(arrivedAt?.['write-default'], {
          type: 'apply',
          function: {
            catalog: 'sql_functions',
            identifier: ['current_timestamp'],
          },
          arguments: [],
        });
        await sql.execute('INSERT INTO events (id) VALUES (5)');
        await rows(
          sql,
          'SELECT COUNT(*) FROM events WHERE arrived_at IS NOT NULL',
          [[1n]],
        );

        await sql.execute(
          "CREATE TABLE legacy_defaults (id BIGINT NOT NULL, label STRING " +
            "DEFAULT 'v3') TBLPROPERTIES ('format-version' = '3')",
        );
        await sql.execute('INSERT INTO legacy_defaults (id) VALUES (1)');
        await rows(sql, 'SELECT label FROM legacy_defaults', [['v3']]);
      });
    },
  },
  {
    id: 64,
    title: 'Match both signed floating-point zeros in MERGE',
    async run(lake) {
      for (const type of ['float', 'double']) {
        const table = await (await lake.create('zero-merge-' + type, [
          ['id', type], ['part', 'string'], ['label', 'string'],
        ])).append([
          { id: -0, part: 'a', label: 'old negative' },
          { id: 0, part: 'b', label: 'old positive' },
        ]);
        const sql = registerWritable(new SqlSession(), 'target', table);
        const merge = 'MERGE INTO target t USING (SELECT ' +
          'CAST($1 AS DOUBLE) AS id, ' +
          '$2 AS part, $3 AS label) s ON t.id = s.id AND t.part = s.part ' +
          'WHEN MATCHED THEN UPDATE SET label = s.label ' +
          'WHEN NOT MATCHED THEN INSERT (id, part, label) ' +
          'VALUES (s.id, s.part, s.label)';
        await sql.execute(merge, { parameters: [0, 'a', 'matched negative'] });
        await sql.execute(merge, { parameters: [-0, 'b', 'matched positive'] });
        await rows(sql, 'SELECT part, label FROM target ORDER BY part', [
          ['a', 'matched negative'], ['b', 'matched positive'],
        ]);
      }
    },
  },
];
