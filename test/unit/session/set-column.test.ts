import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  IcebergColumn, IcebergNestedType,
} from '../../../src/table-source/source.ts';
import { decimal } from '../../../src/values/values.ts';
import { setColumn, setPromoter } from '../../../src/session/set-column.ts';

test('merges decimal, timestamp, float, and nested set column types', () => {
  assert.equal(setColumn(
    { name: 'value', type: 'decimal', icebergType: 'decimal(8, 2)' },
    { name: 'other', type: 'unknown' },
  ).icebergType, 'decimal(8,2)');
  assert.equal(setColumn(
    { name: 'value', type: 'unknown' },
    { name: 'other', type: 'decimal', icebergType: 'decimal(8, 2)' },
  ).icebergType, 'decimal(8,2)');
  assert.equal(setColumn(
    { name: 'time', type: 'timestamp', icebergType: 'timestamp_ns' },
    { name: 'time', type: 'timestamp', icebergType: 'timestamp' },
  ).icebergType, 'timestamp_ns');
  assert.equal(setColumn(
    { name: 'time', type: 'timestamp', icebergType: 'timestamp' },
    { name: 'time', type: 'timestamp', icebergType: 'timestamp_ns' },
  ).icebergType, 'timestamp_ns');
  assert.equal(setColumn(
    { name: 'amount', type: 'double', icebergType: 'float' },
    { name: 'amount', type: 'double', icebergType: 'float' },
  ).icebergType, 'float');

  const list: IcebergNestedType = {
    type: 'list', element: 'int', 'element-required': true,
  };
  const merged = setColumn(
    { name: 'values', type: 'list', icebergFieldType: list },
    { name: 'values', type: 'list', icebergFieldType: {
      type: 'list', element: 'long', 'element-required': false,
    } },
  );
  assert.deepEqual(merged.icebergFieldType, {
    type: 'list', element: 'long', 'element-required': false,
  });
  const requiredMap: IcebergNestedType = {
    type: 'map', key: 'string', value: 'int', 'value-required': true,
  };
  assert.deepEqual(setColumn(
    { name: 'values', type: 'map', icebergFieldType: requiredMap },
    { name: 'values', type: 'map', icebergFieldType: requiredMap },
  ).icebergFieldType, requiredMap);
  const requiredStruct: IcebergNestedType = {
    type: 'struct',
    fields: [{ name: 'id', type: 'int', required: true }],
  };
  assert.deepEqual(setColumn(
    { name: 'record', type: 'struct', icebergFieldType: requiredStruct },
    { name: 'record', type: 'struct', icebergFieldType: requiredStruct },
  ).icebergFieldType, requiredStruct);
  const same = setColumn(
    { name: 'values', type: 'list', icebergFieldType: list },
    { name: 'values', type: 'list', icebergFieldType: list },
  );
  assert.deepEqual(same.icebergFieldType, list);

  const floating = setColumn(
    {
      name: 'values', type: 'list', icebergFieldType: {
        type: 'list', element: 'float', 'element-required': true,
      },
    },
    {
      name: 'values', type: 'list', icebergFieldType: {
        type: 'list', element: 'double', 'element-required': true,
      },
    },
  );
  assert.deepEqual(floating.icebergFieldType, {
    type: 'list', element: 'double', 'element-required': true,
  });

  assert.throws(() => setColumn(
    {
      name: 'values', type: 'list', icebergFieldType: {
        type: 'list', element: { type: 'list', element: 'int' },
      },
    },
    { name: 'values', type: 'list', icebergFieldType: list },
  ), { sqlCode: 'INVALID_ARGUMENT' });
  assert.throws(() => setColumn(
    { name: 'value', type: 'list', icebergFieldType: list },
    { name: 'value', type: 'map', icebergFieldType: {
      type: 'map', key: 'string', value: 'string',
    } },
  ), { sqlCode: 'INVALID_ARGUMENT' });
  assert.throws(() => setColumn(
    { name: 'value', type: 'list', icebergFieldType: list },
    { name: 'value', type: 'list', icebergFieldType: {
      type: 'map', key: 'string', value: 'string',
    } },
  ), { sqlCode: 'INVALID_ARGUMENT' });
});

