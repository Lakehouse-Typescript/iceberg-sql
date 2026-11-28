import type { Expr } from './sql/ast.ts';
import { columnIndex, compileExpression, expressionChildren, matchesQualifier } from './expression.ts';
import type { ScopeColumn } from './expression.ts';
import type { Relation } from './plan.ts';
import { keyPart, rowKey, truth } from './values.ts';
import type { SqlRow } from './values.ts';

export function conjunctions(expression: Expr | null | undefined): Expr[] {
  if (!expression) return [];
  if (expression.type !== 'binary' || expression.op !== 'AND') return [expression];
  return [...conjunctions(expression.left), ...conjunctions(expression.right)];
}

export function impliedConjunctions(expression: Expr | null | undefined): Expr[] {
  if (expression?.type === 'binary' && expression.op === 'OR') {
    const left = impliedConjunctions(expression.left);
    const right = new Set(impliedConjunctions(expression.right).map((item) => JSON.stringify(item)));
    return [expression, ...left.filter((item) => right.has(JSON.stringify(item)))];
  }
  if (expression?.type === 'binary' && expression.op === 'AND') {
    return [...impliedConjunctions(expression.left), ...impliedConjunctions(expression.right)];
  }
  return expression ? [expression] : [];
}

export function references(expression: Expr): number {
  if (expression.type === 'ref') return 1;
  if (expression.type === 'select' || expression.type === 'with' || expression.type === 'values') return Infinity;
  return expressionChildren(expression).reduce((count, child) => count + references(child), 0);
}

export function usesOnly(expression: Expr, columns: readonly ScopeColumn[]): boolean {
  if (expression.type === 'ref') {
    return columns.some((column) => column.name === expression.name && matchesQualifier(column, expression.table));
  }
  return expressionChildren(expression).every((child) => usesOnly(child, columns));
}

export function localFilters(relation: Relation, conditions: readonly Expr[], parameters: SqlRow): Relation {
  const local = conditions.filter((condition) => Number.isFinite(references(condition)) && references(condition) > 0 && usesOnly(condition, relation.columns));
  if (!local.length) return relation;
  const tests = local.map((condition) => compileExpression(condition, { columns: relation.columns, parameters }));
  return {
    ...relation,
    estimatedRows: relation.estimatedRows === undefined ? undefined : Math.max(1, relation.estimatedRows * 0.25 ** local.length),
    plan: { operator: 'Filter', detail: `${local.length} input predicates`, inputs: [relation.plan] },
    async *rows(signal) {
      for await (const row of relation.rows(signal)) {
        if (tests.every((predicate) => truth(predicate(row)) === true)) yield row;
      }
    },
  };
}

function keysFor(left: Relation, right: Relation, tests: readonly Expr[]): [number, number][] {
  const keys: [number, number][] = [];
  for (const test of tests) {
    if (test.type !== 'binary' || test.op !== '=' || test.left.type !== 'ref' || test.right.type !== 'ref') continue;
    const a = test.left;
    const b = test.right;
    const aLeft = usesOnly(a, left.columns);
    const aRight = usesOnly(a, right.columns);
    const bLeft = usesOnly(b, left.columns);
    const bRight = usesOnly(b, right.columns);
    if (aLeft && bRight && !aRight && !bLeft) {
      keys.push([columnIndex(left.columns, a), columnIndex(right.columns, b)]);
    } else if (aRight && bLeft && !aLeft && !bRight) {
      keys.push([columnIndex(left.columns, b), columnIndex(right.columns, a)]);
    }
  }
  return keys;
}

function joinKey(row: SqlRow, columns: readonly number[]): string | null {
  if (columns.length === 1) {
    const value = row[columns[0]];
    return value === null ? null : keyPart(value);
  }
  const values = columns.map((column) => row[column]);
  return values.includes(null) ? null : rowKey(values);
}

function rowsFor(relation: Relation): number {
  return relation.estimatedRows ?? 100_000;
}

function estimateJoin(left: Relation, right: Relation, keys: readonly [number, number][]): number {
  const leftRows = rowsFor(left);
  const rightRows = rowsFor(right);
  if (!keys.length) return leftRows * rightRows;
  const distinct = (relation: Relation, position: number, rows: number) =>
    Math.min(rows, relation.columns[position].distinctValues ?? rows);
  const groups = Math.max(1, ...keys.map(([a, b]) => Math.max(distinct(left, a, leftRows), distinct(right, b, rightRows))));
  return leftRows * rightRows / groups;
}

