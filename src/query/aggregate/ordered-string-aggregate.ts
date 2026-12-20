import type { Expr, ExprCall } from '../../parser/ast.ts';
import type {
  ExpressionContext,
} from '../../expression/expression.ts';
import {
  compileExpression,
  expressionKey,
  expressionType,
  isConstant,
} from '../../expression/expression.ts';
import { invalidArgument, SqlError } from '../../shared/errors.ts';
import { requireValue } from '../../shared/require-value.ts';
import { compareOrder, orderKeys } from '../../runtime/ordering.ts';
import {
  checkStringLength, defaultMaxStringLength,
} from '../../runtime/limits.ts';
import { memoryEstimateBytes } from '../../runtime/memory-estimates.ts';
import {
  addMemoryTrackedSetValue, rowBytes, valueBytes,
} from '../../runtime/working-memory.ts';
import {
  binary, keyPart, sqlString, truth,
} from '../../values/values.ts';
import type { SqlRow, SqlType, SqlValue } from '../../values/values.ts';
import type {
  Accumulator, AggregateSpec,
} from './aggregate-specification-types.ts';

interface Entry {
  readonly value: Exclude<SqlValue, null>;
  readonly keys: SqlRow;
}

type State = Accumulator & {
  readonly [stateBrand]: true;
  readonly entries: Entry[];
  readonly seen?: Set<string>;
  readonly children?: readonly [State, State];
};

const stateBrand = Symbol('ordered-string-aggregate-state');

function isState(value: Accumulator): value is State {
  return stateBrand in value && value[stateBrand] === true;
}

function requireState(value: Accumulator): State {
  if (!isState(value)) {
    throw new SqlError(
      'INTERNAL_ERROR',
      'Invalid ordered string aggregate state',
    );
  }
  return value;
}

function entriesInOrder(state: State): Entry[] {
  const entries: Entry[] = [];
  const stack: (State | Entry[])[] = [state];
  for (let node = stack.pop(); node; node = stack.pop()) {
    if (Array.isArray(node)) {
      for (const entry of node) {
        entries.push(entry);
      }
    } else {
      stack.push(node.entries);
      if (node.children) {
        stack.push(node.children[1], node.children[0]);
      }
    }
  }
  return entries;
}

function binaryValue(value: SqlValue): value is Extract<
  SqlValue, { kind: 'binary' }
> {
  return typeof value === 'object' && value !== null && value.kind === 'binary';
}

function joinBinary(
  values: readonly Entry[],
  delimiter: Uint8Array,
  maximum: number,
): SqlValue {
  let length = 0;
  const parts: Uint8Array[] = [];
  for (const { value } of values) {
    if (!binaryValue(value)) {
      throw invalidArgument('LISTAGG expects consistently typed values');
    }
    length += value.bytes.length + (parts.length ? delimiter.length : 0);
    checkStringLength(length, maximum, 'listagg');
    parts.push(value.bytes);
  }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const [index, part] of parts.entries()) {
    if (index) {
      result.set(delimiter, offset);
      offset += delimiter.length;
    }
    result.set(part, offset);
    offset += part.length;
  }
  return binary(result);
}

function joinStrings(
  values: readonly Entry[],
  delimiter: string,
  input: SqlType,
  maximum: number,
): string {
  const parts: string[] = [];
  let length = 0;
  for (const { value } of values) {
    if (binaryValue(value)) {
      throw invalidArgument('LISTAGG expects consistently typed values');
    }
    const part = sqlString(value, input);
    length += part.length + (parts.length ? delimiter.length : 0);
    checkStringLength(length, maximum, 'listagg');
    parts.push(part);
  }
  return parts.join(delimiter);
}

