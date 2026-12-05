import { invalidArgument, SqlError } from '../shared/errors.ts';
import { requireValue } from '../shared/require-value.ts';
import type {
  Expr,
  ExprCall,
  From,
  SelectedColumn,
  SelectFromStatement,
} from '../parser/ast.ts';
import { expressionChildren } from '../expression/expression.ts';
import type { SubqueryExpression } from '../expression/expression-context.ts';
import type { Relation } from '../query-plan/plan.ts';
import { expandColumns } from '../query/select/select.ts';
import type { RuntimeTableProvider } from '../table-source/source.ts';
import { identifierKey } from '../parser/identifiers.ts';
import type { SqlRow } from '../values/values.ts';
import { unnestColumns, unnestRelation } from './unnest.ts';

type ProviderMethod = (...argumentsList: unknown[]) => unknown;

function isProviderMethod(value: unknown): value is ProviderMethod {
  return typeof value === 'function';
}

export interface SelectExplode {
  readonly column: number;
  readonly call: ExprCall;
}

function explodeCalls(expression: Expr, found: ExprCall[] = []): ExprCall[] {
  if (
    expression.type === 'call' &&
    expression.function.schema === undefined &&
    expression.function.path === undefined &&
    identifierKey(expression.function.name) === 'explode'
  ) {
    found.push(expression);
  }
  for (const child of expressionChildren(expression)) {
    explodeCalls(child, found);
  }
  return found;
}

export function selectExplode(
  statement: SelectFromStatement,
): SelectExplode | undefined {
  const found = statement.columns.flatMap(({ expr }, column) =>
    explodeCalls(expr).map((call) => ({ column, call })),
  );
  if (found.length > 1) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      'Only one EXPLODE generator is allowed in a SELECT list',
    );
  }
  const [generator] = found;
  if (!generator) {
    if (statement.columns.some(({ aliases }) => aliases)) {
      throw invalidArgument(
        'Multiple column aliases require EXPLODE',
      );
    }
    return undefined;
  }
  const item = statement.columns[generator.column];
  if (item?.expr !== generator.call) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      'EXPLODE must be a top-level SELECT expression',
    );
  }
  if (
    generator.call.args.length !== 1 || generator.call.distinct ||
    generator.call.filter || generator.call.over
  ) {
    throw invalidArgument('EXPLODE requires one collection expression');
  }
  return generator;
}

export function lowerSelectExplode(
  statement: SelectFromStatement,
  source: Relation,
  generator: SelectExplode,
  parameters: SqlRow,
  maxStringLength: number,
  subqueries: ReadonlyMap<Expr, SubqueryExpression>,
): { statement: SelectFromStatement; source: Relation } {
  const originalColumns = source.columns;
  const names = new Set(
    originalColumns.flatMap(({ name, qualifier }) => [
      identifierKey(name),
      ...(qualifier ? [identifierKey(qualifier)] : []),
    ]),
  );
  const uniqueName = (prefix: string): string => {
    let index = 0;
    let name = `${prefix}_${index}`;
    while (names.has(identifierKey(name))) {
      index++;
      name = `${prefix}_${index}`;
    }
    names.add(identifierKey(name));
    return name;
  };
  const alias = uniqueName('__explode_source');
  const unnest: Extract<From, { type: 'unnest' }> = {
    type: 'unnest',
    value: requireValue(
      generator.call.args[0],
      'Missing EXPLODE collection expression',
    ),
    alias,
    ordinality: false,
  };
  const output = unnestColumns(
    unnest, originalColumns, parameters, maxStringLength,
  );
  const columnNames = output.map(() => ({
    name: uniqueName('__explode_column'),
  }));
  const loweredFrom = { ...unnest, columnNames };
  const loweredSource = unnestRelation(
    loweredFrom,
    source,
    parameters,
    maxStringLength,
    subqueries,
  );
  const generated = loweredSource.columns.slice(originalColumns.length);
  const item = requireValue(
    statement.columns[generator.column],
    'Missing EXPLODE select column',
  );
  let outputNames: SelectedColumn['alias'][];
  if (item.aliases) {
    if (item.aliases.length !== generated.length) {
      throw invalidArgument(
        `EXPLODE returns ${generated.length} columns but ` +
          `${item.aliases.length} aliases were supplied`,
      );
    }
    outputNames = item.aliases;
  } else if (item.alias) {
    if (generated.length !== 1) {
      throw invalidArgument(
        'Map EXPLODE requires two aliases: AS (key, value)',
      );
    }
    outputNames = [item.alias];
  } else {
    outputNames = generated.length === 1
      ? [{ name: 'col' }]
      : [{ name: 'key' }, { name: 'value' }];
  }
  const columns = statement.columns.flatMap((selected, index) => {
    if (index === generator.column) {
      return generated.map((column, outputIndex) => {
        const expr: Extract<Expr, { type: 'ref' }> = {
          type: 'ref',
          name: column.name,
          table: { name: alias },
        };
        return {
          expr,
          alias: requireValue(
            outputNames[outputIndex],
            'Missing EXPLODE output alias',
          ),
        };
      });
    }
    if (selected.expr.type === 'ref' && selected.expr.name === '*') {
      return expandColumns([selected], originalColumns);
    }
    return [selected];
  });
  return {
    statement: { ...statement, columns },
    source: loweredSource,
  };
}

export function restrictedTableView(
  provider: RuntimeTableProvider,
): RuntimeTableProvider {
  const bound = new WeakMap<ProviderMethod, ProviderMethod>();
  return new Proxy(provider, {
    get(_target, property) {
      if (property === 'columns') {
        return provider.columns.filter(({ hidden }) => !hidden);
      }
      const value: unknown = Reflect.get(provider, property, provider);
      if (!isProviderMethod(value)) {
        return value;
      }
      const known = bound.get(value);
      if (known) {
        return known;
      }
      const method: ProviderMethod = (...argumentsList) => {
        const result: unknown = Reflect.apply(value, provider, argumentsList);
        return result;
      };
      bound.set(value, method);
      return method;
    },
  });
}

