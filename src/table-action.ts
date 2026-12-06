import type {
  ColumnDefinition,
  DataType,
  Expr,
  PartitionTransform,
  TableConstraintDefinition,
} from './parser/ast.ts';
import type { UpgradeableIcebergFormatVersion } from
  './iceberg/format-version.ts';

export type AlterTableAction =
  | { type: 'add-column'; column: ColumnDefinition }
  | { type: 'update-column-type'; column: string; dataType: DataType }
  | { type: 'set-column-nullability'; column: string; required: boolean }
  | { type: 'update-column-default'; column: string; value: Expr | null }
  | { type: 'rename-column'; column: string; name: string }
  | { type: 'drop-column'; column: string }
  | { type: 'set-identifier-fields'; columns: string[] }
  | { type: 'set-properties'; properties: Record<string, string> }
  | { type: 'add-constraint'; constraint: TableConstraintDefinition }
  | { type: 'drop-constraint'; name: string }
  | { type: 'validate-constraint'; name: string }
  | { type: 'add-partition'; field: PartitionTransform }
  | { type: 'drop-partition'; name: string | PartitionTransform }
  | {
    type: 'replace-partition';
    name: string | PartitionTransform;
    field: PartitionTransform;
  }
  | {
    type: 'create-ref';
    ref: 'branch' | 'tag';
    name: string;
    ifNotExists: boolean;
    version?: Expr | undefined;
  }
  | {
    type: 'drop-ref';
    ref: 'branch' | 'tag';
    name: string;
    ifExists: boolean;
  };

export type ProcedureAction =
  | { type: 'upgrade'; formatVersion: UpgradeableIcebergFormatVersion }
  | { type: 'fast-forward'; branch: string; to: string }
  | { type: 'rollback'; id: bigint }
  | { type: 'rollback-to-time'; at: bigint }
  | { type: 'compact'; rewriteAll?: boolean | undefined }
  | { type: 'rewrite-manifests' }
  | {
    type: 'expire';
    options: {
      olderThan?: bigint | undefined;
      retainLast?: number | undefined;
      cleanupLevel?: 'none' | 'metadata-only' | 'all' | undefined;
      cleanExpiredMetadata?: boolean | undefined;
    };
  }
  | {
    type: 'remove-orphan-files';
    options: {
      olderThan?: Date | undefined;
      location?: string | undefined;
      dryRun?: boolean | undefined;
    };
  };

export type TableAction = AlterTableAction | ProcedureAction;
