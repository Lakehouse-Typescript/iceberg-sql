import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  ColumnDefinition, CreateTableStatement, DataType,
} from '../../../src/parser/ast.ts';
import type { IcebergColumn } from '../../../src/table-source/source.ts';
import {
  icebergType,
  partitionField,
  tableDefinition,
} from '../../../src/iceberg/catalog/catalog-definition.ts';
import {
  icebergTypedPrimitive,
} from '../../../src/iceberg/catalog/catalog-primitives.ts';

test('maps SQL primitive aliases and preserves nested Iceberg field IDs', () => {
  let nextId = 0;
  const next = () => ++nextId;
  assert.equal(icebergTypedPrimitive({ name: 'integer' }, next), 'int');
  assert.equal(icebergTypedPrimitive({ name: 'bigint' }, next), 'long');
  assert.equal(icebergTypedPrimitive({ name: 'real' }, next), 'float');
  assert.equal(
    icebergTypedPrimitive({ name: 'double precision' }, next), 'double',
  );
  assert.equal(icebergTypedPrimitive({ name: 'text' }, next), 'string');
  assert.equal(icebergTypedPrimitive({ name: 'file' }, next), 'file');
  assert.equal(nextId, 6);

  const nested = icebergType({
    name: 'struct',
    fields: [
      {
        name: 'items',
        dataType: { name: 'array', element: { name: 'int' } },
        required: false,
      },
      {
        name: 'lookup',
        dataType: {
          name: 'map', entries: [{ name: 'string' }, { name: 'long' }],
        },
        required: true,
      },
    ],
  });
  assert.deepEqual(nested, {
    type: 'struct',
    fields: [
      {
        id: 1,
        name: 'items',
        type: {
          type: 'list',
          'element-id': 2,
          element: 'int',
          'element-required': false,
        },
        required: false,
      },
      {
        id: 3,
        name: 'lookup',
        type: {
          type: 'map',
          'key-id': 4,
          key: 'string',
          'value-id': 5,
          value: 'long',
          'value-required': false,
        },
        required: true,
      },
    ],
  });
});

test('validates fixed, decimal, timestamp, and unsupported SQL types', () => {
  const convert = (name: string, modifiers?: number[]) =>
    icebergTypedPrimitive({ name, ...(modifiers && { modifiers }) }, () => 1);
  assert.equal(convert('boolean'), 'boolean');
  assert.equal(convert('fixed', [4]), 'fixed[4]');
  assert.throws(() => convert('fixed'), /FIXED requires/);
  assert.equal(convert('decimal', [8, 2]), 'decimal(8,2)');
  assert.equal(convert('decimal'), 'decimal(10,0)');
  assert.equal(convert('timestamp', [9]), 'timestamp_ns');
  assert.equal(convert('timestamptz', [6]), 'timestamptz');
  assert.equal(convert('varchar', [12]), 'string');
  assert.throws(() => convert('fixed', [0]), /FIXED requires/);
  assert.throws(() => convert('decimal', [3, 4]), /DECIMAL precision/);
  assert.throws(() => convert('decimal', [8, 2, 1]), /DECIMAL precision/);
  assert.throws(() => convert('timestamp', [3]), /Iceberg timestamps use/);
  assert.throws(() => convert('int', [4]), /Unsupported modifiers/);
  assert.throws(() => convert('uuid', [1]), /Unsupported modifiers/);
  assert.throws(() => convert('money'), /Unsupported Iceberg SQL column type/);
});

