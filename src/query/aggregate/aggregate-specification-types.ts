import type { AggregateKernel } from './aggregate-functions.ts';
import type { HashKey, SqlRow } from '../../values/values.ts';
import type { Evaluate, ColumnCursor } from '../../expression/expression.ts';
import type { MemoryReservation } from '../../runtime/working-memory.ts';

export type Accumulator = object & {
  distinctKeys?: Set<HashKey>;
  count?: bigint;
  factorizedDistinctCount?: bigint;
};

export interface VectorAggregate {
  readonly slot: number | 'rows';
  readonly filter?: Evaluate<ColumnCursor>;
  readonly add: AggregateKernel<object>['add'];
}

export interface AggregateSpec
  extends Pick<AggregateKernel<Accumulator>, 'create' | 'merge' | 'finish'> {
  readonly vector: VectorAggregate | undefined;
  add(state: Accumulator, row: SqlRow, memory?: MemoryReservation): void;
  addWeighted(
    state: Accumulator,
    row: SqlRow,
    weight: bigint,
    memory?: MemoryReservation,
  ): void;
  addFactorized?(
    state: Accumulator,
    rowCount: bigint,
    distinctCount: bigint,
  ): void;
}
