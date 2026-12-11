import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  getSqlErrorCode,
  invalidArgument,
  isInvalidValueError,
  normalizeSqlStorageError,
  SqlError,
} from '../../../src/shared/errors.ts';

function codeOf(error: Error): string | undefined {
  if (!('code' in error) || typeof error.code !== 'string') {
    return;
  }
  return error.code;
}

test('normalizes storage errors and preserves recognized classifications', () => {
  const sqlError = new SqlError('TABLE_NOT_FOUND', 'Already normalized');
  assert.equal(normalizeSqlStorageError(sqlError), sqlError);

  const abortError = new DOMException('Stopped', 'AbortError');
  assert.equal(normalizeSqlStorageError(abortError), abortError);
  const abortCode = Object.assign(new Error('Stopped'), { code: 'ABORT_ERR' });
  assert.equal(normalizeSqlStorageError(abortCode), abortCode);

  const icebergError = Object.assign(new Error('Catalog conflict'), {
    icebergCode: 'CATALOG_NOT_FOUND',
  });
  assert.equal(normalizeSqlStorageError(icebergError), icebergError);
  const deltaError = Object.assign(new Error('Invalid value'), {
    deltaCode: 'INVALID_ARGUMENT',
  });
  assert.equal(normalizeSqlStorageError(deltaError), deltaError);

  const fileError = Object.assign(new Error('Missing file'), {
    icebergCode: 'FILE_NOT_FOUND',
  });
  const normalizedFileError = normalizeSqlStorageError(fileError);
  assert(normalizedFileError instanceof SqlError);
  assert.equal(normalizedFileError.sqlCode, 'FILE_NOT_FOUND');
  assert.equal(normalizedFileError.cause, fileError);

  for (const code of ['ENOENT', 'ENOTDIR']) {
    const error = Object.assign(new Error('Missing path'), { code });
    const normalized = normalizeSqlStorageError(error);
    assert(normalized instanceof SqlError);
    assert.equal(normalized.sqlCode, 'FILE_NOT_FOUND');
    assert.equal(codeOf(normalized), code);
  }

  const ioError = Object.assign(new Error('Storage failure'), {
    deltaCode: 'IO_FAILURE',
    code: 'EIO',
  });
  const normalizedStorageFailure = normalizeSqlStorageError(ioError);
  assert(normalizedStorageFailure instanceof SqlError);
  assert.equal(normalizedStorageFailure.sqlCode, 'IO_FAILURE');
  assert.equal(codeOf(normalizedStorageFailure), 'EIO');

  const unknownError = new Error('Storage failure');
  const normalizedUnknownError = normalizeSqlStorageError(unknownError);
  assert(normalizedUnknownError instanceof SqlError);
  assert.equal(normalizedUnknownError.sqlCode, 'IO_FAILURE');
  assert.equal(normalizedUnknownError.cause, unknownError);
});

test('handles uninspectable thrown values during storage error normalization', () => {
  const hostileError = new Proxy({}, {
    getOwnPropertyDescriptor() {
      throw new Error('unreadable error');
    },
  });

  const normalized = normalizeSqlStorageError(hostileError);
  assert(normalized instanceof SqlError);
  assert.equal(normalized.sqlCode, 'IO_FAILURE');
  assert.equal(normalized.cause, hostileError);
});

test('recognizes only SQL value errors as invalid-value failures', () => {
  assert.equal(getSqlErrorCode({ sqlCode: 'INVALID_ARGUMENT' }),
    'INVALID_ARGUMENT');
  assert.equal(getSqlErrorCode({ icebergCode: 'NUMERIC_OUT_OF_RANGE' }),
    'NUMERIC_OUT_OF_RANGE');
  assert.equal(isInvalidValueError(invalidArgument('Invalid input')), true);
  assert.equal(isInvalidValueError(
    new SqlError('NUMERIC_OUT_OF_RANGE', 'Outside the supported range'),
  ), true);
  const storageError = new SqlError('IO_FAILURE', 'Storage');
  assert.equal(isInvalidValueError(storageError), false);
  assert.equal(isInvalidValueError(null), false);
});
