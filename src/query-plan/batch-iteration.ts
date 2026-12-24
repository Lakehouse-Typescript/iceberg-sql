import { materializeColumnRow as readRow } from 'spark-typescript/columnar';
import type { ColumnVector } from '../table-source/source.ts';
import type { SqlRow } from '../values/values.ts';
import { SqlError } from '../shared/errors.ts';

export { batchValues, visitBatch } from 'spark-typescript/execution';

export function materializeColumnRow(
  vectors: readonly ColumnVector[],
  index: number,
): SqlRow {
  return readRow(vectors, index, () =>
    new SqlError('INTERNAL_ERROR', 'Missing column vector'),
  );
}
