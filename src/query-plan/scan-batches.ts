import { normalizeSqlStorageError, SqlError } from '../shared/errors.ts';
import { recordScannedRows } from '../runtime/query-limits.ts';
import type { SqlColumnBatch } from '../table-source/source.ts';

export async function* validateScanBatches(
  source: AsyncIterable<SqlColumnBatch, unknown, unknown>,
  options: {
    tableName: string;
    columnCount: number;
    signal?: AbortSignal;
    scanRowsLimited: boolean;
  },
): AsyncGenerator<SqlColumnBatch, void, unknown> {
  const { tableName, columnCount, signal, scanRowsLimited } = options;
  try {
    for await (const { rowCount, vectors } of source) {
      signal?.throwIfAborted();
      if (vectors.length !== columnCount) {
        throw new SqlError(
          'INVALID_RESPONSE',
          `${tableName} returned a batch of the wrong width`,
        );
      }
      if (!Number.isSafeInteger(rowCount) || rowCount < 0) {
        throw new SqlError(
          'INVALID_RESPONSE',
          `${tableName} returned an invalid batch row count`,
        );
      }
      if (scanRowsLimited) {
        recordScannedRows(signal, rowCount);
      }
      yield { rowCount, vectors };
    }
  } catch (error) {
    if (signal?.aborted) {
      signal.throwIfAborted();
    }
    throw normalizeSqlStorageError(error);
  }
}
