import assert from 'node:assert/strict';
import { test } from 'node:test';
import { namedRows, type NamedRowOf, type NamedRowOptions }
  from '../../../src/index.ts';

const columns: readonly [{ name: 'id' }, { name: 'status' }] =
  [{ name: 'id' }, { name: 'status' }];
const tuples: readonly (readonly [bigint, string | null])[] =
  [[7n, 'paid'], [8n, null]];

test('tuple and async sources keep values paired with labels', async () => {
  async function* cursor() { yield* tuples; }
  for (const rows of [tuples, cursor()]) {
    const source = { columns, rows };
    for await (const row of namedRows(source)) {
      const typed: NamedRowOf<typeof source> = row;
      const id: bigint = typed.id;
      const status: string | null = typed.status;
      // @ts-expect-error Only the status column accepts text.
      const wrong: string = row.id;
      // @ts-expect-error The source has no total column.
      assert.equal(row.total, undefined);
      assert.equal(wrong, id);
      assert.equal(status, id === 7n ? 'paid' : null);
    }
  }
  for await (const row of namedRows({
    columns: [{ name: 'id' }, { name: 'item' }],
    rows: [[7n, 'tea'], [8n, 'coffee']],
  }, { columns: ['item'] })) {
    const item: string = row.item;
    assert.ok(item);
    // @ts-expect-error The selection omits the identifier.
    assert.equal(row.id, undefined);
  }
});

test('column vectors retain their own result types', async () => {
  for await (const row of namedRows({
    columns,
    batches: [{ rowCount: 1, vectors: [
      { get: () => 7n }, { get: (): string | null => null },
    ] }],
  }, { columns: ['status', 'id'] })) {
    const id: bigint = row.id;
    const status: string | null = row.status;
    assert.deepEqual([id, status], [7n, null]);
  }
});

test('uncertain labels stay optional and fixed siblings survive', async () => {
  function choose(name: 'status' | 'note') {
    return namedRows({
      columns: [{ name: 'id' }, { name }], rows: tuples,
    });
  }
  for await (const row of choose('note')) {
    const id: bigint = row.id;
    const status: string | null | undefined = row.status;
    // @ts-expect-error The second slot may be named note.
    const required: string | null = row.status;
    assert.deepEqual([id, status, required], [row.id, undefined, undefined]);
  }
  const options: NamedRowOptions = { columns: ['status'] };
  for await (const row of namedRows({ columns, rows: tuples }, options)) {
    // @ts-expect-error The caller can omit the identifier.
    const id: bigint = row.id;
    assert.equal(id, undefined);
  }
  const first: 'id'[] = [];
  for await (const row of namedRows({ columns, rows: tuples }, {
    columns: [...first, 'status'],
  })) {
    const status: string | null = row.status;
    // @ts-expect-error The list preceding status can be empty.
    const id: bigint = row.id;
    assert.deepEqual([id, status], [undefined, row.status]);
  }
  const names: string[] = ['status'];
  for await (const row of namedRows({ columns, rows: tuples }, {
    columns: ['id', ...names],
  })) {
    const id: bigint = row.id;
    assert.ok(id);
    // @ts-expect-error A variadic selection may omit status.
    const status: string | null = row.status;
    assert.equal(status, row.status);
  }
});

test('explicit homogeneous types and dynamic source labels', async () => {
  const columns = [{ name: 'id' }];
  const source = { columns, rows: [[7n]] };
  for await (const row of namedRows<bigint>(source)) {
    assert.equal(row['id'], 7n);
    // @ts-expect-error A dynamic source promises no specific property.
    const total: bigint = row['total'];
    assert.equal(total, undefined);
  }
  for await (const row of namedRows<bigint, ['id']>(source, {
    columns: ['id'],
  })) {
    const id: bigint = row.id;
    assert.equal(id, 7n);
  }
});

test('optional selections keep uncertain source fields optional', async () => {
  function choose(name: 'id' | 'code', options: {
    columns?: readonly ['id'];
  }) {
    return namedRows({ columns: [{ name }], rows: [[7n]] }, options);
  }
  for await (const row of choose('code', {})) {
    const maybe: bigint | undefined = row.id;
    // @ts-expect-error The selection can be omitted.
    const required: bigint = row.id;
    assert.deepEqual([maybe, required], [undefined, undefined]);
  }
  function selectId(labels: readonly [{ name: 'id' }] |
    readonly [{ name: 'code' }]) {
    return namedRows({ columns: labels, rows: [[7n]] }, { columns: ['id'] });
  }
  for await (const row of selectId([{ name: 'id' }])) {
    const id: bigint = row.id;
    assert.equal(id, 7n);
  }
});
