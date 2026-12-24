import {
  expressionChildren,
  isAggregate,
  selectExpressions,
} from '../expression/expression.ts';
import { isQuery } from '../query/subquery/subquery.ts';
import { requireValue } from '../shared/require-value.ts';
import { identifierKey, sameIdentifier } from '../parser/identifiers.ts';
import type { RuntimeTableProvider } from '../table-source/source.ts';
import type {
  Expr,
  From,
  QName,
  SelectFromStatement,
  SelectStatement,
} from '../parser/ast.ts';

export function tableName(name: QName): string {
  return name.schema === undefined
    ? name.name
    : `${name.schema}.${name.name}`;
}

export function nameParts(name: QName): string[] {
  return [
    ...(name.path ?? (name.schema === undefined ? [] : [name.schema])),
    name.name,
  ];
}

export function tableKey(name: QName): string {
  return JSON.stringify(nameParts(name));
}

export function registeredTableKey(name: string): string {
  return 'registered:' + identifierKey(name);
}

export function resolvedTable(
  tables: ReadonlyMap<string, RuntimeTableProvider>,
  name: QName,
): RuntimeTableProvider | undefined {
  return tables.get(registeredTableKey(tableName(name))) ??
    tables.get(tableKey(name));
}

export function tableReferences(
  statement: SelectStatement,
): Map<string, QName> {
  const names = new Map<string, QName>();
  visitTableReferences(statement, (source) =>
    names.set(tableKey(source.name), source.name),
  );
  return names;
}

export function forEachTableReference(
  statement: SelectStatement,
  reference: (name: QName) => void,
): void {
  visitTableReferences(statement, (source) => reference(source.name));
}

export function tableReferenceCount(
  statement: SelectStatement,
  name: string,
): number {
  let count = 0;
  visitTableReferences(statement, (source) => {
    if (
      source.name.schema === undefined &&
      sameIdentifier(source.name.name, name)
    ) {
      count++;
    }
  });
  return count;
}

export function recursiveReferences(
  statement: SelectStatement,
  name: string,
): { found: boolean; blocked?: string | undefined } {
  let found = false;
  let blocked: string | undefined;
  visitTableReferences(
    statement,
    (source, placement) => {
      if (
        source.name.schema !== undefined ||
        !sameIdentifier(source.name.name, name)
      ) {
        return;
      }
      found = true;
      blocked ??= placement;
    },
    true,
  );
  return { found, blocked };
}

function hasFunction(
  expr: Expr,
  predicate: (expression: Expr) => boolean,
): boolean {
  return (
    predicate(expr) ||
    expressionChildren(expr).some((child) => hasFunction(child, predicate))
  );
}

function selectPlacement(
  query: SelectFromStatement,
  expressions: readonly Expr[],
): string | undefined {
  if (query.orderBy) {
    return 'ORDER BY';
  }
  if (
    query.groupBy ||
    query.having ||
    expressions.some((expr) => hasFunction(expr, isAggregate))
  ) {
    return 'aggregation';
  }
  if (
    expressions.some((expr) =>
      hasFunction(expr, (child) => child.type === 'call' && !!child.over),
    )
  ) {
    return 'window functions';
  }
}

function visitTableReferences(
  statement: SelectStatement,
  reference: (
    source: Extract<From, { type: 'table' }>,
    blocked?: string,
  ) => void,
  validatePlacement = false,
): void {
  const expression = (
    expr: Expr,
    common: ReadonlySet<string>,
    blocked?: string,
  ): void => {
    if (isQuery(expr)) {
      visit(expr, common, blocked);
    } else {
      for (const child of expressionChildren(expr)) {
        expression(child, common, blocked);
      }
    }
  };

  function visitSource(
    source: From,
    common: ReadonlySet<string>,
    placement: string | undefined,
  ): void {
    if (source.type === 'statement') {
      visit(source.statement, common, placement);
    } else if (source.type === 'unnest') {
      expression(source.value, common, placement);
    } else if (
      !source.name.rangeArgs &&
      (source.name.schema !== undefined ||
        !common.has(identifierKey(source.name.name)))
    ) {
      reference(source, placement);
    }
  }

  function visitSelect(
    query: SelectFromStatement,
    common: ReadonlySet<string>,
    blocked: string | undefined,
  ): void {
    const expressions = selectExpressions(query);
    if (validatePlacement) {
      blocked ??= selectPlacement(query, expressions);
    }
    const sources = query.from ?? [];
    let blockedOnLeft: string | undefined;
    for (let index = sources.length - 1; index >= 0; index--) {
      const source = requireValue(sources[index], 'Missing query source');
      const join = validatePlacement ? source.join?.type : undefined;
      const placement =
        blocked ??
        blockedOnLeft ??
        (join === 'LEFT JOIN' || join === 'FULL JOIN' ||
            join === 'ANTI JOIN' ? join : undefined);
      visitSource(source, common, placement);
      if (source.join?.on) {
        expression(source.join.on, common, blocked ?? blockedOnLeft);
      }
      if (join === 'RIGHT JOIN' || join === 'FULL JOIN') {
        blockedOnLeft ??= join;
      }
      if (!source.join) {
        blockedOnLeft = undefined;
      }
    }
    for (const expr of expressions) {
      expression(expr, common, blocked);
    }
  }

  const visit = (
    query: SelectStatement,
    common: ReadonlySet<string>,
    blocked?: string,
  ): void => {
    switch (query.type) {
      case 'set':
        visit(query.left, common, blocked);
        visit(query.right, common, blocked);
        break;
      case 'ordered':
        visit(
          query.source,
          common,
          blocked ??
            (validatePlacement && query.orderBy ? 'ORDER BY' : undefined),
        );
        break;
      case 'with': {
        const scoped = new Set(common);
        for (const { alias, statement: binding } of query.bind) {
          if (query.recursive) {
            scoped.add(identifierKey(alias.name));
          }
          visit(binding, scoped, blocked);
          scoped.add(identifierKey(alias.name));
        }
        visit(query.in, scoped, blocked);
        break;
      }
      case 'values':
        for (const row of query.values) {
          for (const value of row) {
            expression(value, common, blocked);
          }
        }
        break;
      case 'select':
        visitSelect(query, common, blocked);
        break;
    }
  };
  visit(statement, new Set());
}
