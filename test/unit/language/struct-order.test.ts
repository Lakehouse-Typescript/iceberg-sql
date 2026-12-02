import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { IcebergFieldType } from '../../../src/table-source/source.ts';
import {
  bindStructOrder, orderedStruct,
} from '../../../src/values/struct-order.ts';
import { structFieldOrder } from '../../../src/values/struct-field-order.ts';
import {
  isList,
  isMap,
  isStruct,
} from '../../../src/values/values.ts';
import type { SqlStruct, SqlValue } from '../../../src/values/values.ts';

function struct(fields: readonly (readonly [string, SqlValue])[]): SqlStruct {
  return orderedStruct(fields);
}

test('binds Iceberg struct field order through structs, lists, and map keys', () => {
  const person: IcebergFieldType = {
    type: 'struct',
    fields: [
      { name: 'id', type: 'long' },
      {
        name: 'profile',
        type: {
          type: 'struct',
          fields: [
            { name: 'name', type: 'string' },
            { name: 'age', type: 'int' },
          ],
        },
      },
      {
        name: 'items',
        type: {
          type: 'list',
          element: {
            type: 'struct',
            fields: [
              { name: 'sku', type: 'string' },
              { name: 'quantity', type: 'int' },
            ],
          },
        },
      },
      {
        name: 'lookup',
        type: {
          type: 'map',
          key: {
            type: 'struct',
            fields: [{ name: 'key', type: 'string' }],
          },
          value: 'string',
        },
      },
    ],
  };
  const original = struct([
    ['lookup', {
      kind: 'map', entries: [[struct([['key', 'region']]), 'west']],
    }],
    ['items', {
      kind: 'list',
      elements: [struct([['quantity', 2], ['sku', 'a']]), 'unchanged'],
    }],
    ['profile', struct([['age', 30], ['name', 'Ada']])],
    ['id', 7n],
  ]);
  const bind = bindStructOrder(person);
  assert(bind);
  const reordered = bind(original);
  assert(reordered !== null && isStruct(reordered));
  assert.deepEqual(structFieldOrder(reordered), [
    'id', 'profile', 'items', 'lookup',
  ]);
  const profile = reordered.fields.profile;
  assert(profile !== undefined && isStruct(profile));
  assert.deepEqual(structFieldOrder(profile), ['name', 'age']);
  const items = reordered.fields.items;
  assert(items !== undefined && isList(items));
  const firstItem = items.elements[0];
  assert(firstItem !== undefined && isStruct(firstItem));
  assert.deepEqual(structFieldOrder(firstItem), ['sku', 'quantity']);
  assert.equal(items.elements[1], 'unchanged');
  const lookup = reordered.fields.lookup;
  assert(lookup !== undefined && isMap(lookup));
  const mapEntry = lookup.entries[0];
  assert(mapEntry !== undefined && isStruct(mapEntry[0]));
  assert.deepEqual(structFieldOrder(mapEntry[0]), ['key']);
  assert.equal(reordered.fields.id, 7n);
});

test('leaves unrelated values unchanged and preserves explicit input field order', () => {
  const type: IcebergFieldType = {
    type: 'struct',
    fields: [
      { name: 'first', type: 'string' },
      { name: 'second', type: 'int' },
    ],
  };
  const bind = bindStructOrder(type);
  assert(bind);
  assert.equal(bind('unchanged'), 'unchanged');
  assert.equal(bind(null), null);
  assert.equal(bindStructOrder(), undefined);
  assert.equal(bindStructOrder('string'), undefined);
  assert.equal(bindStructOrder({
    type: 'list', element: 'string',
  }), undefined);
  assert.equal(bindStructOrder({
    type: 'map', key: 'string', value: 'int',
  }), undefined);
  assert.deepEqual(structFieldOrder(orderedStruct([
    ['second', 2], ['first', 'one'],
  ])), ['second', 'first']);
  const reordered = bind(orderedStruct([['second', 2], ['first', 'one']]));
  assert(reordered !== null && isStruct(reordered));
  assert.deepEqual(structFieldOrder(reordered), ['first', 'second']);
});
