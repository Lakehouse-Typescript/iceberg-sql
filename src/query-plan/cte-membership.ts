import type {
  From, SelectFromStatement, SelectStatement,
} from '../parser/ast.ts';
import { identifierKey, sameIdentifier } from '../parser/identifiers.ts';
import { conjunctions } from '../query/join/join-predicates.ts';
import { distinctRows } from '../query/select/select-stream.ts';
import type { Relation } from './plan.ts';
import { requireValue } from '../shared/require-value.ts';
import { profiled } from '../runtime/profile.ts';

function lookupSources(sources: From[], name: string): number {
  let matches = 0;
  for (const source of sources) {
    if (source.type !== 'table' || source.name.columnNames ||
      source.join || source.snapshot || source.range) {
      return 0;
    }
    if (!source.name.schema && sameIdentifier(source.name.name, name)) {
      matches++;
    }
  }
  return matches;
}

function membershipKeys(
  sub: SelectFromStatement, name: string, names: Set<string>,
): number {
  if (!sub.from || sub.limit || sub.groupBy || sub.having ||
    sub.orderBy || sub.windows || sub.columns.length !== 1) {
    return 0;
  }
  const value = sub.columns[0]?.expr;
  if (value?.type !== 'ref' || value.name === '*') {
    return 0;
  }
  const matches = lookupSources(sub.from, name);
  if (!matches) {
    return 0;
  }
  names.add(identifierKey(value.name));
  for (const term of conjunctions(sub.where)) {
    if (term.type !== 'binary' || term.op !== '=' || term.quantifier ||
      term.left.type !== 'ref' || term.right.type !== 'ref') {
      return 0;
    }
    names.add(identifierKey(term.left.name));
    names.add(identifierKey(term.right.name));
  }
  return matches;
}

// IN and NOT IN observe presence, including a null key, but never multiplicity.
// Keep one representative for each key when every reference is such a lookup.
export function membershipInput(
  relation: Relation, outer: SelectStatement, name: string, references: number,
): Relation {
  if (outer.type !== 'select' || !outer.where) {
    return relation;
  }
  const names = new Set<string>();
  let uses = 0;
  for (const test of conjunctions(outer.where)) {
    if (test.type !== 'binary' || (test.op !== 'IN' && test.op !== 'NOT IN') ||
      test.right.type !== 'select') {
      continue;
    }
    uses += membershipKeys(test.right, name, names);
  }
  if (uses !== references) {
    return relation;
  }
  const keys = relation.columns.flatMap((column, i) =>
    names.has(identifierKey(column.name)) ? [i] : []);
  // A nested path can depend on a column through its qualifier.
  if (relation.columns.some(c => c.icebergFieldType?.type === 'struct')) {
    return relation;
  }
  if (!keys.length || keys.some(i => {
    const type = relation.columns[i]?.type;
    return type !== 'integer' && type !== 'bigint';
  })) {
    return relation;
  }
  return profiled({
    columns: relation.columns,
    estimatedRows: relation.estimatedRows,
    plan: { operator: 'Distinct', inputs: [relation.plan] },
    rows: signal => distinctRows(
      relation.rows(signal),
      row => keys.map(i => requireValue(row[i], 'Missing membership key')),
      signal,
    ),
  });
}