export function joinRelations(left: Relation, right: Relation, type: 'INNER JOIN' | 'CROSS JOIN' | 'LEFT JOIN' | 'RIGHT JOIN' | 'FULL JOIN', conditions: readonly Expr[], parameters: SqlRow): Relation {
  const columns = [...left.columns, ...right.columns];
  const keys = keysFor(left, right, conditions);
  const predicates = conditions.map((condition) => compileExpression(condition, { columns, parameters }));
  const preserveLeft = type === 'LEFT JOIN' || type === 'FULL JOIN';
  const preserveRight = type === 'RIGHT JOIN' || type === 'FULL JOIN';
  const leftKeys = keys.map(([index]) => index);
  const rightKeys = keys.map(([, index]) => index);
  const nullLeft = left.columns.map(() => null);
  const nullRight = right.columns.map(() => null);
  const leftSize = rowsFor(left);
  const rightSize = rowsFor(right);
  const buildRight = preserveLeft || !preserveRight && rightSize <= leftSize;
  const build = buildRight ? right : left;
  const probe = buildRight ? left : right;
  const buildKeys = buildRight ? rightKeys : leftKeys;
  const probeKeys = buildRight ? leftKeys : rightKeys;
  const keepBuild = buildRight ? preserveRight : preserveLeft;
  const keepProbe = buildRight ? preserveLeft : preserveRight;
  const combine = buildRight ? (probeRow: SqlRow, buildRow: SqlRow) => [...probeRow, ...buildRow] :
    (probeRow: SqlRow, buildRow: SqlRow) => [...buildRow, ...probeRow];
  return {
    columns,
    estimatedRows: Math.max(estimateJoin(left, right, keys), preserveLeft ? leftSize : 0, preserveRight ? rightSize : 0),
    plan: { operator: keys.length ? 'HashJoin' : 'NestedLoopJoin', detail: type, inputs: [left.plan, right.plan] },
    async *rows(signal) {
      interface Entry { row: SqlRow; matched?: boolean }
      const all: Entry[] = [];
      const index = new Map<string, Entry[]>();
      for await (const row of build.rows(signal)) {
        const entry: Entry = { row };
        if (keepBuild || !keys.length) all.push(entry);
        if (!keys.length) continue;
        const value = joinKey(row, buildKeys);
        if (value === null) continue;
        const bucket = index.get(value);
        if (bucket) bucket.push(entry);
        else index.set(value, [entry]);
      }
      for await (const row of probe.rows(signal)) {
        const value = keys.length ? joinKey(row, probeKeys) : null;
        const candidates = !keys.length ? all : value === null ? undefined : index.get(value);
        let matched = false;
        for (const entry of candidates ?? []) {
          const combined = combine(row, entry.row);
          if (!predicates.every((test) => truth(test(combined)) === true)) continue;
          matched = true;
          if (keepBuild) entry.matched = true;
          yield combined;
        }
        if (!matched && keepProbe) yield combine(row, buildRight ? nullRight : nullLeft);
      }
      if (keepBuild) {
        for (const entry of all) {
          if (!entry.matched) yield combine(buildRight ? nullLeft : nullRight, entry.row);
        }
      }
    },
  };
}

export function joinInnerInputs(inputs: readonly Relation[], conditions: readonly Expr[], parameters: SqlRow): Relation {
  const remaining = [...inputs].sort((a, b) => rowsFor(a) - rowsFor(b));
  let result = remaining.shift()!;
  while (remaining.length) {
    let bestIndex = 0;
    let bestCost = Infinity;
    let foundJoin = false;
    for (const [index, next] of remaining.entries()) {
      const keys = keysFor(result, next, conditions);
      if (foundJoin && !keys.length) continue;
      const cost = estimateJoin(result, next, keys);
      if ((!foundJoin && keys.length) || cost < bestCost) {
        bestIndex = index;
        bestCost = cost;
        foundJoin = keys.length > 0;
      }
    }
    const next = remaining.splice(bestIndex, 1)[0];
    const columns = [...result.columns, ...next.columns];
    const eligible = conditions.filter((condition) => Number.isFinite(references(condition)) && usesOnly(condition, columns) &&
      !usesOnly(condition, result.columns) && !usesOnly(condition, next.columns));
    result = joinRelations(result, next, 'INNER JOIN', eligible, parameters);
  }
  const columns = inputs.flatMap((input) => input.columns);
  const order = columns.map((column) => result.columns.indexOf(column));
  if (order.every((index, natural) => index === natural)) return result;
  const planned = result;
  return {
    ...planned,
    columns,
    async *rows(signal) {
      for await (const row of planned.rows(signal)) yield order.map((index) => row[index]);
    },
  };
}
