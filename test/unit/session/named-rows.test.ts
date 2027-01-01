import assert from 'node:assert/strict';
import { test } from 'node:test';
import { namedRows, SqlSession, type NamedRow } from '../../../src/index.ts';

test('literal projections retain only selected result labels', async () => {
  const columns = [{ name: 'id' }, { name: 'total' }];
  const rows = [[1n, 2n]];
  const batches = [{
    rowCount: 1, vectors: [{ get: () => 1n }, { get: () => 2n }],
  }];
  for (const source of [{ columns, rows }, { columns, batches }]) {
    for await (const row of namedRows(source, { columns: ['total'] })) {
      const selected: NamedRow<bigint, 'total'> = row;
      const total: bigint = selected.total;
      assert.equal(total, 2n);
      // @ts-expect-error The projection omits id.
      assert.equal(row.id, undefined);
    }
    for await (const row of namedRows(source, { columns: [] })) {
      // @ts-expect-error An empty projection has no result labels.
      assert.equal(row.total, undefined);
    }
    const dynamic: string[] = ['id'];
    for await (const row of namedRows(source, { columns: dynamic })) {
      // @ts-expect-error A runtime list may leave out any individual label.
      const definite: NamedRow<bigint, 'id'> = row;
      const value: bigint | undefined = row['id'];
      assert.equal(definite.id, value);
      assert.equal(value, 1n);
    }
  }
});

test('a runtime choice of label keeps the other key optional', async () => {
  const source = { columns: [{ name: 'id' }, { name: 'n' }], rows: [[1, 2]] };
  const choices: ('id' | 'n')[] = ['id', 'n'];
  for (const column of choices) {
    for await (const row of namedRows(source, { columns: [column] })) {
      // @ts-expect-error The current projection can omit id.
      const id: number = row.id;
      assert.equal(id, column === 'id' ? 1 : undefined);
    }
  }
});

test('named rows work with collected and streamed SQL results', async () => {
  const session = new SqlSession();
  const sql = 'SELECT 1 AS id, NULL AS label';
  for (const result of [await session.query(sql), await session.stream(sql)]) {
    assert.deepEqual(await Array.fromAsync(namedRows(result)), [
      { id: 1, label: null },
    ]);
  }
});

test('named rows preserve exact values and close a stopped source', async () => {
  let closed = false;
  async function* rows() {
    try {
      yield [9007199254740993n];
      assert.fail('unexpected second read');
    } finally {
      closed = true;
    }
  }
  const columns = [{ name: '__proto__' }];
  for await (const row of namedRows({ columns, rows: rows() })) {
    assert.equal(Object.getPrototypeOf(row), Object.prototype);
    assert.equal(row['__proto__'], 9007199254740993n);
    break;
  }
  assert.equal(closed, true);
});

test('duplicate labels and incomplete rows keep their SQL codes', async () => {
  const id = { name: 'id' };
  await assert.rejects(namedRows({ columns: [id, id], rows: [] }).next(),
    { sqlCode: 'AMBIGUOUS_COLUMN' });
  await assert.rejects(namedRows({ columns: [id], rows: [[]] }).next(),
    { sqlCode: 'INVALID_ARGUMENT' });
});

test('built-in and numeric names keep separate values', async () => {
  const columns = ['constructor', '__proto__', '0'].map(name => ({ name }));
  const rows = [[1, null, 'a'], [2, 3, 'b']];
  const result = await Array.fromAsync(namedRows({ columns, rows }));
  assert.deepEqual(result, [
    { constructor: 1, ['__proto__']: null, 0: 'a' },
    { constructor: 2, ['__proto__']: 3, 0: 'b' },
  ]);
  await assert.rejects(
    namedRows({ columns, rows: [new Array<number>(3)] }).next(),
    { sqlCode: 'INVALID_ARGUMENT' },
  );
});

test('positional rows retain the source value type and identity', async () => {
  const date = new Date('2026-03-10T00:00:00Z');
  const columns = [{ name: 'created' }];
  const records = await Array.fromAsync(namedRows({ columns, rows: [[date]] }));
  const actual: Date | undefined = records[0]?.created;
  assert.strictEqual(actual, date);
});

test('collected rows respect cancellation and custom async iteration', async () => {
  const columns = [{ name: 'id' }];
  const controller = new AbortController();
  const reason = new Error('done');
  const rows = namedRows({ columns, rows: [[1], [2]] }, controller);
  assert.deepEqual((await rows.next()).value, { id: 1 });
  controller.abort(reason);
  await assert.rejects(rows.next(), error => error === reason);

  const source = Object.assign([[1]], {
    async *[Symbol.asyncIterator]() { yield [2]; },
  });
  assert.deepEqual(await Array.fromAsync(namedRows({ columns, rows: source })),
    [{ id: 2 }]);
});
