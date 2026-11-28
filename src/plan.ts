import type { Column, TableProvider } from './source.ts';
import type { ScopeColumn } from './expression.ts';
import type { SqlRow } from './values.ts';

export interface PlanStep {
  readonly operator: string;
  readonly detail?: string;
  readonly inputs?: readonly PlanStep[];
}

export interface Relation {
  readonly columns: readonly ScopeColumn[];
  readonly estimatedRows?: number;
  readonly plan: PlanStep;
  rows(signal?: AbortSignal): AsyncIterable<SqlRow>;
}

export function scanRelation(provider: TableProvider, tableName: string, qualifier: string, columns: readonly Column[]): Relation {
  return {
    columns: columns.map((column) => ({ ...column, qualifier })),
    estimatedRows: provider.estimatedRows,
    plan: { operator: 'Scan', detail: `${tableName} [${columns.map(({ name }) => name).join(', ')}]` },
    async *rows(signal) {
      for await (const batch of provider.scan({ columns, signal })) {
        if (batch.vectors.length !== columns.length) throw new Error(`${tableName} returned a batch of the wrong width`);
        for (let index = 0; index < batch.rowCount; index++) {
          if ((index & 255) === 0) signal?.throwIfAborted();
          yield batch.vectors.map((vector) => vector.get(index));
        }
      }
    },
  };
}

export function singleRow(): Relation {
  return { columns: [], estimatedRows: 1, plan: { operator: 'Values' }, async *rows() { yield []; } };
}
