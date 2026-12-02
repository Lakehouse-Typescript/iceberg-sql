import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  requireIcebergPredicate,
} from '../../../src/table-source/scan-predicate.ts';

test('rejects runtime predicates at the Iceberg API boundary', () => {
  assert.throws(
    () => requireIcebergPredicate({
      op: 'and',
      predicates: [
        { op: 'eq', column: ['id'], value: 1 },
        { op: 'runtime', evaluate: () => true },
      ],
    }),
    { message: 'Runtime predicates cannot be passed to Iceberg tables' },
  );
});
