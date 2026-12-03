import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ScopeColumn } from '../../../src/expression/expression.ts';
import { parseSql } from '../../../src/parser/parse.ts';
import { outputColumn } from '../../../src/query-plan/output-column.ts';

function expression(sql: string) {
  const statement = parseSql(`SELECT ${sql}`);
  if (statement.type !== 'select') {
    throw new Error('Expected a SELECT expression');
  }
  const selected = statement.columns[0]?.expr;
  if (!selected) {
    throw new Error('Missing selected expression');
  }
  return selected;
}

test('retains nested aggregate storage and nanosecond timestamp precision', () => {
  const aggregate = outputColumn(
    'values',
    expression('array_agg(value)'),
    { columns: [{ name: 'value', type: 'integer' }], parameters: [] },
  );
  assert.deepEqual(aggregate.icebergFieldType, {
    type: 'list',
    element: 'int',
    'element-required': true,
  });

  const columns: readonly ScopeColumn[] = [
    { name: 't', type: 'timestamp', icebergType: 'timestamp_ns' },
    { name: 'value', type: 'integer', icebergType: 'int' },
  ];
  const context = { columns, parameters: [] };
  for (const sql of [
    "CAST('2024-01-02 03:04:05.123456789' AS TIMESTAMP(9))",
    'CAST(t AS TIMESTAMP)',
    't + INTERVAL 1 SECOND',
    't - INTERVAL 1 SECOND',
    "CASE WHEN TRUE THEN t ELSE " +
      "CAST('2024-01-02 03:04:05.123456789' AS TIMESTAMP(9)) END",
  ]) {
    assert.equal(outputColumn('precise', expression(sql), context).icebergType,
      'timestamp_ns', sql);
  }
  assert.equal(
    outputColumn(
      'microsecond',
      expression("CAST('2024-01-02 03:04:05.123456' AS TIMESTAMP(6))"),
      context,
    ).icebergType,
    'timestamp',
  );

  assert.equal(
    outputColumn('minimum', expression('min(value)'), context).icebergType,
    'int',
  );
});

test('keeps malformed timestamp literals out of output storage inference', () => {
  const output = outputColumn(
    'invalid',
    expression("CAST('not a timestamp' AS TIMESTAMP)"),
    { columns: [], parameters: [] },
  );
  assert.equal(output.type, 'timestamp');
  assert.equal(output.icebergType, undefined);

  const opaque = outputColumn('opaque', expression('opaque'), {
    columns: [{
      name: 'opaque',
      type: 'string',
      icebergFieldType: { type: 'uuid' },
    }],
    parameters: [],
  });
  assert.equal(opaque.icebergType, 'uuid');
});
