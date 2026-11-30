import { invalidArgument } from '../../shared/errors.ts';
import { compileExpression } from '../../expression/expression.ts';
import { exactLong } from '../table-metadata.ts';
import type {
  IcebergRangeRead, IcebergSnapshotSelection,
} from '../../table-source/source.ts';
import type {
  Expr, SnapshotClause, SnapshotRangeClause,
} from '../../parser/ast.ts';
import { timestamp, timestampMillis } from '../../values/timestamp.ts';
import {
  millisecondsPerDayBigInt, signed64Bits,
} from '../../values/constants.ts';
import { isDate, isTimestamp } from '../../values/values.ts';
import type { SqlRow } from '../../values/values.ts';

export function snapshotSelection(
  clause: SnapshotClause,
  parameters: SqlRow,
): IcebergSnapshotSelection {
  const value = compileExpression(clause.value, { columns: [], parameters })(
    [],
  );
  if (clause.kind === 'version') {
    if (typeof value === 'string' && value.length) {
      if (!/^[+-]?\d+$/.test(value)) {
        return { ref: value };
      }
      const numeric = exactLong(BigInt(value));
      if (numeric !== undefined) {
        return { snapshotId: numeric };
      }
    }
    const snapshotId = exactLong(value);
    if (snapshotId !== undefined) {
      return { snapshotId };
    }
    throw invalidArgument(
      `VERSION AS OF expects a ${signed64Bits}-bit snapshot ID ` +
        'or a branch or tag name',
    );
  }
  if (isTimestamp(value)) {
    return { asOf: timestampMillis(value) };
  }
  if (isDate(value)) {
    return { asOf: BigInt(value.day) * millisecondsPerDayBigInt };
  }
  if (typeof value === 'string') {
    const time = /^\d{4}-\d{2}-\d{2}$/.test(value)
      ? value + 'T00:00:00'
      : value;
    return { asOf: timestampMillis(timestamp(time)) };
  }
  const asOf = exactLong(value);
  if (asOf !== undefined) {
    return { asOf };
  }
  throw invalidArgument(
    'TIMESTAMP AS OF expects a timestamp or epoch milliseconds',
  );
}

export function snapshotRangeSelection(
  { start, end, computeUpdates }: SnapshotRangeClause,
  parameters: SqlRow,
): IcebergRangeRead {
  const endpoint = (value: Expr): bigint | string => {
    const resolved = snapshotSelection(
      { kind: 'version', value },
      parameters,
    );
    if (resolved.ref !== undefined) {
      return resolved.ref;
    }
    if (resolved.snapshotId === undefined) {
      throw invalidArgument('Choose a snapshot ID or reference for the range');
    }
    return BigInt(resolved.snapshotId);
  };
  const updates =
    computeUpdates &&
    compileExpression(computeUpdates, { columns: [], parameters })([]);
  if (computeUpdates && typeof updates !== 'boolean') {
    throw invalidArgument(
      'TABLE_CHANGES expects a boolean for compute updates',
    );
  }
  return {
    fromSnapshotExclusive: endpoint(start),
    toSnapshot: endpoint(end),
    ...(typeof updates === 'boolean' && { computeUpdates: updates }),
  };
}