test('normalizes partition transforms and rejects invalid partition sources', () => {
  const fields = [
    { name: 'created', id: 5, type: 'timestamp' },
    { name: 'ID', id: 6, type: 'long' },
  ];
  assert.deepEqual(
    partitionField({ transform: 'years', source: 'created' }, fields),
    { 'source-id': 5, name: 'created_year', transform: 'year' },
  );
  assert.deepEqual(
    partitionField({
      transform: 'bucket', source: 'id', argument: 16, name: 'bucketed',
    }, fields),
    { 'source-id': 6, name: 'bucketed', transform: 'bucket[16]' },
  );
  assert.throws(() => partitionField({
    transform: 'identity', source: 'missing',
  }, fields), { sqlCode: 'COLUMN_NOT_FOUND' });
  assert.throws(() => partitionField({
    transform: 'identity', source: 'ID',
  }, [...fields, { name: 'id', id: 7, type: 'long' }]), {
    sqlCode: 'AMBIGUOUS_COLUMN',
  });
  assert.throws(() => partitionField({
    transform: 'identity', source: 'file',
  }, [{ name: 'file', id: 8, type: 'file' }]), {
    sqlCode: 'UNSUPPORTED_FEATURE',
  });
  assert.throws(() => partitionField({
    transform: 'void', source: 'ID',
  }, fields), { sqlCode: 'UNSUPPORTED_FEATURE' });
});

test('builds CTAS schemas and rejects mismatched or unsupported definitions', () => {
  const statement: CreateTableStatement = {
    type: 'create-table',
    target: { name: 'events' },
    ifNotExists: false,
    columns: [],
    properties: { 'format-version': '4', owner: 'analytics' },
    partitions: [{ transform: 'identity', source: 'col1' }],
  };
  const definition = tableDefinition(statement, [
    { name: '?column?', type: 'integer' },
    { name: 'details', type: 'struct', icebergFieldType: {
      type: 'struct',
      fields: [{ name: 'label', type: 'string', required: true }],
    } },
    { name: 'identifier', type: 'string', icebergType: 'uuid' },
  ]);
  assert.deepEqual(definition.schema.fields, [
    { id: 1, name: 'col1', type: 'int', required: false },
    {
      id: 2,
      name: 'details',
      type: {
        type: 'struct',
        fields: [{ id: 3, name: 'label', type: 'string', required: true }],
      },
      required: false,
    },
    { id: 4, name: 'identifier', type: 'uuid', required: false },
  ]);
  assert.deepEqual(definition.partitionSpec?.fields, [{
    'source-id': 1,
    name: 'col1',
    transform: 'identity',
    'field-id': 1_000,
  }]);
  const withoutPartitions = { ...statement };
  delete withoutPartitions.partitions;
  assert.throws(() => tableDefinition({
    ...withoutPartitions,
    columns: [{
      name: 'target', dataType: { name: 'integer' }, required: false,
    }],
  }, [
    { name: 'one', type: 'integer' },
    { name: 'two', type: 'integer' },
  ]), /different column counts/);
  assert.throws(() => tableDefinition(statement, [
    { name: 'amount', type: 'decimal' },
  ]), /Specify a type for CREATE TABLE AS column/);
  assert.throws(() => tableDefinition({
    ...statement,
    properties: { 'format-version': '9' },
  }), /Invalid Iceberg format version/);
  assert.throws(() => tableDefinition({
    ...statement,
    columns: [
      { name: 'ID', dataType: { name: 'int' }, required: false },
      { name: 'id', dataType: { name: 'int' }, required: false },
    ],
  }), /Duplicate CREATE TABLE column/);
  assert.throws(() => tableDefinition({
    ...statement,
    properties: { 'format-version': '3' },
    constraints: [{
      name: 'items_key', type: 'unique', columns: ['id'], enforced: true,
    }],
  }), /Table constraints require Iceberg format version 4/);
  assert.throws(() => tableDefinition({
    ...statement,
    properties: { 'format-version': '2' },
    columns: [{
      name: 'id',
      dataType: { name: 'int' },
      required: false,
      defaultExpression: { type: 'integer', value: '1' },
    }],
  }), /Column defaults require Iceberg format version 3 or later/);
  assert.equal(tableDefinition({
    type: 'create-table',
    target: { name: 'default_format' },
    ifNotExists: false,
    columns: [],
  }).schema.fields.length, 0);
});