function bindDelimiter(
  separator: Expr | undefined,
  input: SqlType,
  context: ExpressionContext,
  label: string,
): SqlValue {
  if (separator && !isConstant(separator, context)) {
    throw invalidArgument(`${label} delimiter must be constant`);
  }
  const delimiter = separator
    ? compileExpression(separator, context)([])
    : null;
  if (
    delimiter !== null &&
    typeof delimiter !== 'string' &&
    !binaryValue(delimiter)
  ) {
    throw invalidArgument(`${label} delimiter must be a string or binary`);
  }
  if (
    delimiter !== null && input !== 'unknown' &&
    (binaryValue(delimiter) !== (input === 'binary'))
  ) {
    throw invalidArgument(
      `${label} input and delimiter must have the same type`,
    );
  }
  return delimiter;
}

export function orderedStringSpecification(
  call: ExprCall,
  context: ExpressionContext,
): AggregateSpec {
  const label = call.function.name.toUpperCase();
  const [argument, separator] = call.args;
  if (
    !argument || call.args.length > 2 ||
    (argument.type === 'ref' && argument.name === '*')
  ) {
    throw invalidArgument(`Invalid arguments for ${label}`);
  }
  if (call.ignoreNulls !== undefined) {
    throw invalidArgument(`${label} does not take a null treatment clause`);
  }
  const input = expressionType(argument, context);
  if (['list', 'map', 'struct', 'variant', 'file', 'geometry', 'geography']
    .includes(input)) {
    throw invalidArgument(`${label} expects a string or binary argument`);
  }
  const delimiter = bindDelimiter(separator, input, context, label);
  if (
    call.filter &&
    !['boolean', 'unknown'].includes(expressionType(call.filter, context))
  ) {
    throw invalidArgument(`${label} FILTER expects a boolean predicate`);
  }
  const filter = call.filter && compileExpression(call.filter, context);
  const read = compileExpression(argument, context);
  const ordering = call.withinGroup ?? [];
  if (
    call.distinct && ordering.length &&
    (ordering.length !== 1 ||
      expressionKey(requireValue(ordering[0], 'Missing order key').by,
        context.columns) !== expressionKey(argument, context.columns))
  ) {
    throw invalidArgument(
      `${label} DISTINCT requires ORDER BY the aggregated expression`,
    );
  }
  const keys = orderKeys(ordering, context);
  const maximum = context.maxStringLength ?? defaultMaxStringLength;
  const add: AggregateSpec['add'] = (state, row, memory) => {
    if (filter && truth(filter(row)) !== true) {
      return;
    }
    const value = read(row);
    if (value === null) {
      return;
    }
    const current = requireState(state);
    if (current.seen &&
      !addMemoryTrackedSetValue(current.seen, keyPart(value), memory)) {
      return;
    }
    const order = keys.map(({ evaluate }) => evaluate(row));
    memory?.adjust(
      memoryEstimateBytes.aggregateValue + valueBytes(value) + rowBytes(order),
    );
    current.entries.push({ value, keys: order });
  };
  return {
    vector: undefined,
    create: (): State => ({
      [stateBrand]: true,
      entries: [],
      ...(call.distinct && { seen: new Set<string>() }),
    }),
    add,
    addWeighted(state, row, weight, memory) {
      if (weight !== 1n) {
        throw new SqlError(
          'INTERNAL_ERROR',
          'Weighted rows require a supported COUNT aggregate',
        );
      }
      add(state, row, memory);
    },
    merge: (left, right): State => ({
      [stateBrand]: true,
      entries: [],
      children: [requireState(left), requireState(right)],
    }),
    finish(state) {
      let entries = entriesInOrder(requireState(state));
      if (keys.length) {
        entries.sort((left, right) =>
          compareOrder(left.keys, right.keys, keys)
        );
      }
      if (call.distinct) {
        const seen = new Set<string>();
        entries = entries.filter(({ value }) => {
          const key = keyPart(value);
          if (seen.has(key)) {
            return false;
          }
          seen.add(key);
          return true;
        });
      }
      if (!entries.length) {
        return null;
      }
      if (input === 'binary' || binaryValue(entries[0]?.value ?? null)) {
        return joinBinary(
          entries,
          binaryValue(delimiter) ? delimiter.bytes : new Uint8Array(),
          maximum,
        );
      }
      return joinStrings(
        entries, typeof delimiter === 'string' ? delimiter : '', input, maximum,
      );
    },
  };
}
