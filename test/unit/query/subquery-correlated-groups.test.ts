import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Expr, GroupBy } from '../../../src/parser/ast.ts';
import {
  groupingHasEmptySet,
} from '../../../src/query/subquery/subquery-correlated-groups.ts';

const key: Expr = { type: 'ref', name: 'key' };

test('detects empty sets across nested grouping forms', () => {
  const grouping = (item: GroupBy['items'][number]) =>
    groupingHasEmptySet({ items: [item] });

  assert.equal(groupingHasEmptySet(undefined), true);
  assert.equal(groupingHasEmptySet({ items: [key] }), false);
  assert.equal(grouping({ type: 'rollup', items: [key] }), true);
  assert.equal(grouping({ type: 'cube', items: [] }), true);
  assert.equal(
    grouping({ type: 'grouping-sets', items: [key] }),
    false,
  );
  assert.equal(
    grouping({
      type: 'grouping-sets',
      items: [key, { type: 'grouping-tuple', items: [] }],
    }),
    true,
  );
  assert.equal(grouping({ type: 'grouping-tuple', items: [key] }), false);
  assert.equal(grouping({ type: 'grouping-tuple', items: [] }), true);
  assert.equal(
    groupingHasEmptySet({
      columns: [key],
      items: [{ type: 'rollup', items: [] }],
    }),
    false,
  );
});
