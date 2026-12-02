import type { IcebergSnapshotSelection } from '../../table-source/source.ts';

export function hasSelection(selection: IcebergSnapshotSelection): boolean {
  return selection.snapshotId !== undefined ||
    selection.ref !== undefined ||
    selection.asOf !== undefined;
}

export function publishedSelection<T extends IcebergSnapshotSelection>(
  selection: T,
  snapshotId: number | bigint | undefined,
): T {
  if (snapshotId === undefined || hasSelection(selection)) {
    return selection;
  }
  return Object.assign({}, selection, {
    snapshotId,
    useSnapshotSchema: false,
  });
}
