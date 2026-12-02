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
  sortInterruptibly,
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
  readonly slot: number;
  readonly peerSensitive: boolean;
  readonly rowNumber: boolean;
}

const peerSensitiveFunctions = new Set([
  'rank',
  'dense_rank',
  'percent_rank',
  'cume_dist',
]);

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
        const sorted = await group.sorted(signal);
        for (const [index, { row, position }] of sorted.entries()) {
          memory?.adjust(
            memoryEstimateBytes.windowOutputRow +
              row.length * memoryEstimateBytes.valueSlot,
          );
          output.push({ row: [...row, index + 1], position });
        }
      }
      await sortInterruptibly(
        output, (a, b) => a.position - b.position, signal,
      );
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
  readonly position: number;
}

function collectPartitions(
  rows: readonly WindowRow[],
  { partition, order }: WindowSpec,
  signal?: AbortSignal,
  memory?: MemoryReservation,
): Map<HashKey, PartitionRow[]> {
  const groups = new Map<HashKey, PartitionRow[]>();
  for (const [position, output] of rows.entries()) {
    signal?.throwIfAborted();
    const { row } = output;
    const key = partitionKey(partition, row);
    const participant = {
      output,
      position,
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

async function evaluatePartition(
  group: PartitionRow[],
  rows: readonly SqlRow[],
  {
    order,
    frame,
    operation,
    peerSensitive,
    rowNumber,
    slot,
  }: WindowSpec,
  signal?: AbortSignal,
  outputMemory?: MemoryReservation,
  partitionMemory?: MemoryReservation,
  sorted = false,
): Promise<void> {
  if (order.length && !sorted) {
    await sortInterruptibly(
      group,
      (a, b) => compareOrder(a.order, b.order, order) ||
        a.position - b.position,
      signal,
    );
  }
  if (rowNumber) {
    for (const [index, { output }] of group.entries()) {
      signal?.throwIfAborted();
      outputMemory?.adjust(memoryEstimateBytes.windowOutputValue);
      output.values[slot] = index + 1;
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
    rows,
    edge,
    signal,
    partitionMemory,
  );
  let denseRank = 1;
  let start = 0;
  for (let first = group[start]; first; first = group[start]) {
    const end = peerSensitive
      ? peerEnd(start, group, first, order)
      : start + 1;
    for (let index = start; index < end; index++) {
      signal?.throwIfAborted();
      const row = requireValue(group[index], 'Missing window partition row');
      const result = evaluate(index, [start, end], denseRank);
      outputMemory?.value(result, memoryEstimateBytes.valueSlot);
      row.output.values[slot] = result;
    }
    denseRank++;
    start = end;
  }
}

async function evaluateWindows(
  rows: readonly WindowRow[],
  specs: readonly WindowSpec[],
  signal: AbortSignal | undefined,
  outputMemory: MemoryReservation | undefined,
): Promise<void> {
  const first = specs[0];
  if (!first) {
    return;
  }
  const budget = workingMemory(signal);
  const index = budget?.reserve('Window');
  try {
    const partitions = collectPartitions(rows, first, signal, index);
    for (const group of partitions.values()) {
      if (first.order.length) {
        await sortInterruptibly(
          group,
          (a, b) => compareOrder(a.order, b.order, first.order) ||
            a.position - b.position,
          signal,
        );
      }
      const partitionRows = group.map(({ output }) => output.row);
      for (const spec of specs) {
        const partition = budget?.reserve('Window');
        try {
          await evaluatePartition(
            group, partitionRows, spec, signal, outputMemory, partition, true,
          );
        } finally {
          partition?.release();
        }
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
  const grouped = new Map<string, WindowSpec[]>();
  const specs = calls.map((call, index): WindowSpec => {
    computed.set(call, (row) =>
      requireValue(
        row[row.length - calls.length + index],
        'Missing window result',
      ),
    );
    const specification = resolve(call.over);
    const partitionExpressions = specification.partitionBy ?? [];
    const orderExpressions = specification.orderBy ?? [];
    const partition = partitionExpressions.map((expr) =>
      compileExpression(expr, context),
    );
    const order = orderKeys(orderExpressions, context);
    const frame = compileFrame(specification, order, context);
    const evaluate = operation(
      call, context, order.length > 0, specification.frame,
    );
    const firstValueFullPartition =
      call.function.name === 'first_value' &&
      frame.start.type === 'unbounded-preceding' &&
      frame.end.type === 'unbounded-following';
    const prepared: WindowSpec = {
      partition,
      order,
      frame,
      operation: evaluate,
      slot: index,
      peerSensitive:
        !firstValueFullPartition &&
        (frame.unit === 'range' ||
          peerSensitiveFunctions.has(call.function.name)),
      rowNumber: call.function.name === 'row_number',
    };
    const key =
      JSON.stringify([partitionExpressions, orderExpressions]) ?? '[]';
    const group = grouped.get(key);
    if (group) {
      group.push(prepared);
    } else {
      grouped.set(key, [prepared]);
    }
    return prepared;
  });
  const windowGroups = [...grouped.values()];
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
        for (const group of windowGroups) {
          await evaluateWindows(rows, group, signal, memory);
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