test('promotes list values and handles nulls and invalid inputs', () => {
  const promote = setPromoter({
    name: 'items',
    type: 'list',
    icebergFieldType: { type: 'list', element: 'int' },
  });
  assert.deepEqual(promote({ kind: 'list', elements: [1n, null, 3] }), {
    kind: 'list', elements: [1, null, 3],
  });
  assert.equal(promote(null), null);
  assert.throws(() => promote(1), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'Set operation expected an array value',
  });
});

test('promotes map keys and values and rejects null or colliding keys', () => {
  const promote = setPromoter({
    name: 'attributes',
    type: 'map',
    icebergFieldType: {
      type: 'map', key: 'int', value: 'decimal(8,2)',
    },
  });
  assert.deepEqual(promote({
    kind: 'map',
    entries: [[1n, decimal('1.2')], [2, decimal('3.45')]],
  }), {
    kind: 'map',
    entries: [[1, decimal('1.20')], [2, decimal('3.45')]],
  });
  assert.equal(promote(null), null);
  assert.throws(() => promote('bad'), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'Set operation expected a map value',
  });
  assert.throws(() => promote({ kind: 'map', entries: [[null, 'x']] }), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'Set operation map keys must be non-null',
  });
  assert.throws(() => promote({
    kind: 'map',
    entries: [[1n, decimal('1')], [1, decimal('2')]],
  }), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'Map keys collide after set promotion',
  });
});

test('orders promoted struct fields and rejects unexpected or duplicate names', () => {
  const promote = setPromoter({
    name: 'record',
    type: 'struct',
    icebergFieldType: {
      type: 'struct',
      fields: [
        { name: 'id', type: 'int' },
        { name: 'label', type: 'string' },
      ],
    },
  });
  const result = promote({
    kind: 'struct',
    fields: { LABEL: 'item', ID: 2n },
  });
  assert.deepEqual(result, {
    kind: 'struct',
    fields: { id: 2, label: 'item' },
  });
  assert.equal(promote(null), null);
  assert.throws(() => promote(1), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'Set operation expected a struct value',
  });
  assert.throws(() => promote({ kind: 'struct', fields: { extra: 1 } }), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'Unexpected set operation field: extra',
  });
  assert.throws(() => promote({
    kind: 'struct', fields: { id: 1, ID: 2 },
  }), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'Unexpected set operation field: ID',
  });
});

test('promotes fixed decimal and integer fields', () => {
  const decimalColumn: IcebergColumn = {
    name: 'amount', type: 'decimal', icebergType: 'decimal(8, 2)',
  };
  assert.deepEqual(setPromoter(decimalColumn)(decimal('1.2')), decimal('1.20'));
  assert.equal(setPromoter(decimalColumn)(null), null);
  assert.equal(setPromoter({ name: 'id', type: 'integer' })(2n), 2n);
  assert.equal(setPromoter({ name: 'id', type: 'integer' })(null), null);
});

test('promotes nested decimals, missing struct fields, and negative zero keys', () => {
  const promoteRecord = setPromoter({
    name: 'record',
    type: 'struct',
    icebergFieldType: {
      type: 'struct',
      fields: [{ name: 'amount', type: 'decimal(8,2)' }],
    },
  });
  assert.deepEqual(promoteRecord({
    kind: 'struct', fields: { amount: decimal('1.2') },
  }), { kind: 'struct', fields: { amount: decimal('1.20') } });
  assert.deepEqual(promoteRecord({ kind: 'struct', fields: {} }), {
    kind: 'struct', fields: { amount: null },
  });

  const promoteMap = setPromoter({
    name: 'numbers',
    type: 'map',
    icebergFieldType: { type: 'map', key: 'double', value: 'string' },
  });
  const promoted = promoteMap({
    kind: 'map', entries: [[-0, 'negative zero']],
  });
  assert(promoted && typeof promoted === 'object' && promoted.kind === 'map');
  assert(Object.is(promoted.entries[0]?.[0], -0));
});
