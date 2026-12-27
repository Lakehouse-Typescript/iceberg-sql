import assert from 'node:assert/strict';
import { test } from 'node:test';
import { namedRows, SqlSession } from '../../../src/index.ts';

const columns = [{ name: 'id' }];

test('all result modes produce the same exact named records', async () => {
  const session = new SqlSession();
  const sql = 'SELECT CAST(9007199254740993 AS BIGINT) AS id, NULL AS label';
  for (const result of [
    await session.query(sql),
    await session.stream(sql),
    await session.streamBatches(sql, { batchSize: 1 }),
  ]) {
    assert.deepEqual(await Array.fromAsync(namedRows(result)), [
      { id: 9007199254740993n, label: null },
    ]);
  }
});

test('batches are read lazily and released on break or abort', async () => {
  for (const abort of [true, false]) {
    const controller = new AbortController();
    const reason = new Error('done');
    let closed = false;
    let reads = 0;
    async function* batches() {
      try {
        yield { rowCount: 3, vectors: [{ get: () => ++reads }] };
        assert.fail('read another batch');
      } finally {
        closed = true;
      }
    }
    const rows = namedRows({
      columns: [{ name: '__proto__' }], batches: batches(),
    }, { signal: controller.signal });
    assert.deepEqual((await rows.next()).value, { ['__proto__']: 1 });
    if (abort) {
      controller.abort(reason);
      await assert.rejects(rows.next(), error => error === reason);
    } else {
      await rows.return();
    }
    assert.equal(closed, true);
    assert.equal(reads, 1);
  }
});

test('abort checks precede reads and follow awaited input', async () => {
  const controller = new AbortController();
  const reason = new Error('done');
  async function* rows() {
    controller.abort(reason);
    yield [1];
  }
  const options = { signal: controller.signal };
  const result = namedRows({ columns, rows: rows() }, options);
  await assert.rejects(result.next(), error => error === reason);
  const batches = {
    [Symbol.iterator](): never {
      assert.fail('read an aborted source');
    },
  };
  const stopped = namedRows({ columns, batches }, options);
  await assert.rejects(stopped.next(), error => error === reason);
});

test('invalid batch shapes fail through the SQL error contract', async () => {
  const vectors = [{ get: () => 0 }];
  for (const batch of [
    { rowCount: 1, vectors: [] },
    { rowCount: -1, vectors },
    { rowCount: 0.5, vectors },
    { rowCount: Infinity, vectors },
  ]) {
    await assert.rejects(namedRows({ columns, batches: [batch] }).next(),
      { sqlCode: 'INVALID_ARGUMENT' });
  }
});

test('a vector read can cancel delivery of the current row', async () => {
  const controller = new AbortController();
  const reason = new Error('stopped');
  const vectors = [{ get() { controller.abort(reason); return 1; } }];
  const batches = [{ rowCount: 1, vectors }];
  const rows = namedRows({ columns, batches }, controller);
  await assert.rejects(rows.next(), error => error === reason);
});

test('projection accesses only the requested slots in output order', async () => {
  const columns = ['id', 'cost', '__proto__'].map(name => ({ name }));
  const options = { columns: ['__proto__', 'id'] };
  const rows = [[9007199254740993n, null, 5n]];
  const expected = [{ ['__proto__']: 5n, id: 9007199254740993n }];
  const vectors = [
    { get: () => 9007199254740993n },
    { get: () => assert.fail('read an omitted vector') },
    { get: () => 5n },
  ];
  const batches = [{ rowCount: 1, vectors }];
  for (const source of [{ columns, rows }, { columns, batches }]) {
    const output = await Array.fromAsync(namedRows(source, options));
    assert.deepEqual(output, expected);
    const [first] = output;
    assert.ok(first);
    assert.deepEqual(Object.keys(first), options.columns);
    assert.deepEqual(await Array.fromAsync(namedRows(source, {
      columns: [],
    })), [{}]);
  }
});

test('projection validates aliases before pulling rows', async () => {
  const rows = {
    [Symbol.iterator](): never {
      assert.fail('read before validating labels');
    },
  };
  const source = { columns, rows };
  await assert.rejects(namedRows(source, { columns: ['missing'] }).next(),
    { sqlCode: 'COLUMN_NOT_FOUND' });
  await assert.rejects(namedRows(source, { columns: ['id', 'id'] }).next(),
    { sqlCode: 'AMBIGUOUS_COLUMN' });
});
