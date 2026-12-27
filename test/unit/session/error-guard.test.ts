import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  SqlError, isSqlError,
} from '../../../src/error-catalog.ts';
import { isSqlError as fromRoot } from '../../../src/index.ts';

test('isSqlError matches the public class and sqlCode', () => {
  assert.equal(fromRoot, isSqlError);
  const error: unknown = new SqlError('TABLE_NOT_FOUND', 'Missing table');
  assert.ok(isSqlError(error));
  assert.ok(isSqlError(error, 'INVALID_ARGUMENT', 'TABLE_NOT_FOUND'));
  assert.equal(isSqlError(error, 'INVALID_ARGUMENT'), false);
  assert.equal(isSqlError({ sqlCode: 'TABLE_NOT_FOUND' }), false);
  assert.equal(isSqlError(null), false);
  assert.ok(isSqlError(error, 'TABLE_NOT_FOUND'));
  const code: 'TABLE_NOT_FOUND' = error.sqlCode;
  assert.equal(code, 'TABLE_NOT_FOUND');
});
