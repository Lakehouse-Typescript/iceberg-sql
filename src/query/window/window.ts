import { invalidArgument } from '../../shared/errors.ts';
import {
  compileExpression, expressionChildren,
} from '../../expression/expression.ts';
import type {
  Evaluate,
  ExpressionContext,
} from '../../expression/expression.ts';
import {
  compareOrder,
  orderKeys,
  rankingHeap,
} from '../../runtime/ordering.ts';
import type { OrderKey } from '../../runtime/ordering.ts';
import { forEachRow } from '../../query-plan/plan.ts';
import type { RowBatch } from '../../query-plan/plan.ts';
import type {
  Expr,
  SelectFromStatement,
  WindowSpecification,
} from '../../parser/ast.ts';
import { hashKey, rowKey } from '../../values/values.ts';
import type { HashKey, SqlRow, SqlValue } from '../../values/values.ts';
import { compileFrame, frameEdge } from './window-frame.ts';
import type { Frame, Position } from './window-frame.ts';
import { operation } from './window-operation.ts';
import type {
  FrameBounds,
  WindowCall,
  WindowOperation,
} from './window-operation.ts';
import { requireValue } from '../../shared/require-value.ts';
import { rowBytes, workingMemory } from '../../runtime/working-memory.ts';
import { memoryEstimateBytes } from '../../runtime/memory-estimates.ts';
import type { MemoryReservation } from '../../runtime/working-memory.ts';

function partitionKey(
  partition: readonly ReturnType<typeof compileExpression>[],
  row: SqlRow,
): HashKey {
  const [first] = partition;
  if (first && partition.length === 1) {
    return hashKey(first(row));
  }
  if (partition.length) {
    return rowKey(partition.map((evaluate) => evaluate(row)));
  }
  return '';
}

function isWindowCall(expression: Expr): expression is WindowCall {
  return expression.type === 'call' && expression.over !== undefined;
}

export function windowCalls(expressions: readonly Expr[]): WindowCall[] {
  const calls = new Set<WindowCall>();
  function visit(expression: Expr, inside = false): void {
    if (isWindowCall(expression)) {
      if (inside) {
        throw invalidArgument('Window functions cannot be nested');
      }
      calls.add(expression);
      expressionChildren(expression).forEach((child) => visit(child, true));
    } else {
      expressionChildren(expression).forEach((child) => visit(child, inside));
    }
  }
  expressions.forEach((expression) => visit(expression));
  return [...calls];
}

function windowsByName(windows: SelectFromStatement['windows']) {
  const byName = new Map<string, WindowSpecification>();
  function resolve(
    specification: WindowSpecification,
    visiting = new Set<string>(),
  ): WindowSpecification {
    const { base, partitionBy, orderBy, frame } = specification;
    if (base === undefined) {
      return specification;
    }
    if (visiting.has(base)) {
      throw invalidArgument(`Circular window reference: ${base}`);
    }
    const previous = byName.get(base);
    if (!previous) {
      throw invalidArgument(`Unknown window: ${base}`);
    }
    const inherited = resolve(previous, new Set(visiting).add(base));
    if (
      (partitionBy && inherited.partitionBy) ||
      (orderBy && inherited.orderBy) ||
      (frame && inherited.frame)
    ) {
      throw invalidArgument(`Window clause already defined: ${base}`);
    }
    const partition = partitionBy ?? inherited.partitionBy;
    const order = orderBy ?? inherited.orderBy;
    const bounds = frame ?? inherited.frame;
    return {
      ...(partition && { partitionBy: partition }),
      ...(order && { orderBy: order }),
      ...(bounds && { frame: bounds }),
    };
  }
  for (const { name, specification } of windows ?? []) {
    if (byName.has(name)) {
      throw invalidArgument(`Duplicate window: ${name}`);
    }
    byName.set(name, specification);
  }
  for (const specification of byName.values()) {
    resolve(specification);
  }
  return resolve;
}

interface WindowSpec {
  readonly partition: readonly Evaluate[];
  readonly order: readonly OrderKey[];
  readonly frame: Frame;
  readonly operation: WindowOperation;
  readonly rowNumber: boolean;
}

function boundedRanking({ partition, order }: WindowSpec) {
  return async function* (
    maximum: number,
    input: AsyncIterable<SqlRow, unknown, unknown>,
    signal?: AbortSignal,
    batches?: AsyncIterable<RowBatch, unknown, unknown>,
  ): AsyncGenerator<SqlRow, void, unknown> {
    const memory = workingMemory(signal)?.reserve('Window');
    const groups = new Map<HashKey, ReturnType<typeof rankingHeap>>();
    let position = 0;
    const add = (row: SqlRow) => {
      signal?.throwIfAborted();
      const key = partitionKey(partition, row);
      let group = groups.get(key);
      if (!group) {
        memory?.value(key, memoryEstimateBytes.windowKeyEntry);
        groups.set(key, (group = rankingHeap(order, maximum, memory)));
      }
      group.add(
        row,
        order.map(({ evaluate }) => evaluate(row)),
        position++,
      );
    };
    try {
      await forEachRow(() => input, batches, add, signal);
      const output: { row: SqlRow; position: number }[] = [];
      for (const group of groups.values()) {
        for (const [index, { row, position }] of group.sorted().entries()) {
          memory?.adjust(
            memoryEstimateBytes.windowOutputRow +
              row.length * memoryEstimateBytes.valueSlot,
          );
          output.push({ row: [...row, index + 1], position });
        }
      }
      output.sort((a, b) => a.position - b.position);
      for (const { row } of output) {
        signal?.throwIfAborted();
        yield row;
      }
    } finally {
      memory?.release();
    }
  };
}

