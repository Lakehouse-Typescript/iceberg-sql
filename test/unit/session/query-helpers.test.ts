import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  isSqlLimitError, memorySource, namedRows, SqlError, SqlLimitError,
  SqlSession, type QueryPreview, type QueryPreviewOptions, type QueryResult,
  type SqlLimitName, type SqlLimitUnit, type SqlValue,
} from '../../../src/index.ts';
import { isSqlLimitError as fromCatalog } from '../../../src/error-catalog.ts';
import { isWorkingMemoryLimit } from '../../../src/runtime/limits.ts';

const two = 'SELECT 1 AS id UNION ALL SELECT 2 AS id';
const empty = 'SELECT 1 AS id WHERE FALSE';
const cardinality = { sqlCode: 'CARDINALITY_VIOLATION' };

test('preview distinguishes exact, empty and truncated results', async () => {
  const modes: ('full' | 'restricted')[] = ['restricted', 'full'];
  for (const access of modes) {
    const db = new SqlSession({ access });
    const options: QueryPreviewOptions = { limit: 1 };
    const first: QueryPreview = await db.preview(two, options);
    const result: QueryResult = first;
    assert.equal(first.truncated, true);
    assert.deepEqual(result.rows, [[1]]);
    assert.deepEqual(await Array.fromAsync(namedRows(first)), [{ id: 1 }]);
    assert.deepEqual(await db.preview(two, { limit: 2 }), {
      ...await db.query(two), truncated: false,
    });
    assert.equal('truncated' in await db.query(two), false);
    const none = await db.preview(empty, { limit: 0 });
    assert.deepEqual(none.rows, []);
    assert.equal(none.columns[0]?.name, 'id');
    assert.equal(none.truncated, false);
    assert.equal((await db.preview(two, { limit: 0 })).truncated, true);
    const page = await db.preview('SELECT $1 AS id', {
      limit: Number.MAX_SAFE_INTEGER, parameters: [9007199254740993n],
    });
    assert.deepEqual(page.rows, [[9007199254740993n]]);
    assert.equal(page.truncated, false);
  }
});

test('preview validates the size before opening the query', async () => {
  const db = new SqlSession();
  for (const limit of [-1, 0.1, Infinity, NaN, 2 ** 53]) {
    await assert.rejects(db.preview('not sql', { limit }), {
      sqlCode: 'INVALID_ARGUMENT', message: /limit/,
    });
  }
  // @ts-expect-error A preview requires a size.
  await assert.rejects(db.preview(two), { sqlCode: 'INVALID_ARGUMENT' });
  let calls = 0;
  const page = await db.preview(two, {
    get limit() { calls++; return 1; },
  });
  assert.equal(calls, 1);
  assert.equal(page.rows.length, 1);
});

test('an extra row counts as output and is never retained', async () => {
  const db = new SqlSession({ limits: { maxCollectedRows: 1 } });
  assert.equal((await db.preview(two, { limit: 1 })).truncated, true);
  await assert.rejects(db.preview(two, { limit: 2 }), {
    limitName: 'maxCollectedRows', unit: 'rows', actual: 2, limit: 1,
  });
  const strict = new SqlSession({ limits: { maxResultRows: 1 } });
  await assert.rejects(strict.preview(two, { limit: 1 }), {
    limitName: 'maxResultRows', actual: 2, limit: 1,
  });
  await assert.rejects(db.preview(two, { limit: 1, maxResultRows: 1 }), {
    limitName: 'maxResultRows', unit: 'rows', actual: 2,
  });
  const tiny = new SqlSession({ limits: { maxWorkingMemoryBytes: 1 } });
  await assert.rejects(tiny.preview('SELECT 1', { limit: 1 }),
    { limitName: 'maxWorkingMemoryBytes', unit: 'bytes' });
});

test('scalar requires exactly one row and one column', async () => {
  const db = new SqlSession();
  const value: SqlValue = await db.scalar('SELECT $1', {
    parameters: [9007199254740993n],
  });
  assert.equal(value, 9007199254740993n);
  assert.equal(await db.scalar('SELECT NULL'), null);
  assert.equal(await db.scalar('SELECT FALSE'), false);
  assert.equal(await db.scalar('SELECT COUNT(*) FROM (' + two + ') t'), 2n);
  const multiple = 'SELECT NULL UNION ALL SELECT NULL';
  for (const sql of [empty, two, 'SELECT 1, 2', multiple]) {
    await assert.rejects(db.scalar(sql), cardinality);
  }
  await assert.rejects(db.scalar(two, { maxResultRows: 1 }), {
    limitName: 'maxResultRows', actual: 2, limit: 1,
  });
});

test('early exits close the source and preserve cancellation', async () => {
  const table = memorySource([{ name: 'id', type: 'integer' }],
    [[1], [2], [3], [4]], 1);
  let read = 0;
  let closed = 0;
  const db = new SqlSession().register('items', {
    ...table,
    async *scan(request) {
      try {
        for await (const batch of table.scan(request)) {
          read++;
          yield batch;
        }
      } finally {
        closed++;
      }
    },
  });
  const sql = 'SELECT id FROM items';
  await db.preview(sql, { limit: 1 });
  assert.deepEqual([read, closed], [2, 1]);
  await assert.rejects(db.scalar(sql), cardinality);
  assert.deepEqual([read, closed], [4, 2]);
  const { rows } = await db.stream(sql);
  assert.deepEqual((await rows.next()).value, [1]);
  await rows.return();
  assert.deepEqual([read, closed], [5, 3]);
  const reason = new Error('stop');
  const signal = AbortSignal.abort(reason);
  await assert.rejects(
    db.preview(sql, { limit: 1, signal }), e => e === reason,
  );
  await assert.rejects(db.scalar(sql, { signal }), e => e === reason);
  assert.deepEqual([read, closed], [5, 3]);
  assert.equal(await db.scalar('SELECT 42'), 42);
});

test('limit guards narrow the setting and its unit together', () => {
  assert.equal(fromCatalog, isSqlLimitError);
  const error: unknown = new SqlLimitError('maxResultRows', 2, 3, 'result');
  assert.ok(isSqlLimitError(error));
  assert.equal(isSqlLimitError(error, 'maxScannedRows'), false);
  assert.equal(isWorkingMemoryLimit(error), false);
  assert.ok(isSqlLimitError(error, 'maxCollectedRows', 'maxResultRows'));
  const name: 'maxCollectedRows' | 'maxResultRows' = error.limitName;
  const unit: 'rows' = error.unit;
  assert.equal(name, 'maxResultRows');
  assert.equal(unit, 'rows');
  assert.equal(isSqlLimitError(new SqlError('LIMIT_EXCEEDED', 'x')), false);
  assert.equal(isSqlLimitError({ ...error }), false);
  assert.equal(isSqlLimitError(null), false);
  // @ts-expect-error Filter names must be real SQL settings.
  assert.equal(isSqlLimitError(error, 'maxRowCount'), false);
  const memory: SqlLimitName = 'maxWorkingMemoryBytes';
  const failure = new SqlLimitError(memory, 1, 2, 'memory');
  const bytes: SqlLimitUnit = failure.unit;
  assert.equal(bytes, 'bytes');
  assert.ok(isWorkingMemoryLimit(failure));
});