test('reassigns nested CTAS field IDs and parses native Iceberg types', () => {
  const statement: CreateTableStatement = {
    type: 'create-table',
    target: { name: 'events' },
    ifNotExists: false,
    columns: [],
    properties: { 'format-version': '4' },
  };
  const source: readonly IcebergColumn[] = [
    {
      name: 'nested',
      type: 'struct',
      icebergType: 'struct',
      icebergFieldType: {
        type: 'struct',
        fields: [
          {
            name: 'labels',
            required: true,
            type: { type: 'list', element: 'string', 'element-required': true },
          },
          {
            name: 'lookup',
            type: {
              type: 'map',
              key: 'string',
              value: {
                type: 'struct',
                fields: [{ name: 'score', type: 'decimal(8, 2)' }],
              },
              'value-required': true,
            },
          },
        ],
      },
    },
    { name: 'fixed_data', type: 'binary', icebergType: 'fixed[8]' },
    { name: 'event_time', type: 'timestamp', icebergType: 'timestamp_ns' },
  ];

  const fields = tableDefinition(statement, source).schema.fields;
  assert.equal(fields[0]?.id, 1);
  assert.deepEqual(fields[0]?.type, {
    type: 'struct',
    fields: [
      {
        id: 2,
        name: 'labels',
        type: {
          type: 'list',
          'element-id': 3,
          element: 'string',
          'element-required': true,
        },
        required: true,
      },
      {
        id: 4,
        name: 'lookup',
        type: {
          type: 'map',
          'key-id': 5,
          key: 'string',
          'value-id': 6,
          value: {
            type: 'struct',
            fields: [{
              id: 7, name: 'score', type: 'decimal(8,2)', required: false,
            }],
          },
          'value-required': true,
        },
        required: false,
      },
    ],
  });
  assert.equal(fields[1]?.type, 'fixed[8]');
  assert.equal(fields[2]?.type, 'timestamp_ns');
  assert.throws(() => tableDefinition({
    ...statement,
    properties: { 'format-version': '3' },
  }, [{ name: 'asset', type: 'file' }]), /FILE columns require/);
});

test('applies CTAS defaults and primary-key requiredness', () => {
  const definition = tableDefinition({
    type: 'create-table',
    target: { name: 'events' },
    ifNotExists: false,
    properties: { 'format-version': '4' },
    columns: [
      {
        name: 'id',
        dataType: { name: 'int' },
        required: false,
        comment: 'event identifier',
        defaultExpression: { type: 'integer', value: '7' },
      },
      {
        name: 'created_at',
        dataType: { name: 'timestamp' },
        required: false,
        defaultExpression: {
          type: 'call',
          function: { name: 'current_timestamp' },
          args: [],
        },
      },
    ],
    constraints: [{
      name: 'events_pk',
      type: 'primary-key',
      columns: ['id'],
      enforced: true,
    }],
  });

  assert.equal(definition.schema.fields[0]?.required, true);
  assert.equal(definition.schema.fields[0]?.doc, 'event identifier');
  assert.equal(definition.schema.fields[0]?.['initial-default'], 7);
  assert.deepEqual(definition.schema.fields[0]?.['write-default'], 7);
  assert.equal(definition.schema.fields[1]?.['initial-default'], undefined);
  assert.deepEqual(definition.schema.fields[1]?.['write-default'], {
    type: 'apply',
    function: {
      catalog: 'sql_functions',
      identifier: ['current_timestamp'],
    },
    arguments: [],
  });
  assert.equal(definition.constraints?.length, 1);
});

test('builds defaults nested in struct, list, and map definitions', () => {
  const defaultField: ColumnDefinition = {
    name: 'value',
    dataType: { name: 'int' },
    required: false,
    defaultExpression: { type: 'integer', value: '1' },
  };
  const types: readonly DataType[] = [
    { name: 'struct', fields: [defaultField] },
    { name: 'array', element: { name: 'struct', fields: [defaultField] } },
    {
      name: 'map',
      entries: [
        { name: 'string' },
        { name: 'struct', fields: [defaultField] },
      ],
    },
  ];
  const definition = tableDefinition({
    type: 'create-table',
    target: { name: 'nested_defaults' },
    ifNotExists: false,
    properties: { 'format-version': '4' },
    columns: types.map((dataType, index) => ({
      name: `nested_${index}`,
      dataType,
      required: false,
    })),
  });
  assert.equal(definition.schema.fields.length, 3);
});
