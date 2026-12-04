import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  castBooleanText,
  castFloating,
  numericValueType,
} from '../../../src/values/values-string.ts';

test('casts floating point strings, special values, and exponent forms', () => {
  assert.equal(castFloating('  1.25f '), 1.25);
  assert.equal(castFloating('-.5D'), -0.5);
  assert.equal(castFloating('+Infinity'), Infinity);
  assert.equal(castFloating('+inf'), Infinity);
  assert.equal(castFloating('-inf'), -Infinity);
  assert.equal(castFloating('-Infinity'), -Infinity);
  assert.equal(castFloating(' 1.25e2f '), 125);
  assert(Number.isNaN(castFloating('NaN')));
  assert.throws(() => castFloating('1.2.3'), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'Invalid floating point value: 1.2.3',
  });
});

test('classifies numeric results around integer boundaries', () => {
  assert.equal(numericValueType(0), 'integer');
  assert.equal(numericValueType(2 ** 31), 'bigint');
  assert.equal(numericValueType(Number.MAX_SAFE_INTEGER + 1), 'double');
  assert.equal(numericValueType(1.5), 'double');
});

test('accepts common boolean spellings and rejects other text', () => {
  for (const value of ['true', 'T', 'yes', 'y', ' yes ', 'Y', '1']) {
    assert.equal(castBooleanText(value), true);
  }
  for (const value of ['false', 'F', 'no', 'n', ' no ', 'N', '0']) {
    assert.equal(castBooleanText(value), false);
  }
  assert.throws(() => castBooleanText('sometimes'), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'Invalid boolean: sometimes',
  });
});
