import type { MutationRequest } from '../../session/mutation.ts';
import { requireValue } from '../../shared/require-value.ts';
import type {
  IcebergField,
  IcebergScanOptions,
} from '../../table-source/source.ts';
import { requireIcebergPredicate } from '../../table-source/scan-predicate.ts';
import type { SqlRow } from '../../values/values.ts';
import type { IcebergMutationTable, NativeRow } from './row-mutations.ts';

export async function countMutationRows(
  table: IcebergMutationTable,
  request: MutationRequest & { type: 'delete' | 'update' },
  sql: (row: NativeRow) => SqlRow,
  fields: readonly IcebergField[],
  readOptions: Pick<IcebergScanOptions, 'signal' | 'ref'>,
): Promise<bigint | undefined> {
  const boundDeleteWhere = request.type === 'delete'
    ? request.whereAfterBind?.()
    : undefined;
  const where = boundDeleteWhere ?? request.where;
  if (
    request.type === 'delete' && request.prepare &&
    where.op === 'runtime' && boundDeleteWhere === undefined
  ) {
    return;
  }
  if (where.op !== 'runtime' && table.countRows) {
    return table.countRows({
      ...readOptions,
      where: requireIcebergPredicate(where),
    });
  }
  const predicate = where.op === 'runtime'
    ? undefined
    : requireIcebergPredicate(where);
  const columns = fields.map(({ name }) => name);
  let count = 0n;
  for await (const batch of table.scanColumns({
    ...readOptions,
    columns,
    ...(predicate && { where: predicate }),
  })) {
    readOptions.signal?.throwIfAborted();
    if (where.op !== 'runtime') {
      count += BigInt(batch.rowCount);
      continue;
    }
    for (let index = 0; index < batch.rowCount; index += 1) {
      const row = Object.fromEntries(fields.map(({ name }) => [
        name,
        requireValue(
          batch.columns[name],
          `Iceberg scan omitted column ${name}`,
          'INVALID_RESPONSE',
        )[index],
      ]));
      if (where.evaluate(sql(row))) {
        count += 1n;
      }
    }
  }
  return count;
}
