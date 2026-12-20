import { invalidArgument, SqlError } from '../shared/errors.ts';
import {
  compileExpression,
  expressionFieldType,
  expressionType,
} from '../expression/expression.ts';
import type { ScopeColumn } from '../expression/expression.ts';
import type { SubqueryExpression } from '../expression/expression-context.ts';
import type { Relation } from '../query-plan/plan.ts';
import {
  icebergColumn, icebergNestedType,
} from '../iceberg/scan/read-values.ts';
import type { Expr, From } from '../parser/ast.ts';
import type { IcebergNestedType } from '../table-source/source.ts';
import type { SqlType,SqlRow } from '../values/values.ts';
import { isList, isMap, truth } from '../values/values.ts';
import { profiled } from '../runtime/profile.ts';
import {
  cooperativeYield, cooperativeYieldDue,
} from '../runtime/cooperative.ts';
import { recordJoinComparison } from '../runtime/query-limits.ts';
import { isLeftOnlyJoin } from '../query/join/join-type.ts';

type Unnest = Extract<From, { type: 'unnest' }>;

function elementColumns(
  type: SqlType,
  nested?: IcebergNestedType,
): ScopeColumn[] {
  if (type === 'map') {
    if (nested?.type === 'map') {
      return [
        icebergColumn({ name: 'key', type: nested.key }),
        icebergColumn({ name: 'value', type: nested.value }),
      ];
    }
    return [
      { name: 'key', type: 'unknown' },
      { name: 'value', type: 'unknown' },
    ];
  }
  return [
    nested?.type === 'list'
      ? icebergColumn({ name: 'element', type: nested.element })
      : { name: 'element', type: 'unknown' },
  ];
}

export function unnestColumns(
  from: Unnest,
  input: readonly ScopeColumn[],
  parameters: SqlRow,
  maxStringLength?: number,
): ScopeColumn[] {
  const context = { columns: input, parameters, maxStringLength };
  const type = expressionType(from.value, context);
  if (type !== 'list' && type !== 'map' && type !== 'unknown') {
    throw invalidArgument('UNNEST requires a list or map');
  }
  const nested = icebergNestedType(expressionFieldType(from.value, context));
  const columns = elementColumns(type, nested);
  if (from.ordinality) {
    columns.push({ name: 'ordinality', type: 'bigint' });
  }
  if ((from.columnNames?.length ?? 0) > columns.length) {
    throw invalidArgument(`Too many column aliases for ${from.alias}`);
  }
  return columns.map((column, index) => ({
    ...column,
    name: from.columnNames?.[index]?.name ?? column.name,
    qualifier: from.alias,
  }));
}

export function unnestRelation(
  from: Unnest,
  input: Relation,
  parameters: SqlRow,
  maxStringLength?: number,
  subqueries?: ReadonlyMap<Expr, SubqueryExpression>,
): Relation {
  const join = from.join?.type;
  const leftOnly = isLeftOnlyJoin(join);
  if (
    join === 'RIGHT JOIN' ||
    join === 'FULL JOIN' ||
    from.join?.using ||
    from.join?.natural
  ) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      'UNNEST supports CROSS JOIN, INNER JOIN and LEFT JOIN ON',
    );
  }
  const appended = unnestColumns(
    from, input.columns, parameters, maxStringLength,
  );
  const joinColumns = [...input.columns, ...appended];
  const columns = leftOnly ? input.columns : joinColumns;
  const evaluate = compileExpression(from.value, {
    columns: input.columns,
    parameters,
    maxStringLength,
    ...(subqueries && { subqueries }),
  });
  const test =
    from.join?.on && compileExpression(from.join.on, {
      columns: joinColumns, parameters, maxStringLength,
    });
  const nulls = appended.map(() => null);
  const mapWidth = from.ordinality ? 3 : 2;
  return profiled({
    columns,
    plan: { operator: 'Unnest', detail: join, inputs: [input.plan] },
    async *rows(signal) {
      let visited = 0;
      for await (const row of input.rows(signal)) {
        const value = evaluate(row);
        let matched = false;
        if (value !== null) {
          if (!isList(value) && !isMap(value)) {
            throw invalidArgument('UNNEST requires a list or map');
          }
          if (isMap(value) && appended.length !== mapWidth) {
            throw new SqlError(
              'UNSUPPORTED_FEATURE',
              'UNNEST map type must be known while planning the query',
            );
          }
          const output: Iterable<SqlRow, unknown, unknown> = isMap(value)
            ? value.entries
            : (function* () {
                for (const item of value.elements) {
                  yield [item];
                }
              })();
          let ordinal = 0n;
          for (const fields of output) {
            if (cooperativeYieldDue(signal, ++visited)) {
              await cooperativeYield(signal);
            }
            recordJoinComparison(signal);
            const result = [...row, ...fields];
            if (from.ordinality) {
              result.push(++ordinal);
            }
            if (test && truth(test(result)) !== true) {
              continue;
            }
            matched = true;
            if (!leftOnly) {
              yield result;
              continue;
            }
            if (join === 'SEMI JOIN') {
              break;
            }
          }
        }
        if (
          leftOnly &&
          (join === 'ANTI JOIN' ? !matched : matched)
        ) {
          yield row;
        } else if (!matched && join === 'LEFT JOIN') {
          yield [...row, ...nulls];
        }
      }
    },
  });
}
