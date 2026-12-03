import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  ExpressionContext,
} from '../../../src/expression/expression.ts';
import type {
  PreparedSelect,
} from '../../../src/query/select/select-planner.ts';
import {
  prepareWindowRows,
} from '../../../src/query/select/select-runtime-prepare.ts';
import type { SqlRow } from '../../../src/values/values.ts';

async function* rows(...values: SqlRow[]) {
  yield* values;
}

test('prepares lead, lag, and aggregate window expressions per row', async () => {
  const windows: PreparedSelect['windowInputs'] = [
    {
      call: {
        type: 'call', function: { name: 'lead' }, args: [], over: {},
      },
      expressions: [],
    },
    {
      call: {
        type: 'call', function: { name: 'lag' }, args: [], over: {},
      },
      expressions: [],
    },
    {
      call: {
        type: 'call', function: { name: 'sum' }, args: [], over: {},
      },
      expressions: [],
    },
  ];
  const context: ExpressionContext = { columns: [], parameters: [] };
  const prepared = prepareWindowRows(rows([1n]), windows, context);
  const output: SqlRow[] = [];
  for await (const row of prepared) {
    output.push(row);
  }

  assert.deepEqual(output, [[1n]]);
});
