import type {
  Expr, From, SelectFromStatement, SelectStatement,
} from '../parser/ast.ts';
import { identifierKey, sameIdentifier } from '../parser/identifiers.ts';
import { conjunction } from '../expression/expression-tree.ts';
import type { ScopeColumn } from '../expression/expression.ts';
import { conjunctions } from '../query/join/join-predicates.ts';
import { windowCalls } from '../query/window/window.ts';

// Only fold small integer bounds whose arithmetic fits a signed SQL integer.
function bound(expr: Expr): number | undefined {
  if (expr.type === 'integer' && /^\d{1,9}$/.test(expr.value)) {
    return Number(expr.value);
  }
  if (expr.type === 'binary' && expr.op === '+' &&
    expr.left.type === 'integer' && expr.right.type === 'integer') {
    const a = bound(expr.left), b = bound(expr.right);
    if (a !== undefined && b !== undefined) {
      return a + b;
    }
  }
}

function simpleProjection(query: SelectFromStatement): boolean {
  return !query.limit && !query.windows && !query.orderBy &&
    !query.columns.some(({ expr, aliases }) =>
      aliases || (expr.type === 'ref' && expr.name === '*')) &&
    !windowCalls(query.columns.map(c => c.expr)).length;
}

// A group key can be restricted before aggregation. Follow direct projections
// and UNION ALL by position, keeping every branch or abandoning the rewrite.
function restrict(
  query: SelectStatement, index: number, values: Expr[],
): SelectStatement | undefined {
  if (query.type === 'set' && query.all && query.operation === 'union') {
    const left = restrict(query.left, index, values);
    const right = restrict(query.right, index, values);
    return left && right && { ...query, left, right };
  }
  if (query.type !== 'select' || !simpleProjection(query)) {
    return;
  }
  const key = query.columns[index]?.expr;
  if (key?.type !== 'ref' || key.table) {
    return;
  }
  if (query.groupBy) {
    const { items } = query.groupBy;
    if (!items.every(item => item.type === 'ref') ||
      !items.some(item => item.type === 'ref' && !item.table &&
        sameIdentifier(item.name, key.name))) {
      return;
    }
    const predicate: Expr = {
      type: 'binary', op: 'IN', left: key,
      right: { type: 'list', expressions: values },
    };
    return {
      ...query,
      where: query.where ? conjunction([query.where, predicate]) : predicate,
    };
  }
  const source = query.from?.[0];
  if (query.from?.length !== 1 || source?.type !== 'statement' ||
    source.columnNames || source.statement.type !== 'select') {
    return;
  }
  const input = source.statement;
  const slot = input.columns.findIndex(({ expr, alias }) =>
    sameIdentifier(alias?.name ?? (expr.type === 'ref' ? expr.name : undefined),
      key.name));
  if (slot < 0) {
    return;
  }
  const statement = restrict(input, slot, values);
  return statement && { ...query, from: [{ ...source, statement }] };
}

function consumerAliases(sources: From[], name: string) {
  const aliases = new Set<string>();
  for (const source of sources) {
    if (source.type !== 'table' || source.name.schema ||
      source.name.columnNames || !sameIdentifier(source.name.name, name) ||
      (source.join && source.join.type !== 'INNER JOIN' &&
        source.join.type !== 'CROSS JOIN')) {
      return;
    }
    aliases.add(identifierKey(source.name.alias ?? name));
  }
  return aliases;
}

/** Keep the union of keys requested by every consumer of a shared CTE. */
export function filterCteGroups(
  query: SelectStatement, outer: SelectStatement, name: string,
  references: number, columns: readonly ScopeColumn[],
): SelectStatement | undefined {
  if (outer.type !== 'select' || !outer.where || !outer.from ||
    outer.from.length !== references) {
    return;
  }
  const aliases = consumerAliases(outer.from, name);
  if (aliases?.size !== references) {
    return;
  }
  const requests = new Map<string, Map<string, number>>();
  for (const term of conjunctions(outer.where)) {
    if (term.type !== 'binary' || term.op !== '=' || term.quantifier) {
      continue;
    }
    const [left, right] = term.left.type === 'ref'
      ? [term.left, term.right] : [term.right, term.left];
    if (left.type !== 'ref' || !left.table || left.table.schema) {
      continue;
    }
    const alias = identifierKey(left.table.name);
    const value = bound(right);
    if (!aliases.has(alias) || value === undefined) {
      continue;
    }
    const key = identifierKey(left.name);
    const byAlias = requests.get(key) ?? new Map<string, number>();
    byAlias.set(alias, value);
    requests.set(key, byAlias);
  }
  for (const [key, byAlias] of requests) {
    if (byAlias.size !== references) {
      continue;
    }
    const index = columns.findIndex(column =>
      identifierKey(column.name) === key &&
      (column.type === 'integer' || column.type === 'bigint'));
    if (index < 0) {
      continue;
    }
    const values = [...new Set(byAlias.values())].map((n): Expr =>
      ({ type: 'integer', value: String(n) }));
    const filtered = restrict(query, index, values);
    if (filtered) {
      return filtered;
    }
  }
}