interface WindowRow {
  readonly row: SqlRow;
  readonly values: SqlValue[];
}

interface PartitionRow extends Position {
  readonly output: WindowRow;
}

function collectPartitions(
  rows: readonly WindowRow[],
  { partition, order }: WindowSpec,
  signal?: AbortSignal,
  memory?: MemoryReservation,
): Map<HashKey, PartitionRow[]> {
  const groups = new Map<HashKey, PartitionRow[]>();
  for (const output of rows) {
    signal?.throwIfAborted();
    const { row } = output;
    const key = partitionKey(partition, row);
    const participant = {
      output,
      order: order.map((item) => item.evaluate(row)),
    };
    const group = groups.get(key);
    memory?.row(participant.order, memoryEstimateBytes.windowOrderRow);
    if (group) {
      group.push(participant);
    } else {
      memory?.value(key, memoryEstimateBytes.windowValueKey);
      groups.set(key, [participant]);
    }
  }
  return groups;
}

function peerEnd(
  start: number,
  group: readonly PartitionRow[],
  first: PartitionRow,
  order: readonly OrderKey[],
): number {
  let end = start + 1;
  for (let next = group[end]; next; next = group[++end]) {
    if (compareOrder(first.order, next.order, order) !== 0) {
      break;
    }
  }
  return end;
}

function evaluatePartition(
  group: PartitionRow[],
  { order, frame, operation, rowNumber }: WindowSpec,
  signal?: AbortSignal,
  outputMemory?: MemoryReservation,
  partitionMemory?: MemoryReservation,
): void {
  if (order.length) {
    group.sort((a, b) => compareOrder(a.order, b.order, order));
  }
  if (rowNumber) {
    for (const [index, { output }] of group.entries()) {
      signal?.throwIfAborted();
      outputMemory?.adjust(memoryEstimateBytes.windowOutputValue);
      output.values.push(index + 1);
    }
    return;
  }
  const edge: FrameBounds = (position, peers) => [
    frameEdge(frame.unit, frame.start, true, position, peers, group, order),
    frameEdge(frame.unit, frame.end, false, position, peers, group, order),
  ];
  partitionMemory?.adjust(
    group.length * memoryEstimateBytes.valueSlot +
      memoryEstimateBytes.container,
  );
  const evaluate = operation(
    group.map(({ output }) => output.row),
    edge,
    signal,
    partitionMemory,
  );
  let denseRank = 1;
  let start = 0;
  for (let first = group[start]; first; first = group[start]) {
    const end = peerEnd(start, group, first, order);
    for (let index = start; index < end; index++) {
      signal?.throwIfAborted();
      const row = requireValue(group[index], 'Missing window partition row');
      const result = evaluate(index, [start, end], denseRank);
      outputMemory?.value(result, memoryEstimateBytes.valueSlot);
      row.output.values.push(result);
    }
    denseRank++;
    start = end;
  }
}

function evaluateWindow(
  rows: readonly WindowRow[],
  spec: WindowSpec,
  signal: AbortSignal | undefined,
  outputMemory: MemoryReservation | undefined,
): void {
  const budget = workingMemory(signal);
  const index = budget?.reserve('Window');
  try {
    for (const group of collectPartitions(rows, spec, signal, index).values()) {
      const partition = budget?.reserve('Window');
      try {
        evaluatePartition(group, spec, signal, outputMemory, partition);
      } finally {
        partition?.release();
      }
    }
  } finally {
    index?.release();
  }
}

export function prepareWindows(
  calls: readonly WindowCall[],
  resolve: ReturnType<typeof windowsByName>,
  context: ExpressionContext,
) {
  const computed = new Map(context.computed);
  const specs = calls.map((call, index): WindowSpec => {
    computed.set(call, (row) =>
      requireValue(
        row[row.length - calls.length + index],
        'Missing window result',
      ),
    );
    const spec = resolve(call.over);
    const partition = (spec.partitionBy ?? []).map((expr) =>
      compileExpression(expr, context),
    );
    const order = orderKeys(spec.orderBy ?? [], context);
    const evaluate = operation(call, context, order.length > 0, spec.frame);
    return {
      partition,
      order,
      frame: compileFrame(spec, order, context),
      operation: evaluate,
      rowNumber: call.function.name === 'row_number',
    };
  });
  const [first] = specs;
  const bounded =
    specs.length === 1 && first?.rowNumber
      ? boundedRanking(first)
      : undefined;
  return {
    context: { ...context, computed },
    bounded,
    async *execute(
      input: AsyncIterable<SqlRow, unknown, unknown>,
      signal?: AbortSignal,
      batches?: AsyncIterable<RowBatch, unknown, unknown>,
    ): AsyncGenerator<SqlRow, void, unknown> {
      const memory = workingMemory(signal)?.reserve('Window');
      const rows: WindowRow[] = [];
      const add = (row: SqlRow) => {
        signal?.throwIfAborted();
        memory?.row(row, memoryEstimateBytes.windowRowOverhead);
        rows.push({ row, values: [] });
      };
      try {
        await forEachRow(() => input, batches, add, signal);
        for (const spec of specs) {
          evaluateWindow(rows, spec, signal, memory);
        }
        const output: (WindowRow | undefined)[] = rows;
        for (let index = 0; index < output.length; index++) {
          signal?.throwIfAborted();
          const { row, values } = requireValue(
            output[index], 'Missing window output row',
          );
          output[index] = undefined;
          const result = [...row, ...values];
          memory?.adjust(
            -(rowBytes(result) + memoryEstimateBytes.windowRowOverhead),
          );
          yield result;
        }
      } finally {
        memory?.release();
      }
    },
  };
}

export { windowsByName };
