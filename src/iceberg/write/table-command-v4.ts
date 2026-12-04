import { invalidArgument, SqlError } from '../../shared/errors.ts';
import { requireValue } from '../../shared/require-value.ts';
import {
  hasScanBudget,
  recordScannedRows,
} from '../../runtime/query-limits.ts';
import {
  icebergConstraintInput,
  icebergDefaultValue,
  icebergType,
} from '../catalog/catalog.ts';
import type {
  SqlConstraintEdit, SqlConstraintInput,
  SqlOperationOptions,
} from '../catalog/catalog.ts';
import { sameIdentifier } from '../../parser/identifiers.ts';
import type {
  IcebergField,
  IcebergScanTable,
} from '../../table-source/source.ts';
import type {
  AlterTableStatement,
  Expr,
} from '../../parser/ast.ts';
import {
  columnDefaultsFormatVersion, defaultIcebergFormatVersion,
} from '../format-version.ts';
import type { IcebergConstraintMetadata } from '../table-metadata.ts';
import type {
  SchemaEdit,
  IcebergTableAdmin,
  TableAction,
} from './table-command.ts';

type SchemaAction = Extract<
  AlterTableStatement['action'],
  {
    type:
      | 'add-column'
      | 'rename-column'
      | 'drop-column'
      | 'set-identifier-fields';
  }
>;

type TableSchema = Pick<
  IcebergScanTable,
  'metadata' | 'schema' | 'scanColumns'
>;

export interface V4ActionResult<T> {
  handled: boolean;
  result?: Promise<T> | undefined;
}

function schemaFields(table: TableSchema) {
  return table.schema?.fields ??
    table.metadata?.schemas?.find(
      ({ 'schema-id': id }) => id === table.metadata?.['current-schema-id'],
    )?.fields ??
    table.metadata?.schema?.fields;
}

function resolveSchemaField(
  fields: readonly IcebergField[],
  name: string,
): IcebergField | undefined {
  const matches = fields.filter((field) => sameIdentifier(field.name, name));
  if (matches.length > 1) {
    throw new SqlError('AMBIGUOUS_COLUMN', `Ambiguous column: ${name}`);
  }
  return matches[0];
}

function normalizedSchemaAction(
  table: TableSchema,
  action: SchemaAction,
): SchemaAction {
  const fields = schemaFields(table);
  if (!fields) {
    return action;
  }
  switch (action.type) {
    case 'add-column':
      if (resolveSchemaField(fields, action.column.name)) {
        throw invalidArgument(
          `Duplicate ALTER TABLE column ${action.column.name}`,
        );
      }
      return action;
    case 'rename-column': {
      const current = resolveSchemaField(fields, action.column);
      if (
        current &&
        fields.some((field) =>
          field !== current && sameIdentifier(field.name, action.name)
        )
      ) {
        throw invalidArgument(`Duplicate ALTER TABLE column ${action.name}`);
      }
      return current ? { ...action, column: current.name } : action;
    }
    case 'drop-column': {
      const current = resolveSchemaField(fields, action.column);
      return current ? { ...action, column: current.name } : action;
    }
    case 'set-identifier-fields':
      return {
        ...action,
        columns: action.columns.map((name) =>
          resolveSchemaField(fields, name)?.name ?? name
        ),
      };
  }
}

function defaultValue(
  expression: Expr | null,
  field: IcebergField,
  formatVersion: number,
): { readonly initial?: unknown; readonly write: unknown } | null {
  if (expression === null) {
    return null;
  }
  return icebergDefaultValue(
    field.type,
    expression,
    field.required === true,
    formatVersion,
  );
}

function schemaEdit(action: SchemaAction, formatVersion: number): SchemaEdit {
  return (edit) => {
    switch (action.type) {
      case 'add-column': {
        const { name, dataType, required, comment, defaultExpression } =
          action.column;
        const type = icebergType(dataType, undefined, formatVersion);
        const defaults = defaultExpression === undefined
          ? undefined
          : defaultValue(defaultExpression, {
            name,
            type,
            required,
          }, formatVersion);
        edit.addColumn(name, type, {
          required,
          doc: comment,
          ...(defaults && 'initial' in defaults && {
            defaultValue: defaults.initial,
          }),
        });
        if (defaults && !('initial' in defaults)) {
          if (!edit.updateColumnDefault) {
            throw new SqlError(
              'UNSUPPORTED_FEATURE',
              'This Iceberg table does not support column defaults',
            );
          }
          edit.updateColumnDefault(name, defaults.write);
        }
        return;
      }
      case 'rename-column':
        edit.renameColumn(action.column, action.name);
        return;
      case 'drop-column':
        edit.deleteColumn(action.column);
        return;
      case 'set-identifier-fields':
        if (!edit.setIdentifierFields) {
          throw new SqlError(
            'UNSUPPORTED_FEATURE',
            'This Iceberg table does not support identifier fields',
          );
        }
        edit.setIdentifierFields(action.columns);
    }
  };
}

function constraintInput(
  constraint: IcebergConstraintMetadata,
): SqlConstraintInput {
  if (constraint.type === 'check') {
    return {
      name: constraint.name,
      enforced: constraint.enforced,
      type: 'check',
      expression: structuredClone(constraint.expression),
    };
  }
  return {
    name: constraint.name,
    enforced: constraint.enforced,
    type: constraint.type,
    'field-ids': [...constraint['field-ids']],
  };
}

function readOnlyConstraintTimestamp(
  error: unknown,
  constraints: readonly IcebergConstraintMetadata[],
): boolean {
  if (!(error instanceof TypeError)) {
    return false;
  }
  const readOnlyTimestamp = constraints.some((constraint) => {
    const timestamp = Object.getOwnPropertyDescriptor(
      constraint,
      'timestamp-ms',
    );
    return timestamp?.writable === false ||
      (timestamp !== undefined &&
        !('writable' in timestamp) && timestamp.set === undefined);
  });
  return readOnlyTimestamp || error.message.includes('timestamp-ms');
}

function refreshConstraintEdits(
  constraints: readonly IcebergConstraintMetadata[],
): SqlConstraintEdit[] {
  const edits: SqlConstraintEdit[] = [];
  for (const constraint of constraints) {
    const original = constraintInput(constraint);
    const temporary = { ...original, enforced: !original.enforced };
    edits.push(
      {
        action: 'update',
        name: original.name,
        constraint: temporary,
      },
      {
        action: 'update',
        name: original.name,
        constraint: original,
      },
    );
  }
  return edits;
}

function updateConstraintEdits<T>(
  table: IcebergTableAdmin<T> & TableSchema,
  edits: readonly SqlConstraintEdit[],
  signal?: AbortSignal,
): Promise<T> | undefined {
  const update = table.updateConstraints;
  if (!update) {
    return;
  }
  return (async () => {
    try {
      return await update.call(table, edits, { signal });
    } catch (error) {
      const constraints = table.metadata?.constraints;
      if (
        !constraints?.length ||
        !readOnlyConstraintTimestamp(error, constraints)
      ) {
        throw error;
      }
      const refreshed = refreshConstraintEdits(constraints);
      return update.call(table, [...refreshed, ...edits], { signal });
    }
  })();
}

function runConstraintAction<T>(
  table: IcebergTableAdmin<T> & TableSchema,
  action: Extract<
    TableAction,
    { type: 'add-constraint' | 'drop-constraint' | 'validate-constraint' }
  >,
  signal?: AbortSignal,
): Promise<T> | undefined {
  if (action.type === 'add-constraint') {
    const fields = schemaFields(table);
    if (!fields) {
      throw new SqlError(
        'INVALID_OPERATION',
        'Table schema is required to add a constraint',
      );
    }
    const edits: SqlConstraintEdit[] = [{
      action: 'add',
      constraint: icebergConstraintInput(action.constraint, fields),
    }];
    return updateConstraintEdits(table, edits, signal);
  }
  if (action.type === 'drop-constraint') {
    return updateConstraintEdits(table, [{
      action: 'remove', name: action.name,
    }], signal);
  }
  return table.validateConstraints?.({ names: [action.name], signal });
}

function runColumnTypeOrNullability<T>(
  table: IcebergTableAdmin<T> & TableSchema,
  action: TableAction,
  options: SqlOperationOptions,
): Promise<T> | undefined {
  if (
    action.type === 'update-column-type' ||
    action.type === 'set-column-nullability'
  ) {
    const fields = schemaFields(table);
    if (!fields) {
      throw new SqlError(
        'INVALID_OPERATION',
        'Table schema is required to alter a column',
      );
    }
    const field = resolveSchemaField(fields, action.column);
    if (!field) {
      throw new SqlError(
        'COLUMN_NOT_FOUND', `Unknown column: ${action.column}`,
      );
    }
    const updateSchema = requireValue(
      table.updateSchema,
      'This Iceberg table does not support schema updates',
      'UNSUPPORTED_FEATURE',
    ).bind(table);
    if (action.type === 'update-column-type') {
      const type = icebergType(action.dataType);
      if (typeof type !== 'string') {
        throw new SqlError(
          'UNSUPPORTED_FEATURE',
          'ALTER COLUMN TYPE requires a primitive Iceberg type',
        );
      }
      return updateSchema((edit) => {
        if (!edit.updateColumn) {
          throw new SqlError(
            'UNSUPPORTED_FEATURE',
            'This Iceberg table does not support column type promotion',
          );
        }
        edit.updateColumn(field.name, type);
      }, options);
    }
    if (!action.required) {
      return updateSchema((edit) => {
        if (!edit.makeColumnOptional) {
          throw new SqlError(
            'UNSUPPORTED_FEATURE',
            'This Iceberg table does not support optional columns',
          );
        }
        edit.makeColumnOptional(field.name);
      }, options);
    }
    if (field.required !== true) {
      return (async () => {
        for await (const batch of table.scanColumns({
          columns: [field.name], signal: options.signal,
        })) {
          options.signal?.throwIfAborted();
          if (options.signal && hasScanBudget(options.signal)) {
            recordScannedRows(options.signal, batch.rowCount);
          }
          const values = batch.columns[field.name];
          if (!values || values.length < batch.rowCount) {
            throw new SqlError(
              'INVALID_RESPONSE',
              `Missing values while validating column ${field.name}`,
            );
          }
          for (let index = 0; index < batch.rowCount; index++) {
            if (values[index] === null || values[index] === undefined) {
              throw invalidArgument(
                `Column ${field.name} contains NULL values`,
              );
            }
          }
        }
        options.signal?.throwIfAborted();
        return await updateSchema((edit) => {
          if (!edit.allowIncompatibleChanges || !edit.requireColumn) {
            throw new SqlError(
              'UNSUPPORTED_FEATURE',
              'This Iceberg table does not support required columns',
            );
          }
          edit.allowIncompatibleChanges();
          edit.requireColumn(field.name);
        }, options);
      })();
    }
    return updateSchema((edit) => {
      if (!edit.allowIncompatibleChanges || !edit.requireColumn) {
        throw new SqlError(
          'UNSUPPORTED_FEATURE',
          'This Iceberg table does not support required columns',
        );
      }
      edit.allowIncompatibleChanges();
      edit.requireColumn(field.name);
    }, options);
  }
}

function runSchemaAction<T>(
  table: IcebergTableAdmin<T> & TableSchema,
  action: TableAction,
  options: SqlOperationOptions,
): Promise<T> | undefined {
  if (
    action.type === 'update-column-type' ||
    action.type === 'set-column-nullability'
  ) {
    return runColumnTypeOrNullability(table, action, options);
  }
  return runRemainingSchemaAction(table, action, options);
}

function runRemainingSchemaAction<T>(
  table: IcebergTableAdmin<T> & TableSchema,
  action: TableAction,
  options: SqlOperationOptions,
): Promise<T> | undefined {
  if (action.type === 'update-column-default') {
    const fields = schemaFields(table);
    if (!fields) {
      throw new SqlError(
        'INVALID_OPERATION',
        'Table schema is required to update a column default',
      );
    }
    const field = resolveSchemaField(fields, action.column);
    if (!field) {
      throw new SqlError(
        'COLUMN_NOT_FOUND',
        `Unknown column: ${action.column}`,
      );
    }
    const formatVersion =
      table.metadata?.['format-version'] ?? defaultIcebergFormatVersion;
    if (formatVersion < columnDefaultsFormatVersion) {
      throw new SqlError(
        'UNSUPPORTED_FEATURE',
        'Column defaults require Iceberg format version 3 or later',
      );
    }
    const value = defaultValue(action.value, field, formatVersion);
    return table.updateSchema?.((edit) => {
      if (!edit.updateColumnDefault) {
        throw new SqlError(
          'UNSUPPORTED_FEATURE',
          'This Iceberg table does not support column defaults',
        );
      }
      edit.updateColumnDefault(field.name, value?.write ?? null);
    }, options);
  }
  if (
    action.type === 'add-column' ||
    action.type === 'rename-column' ||
    action.type === 'drop-column' ||
    action.type === 'set-identifier-fields'
  ) {
    return table.updateSchema?.(
      schemaEdit(
        normalizedSchemaAction(table, action),
        table.metadata?.['format-version'] ?? defaultIcebergFormatVersion,
      ),
      options,
    );
  }
}

export function runV4TableAction<T>(
  table: IcebergTableAdmin<T> & TableSchema,
  action: TableAction,
  signal?: AbortSignal,
): V4ActionResult<T> {
  const options = { signal };
  if (action.type === 'upgrade') {
    return {
      handled: true,
      result: table.upgrade?.(action.formatVersion, options),
    };
  }
  if (
    action.type === 'add-constraint' ||
    action.type === 'drop-constraint' ||
    action.type === 'validate-constraint'
  ) {
    return {
      handled: true,
      result: runConstraintAction(table, action, signal),
    };
  }
  if (
    action.type === 'update-column-default' ||
    action.type === 'update-column-type' ||
    action.type === 'set-column-nullability' ||
    action.type === 'add-column' ||
    action.type === 'rename-column' ||
    action.type === 'drop-column' ||
    action.type === 'set-identifier-fields'
  ) {
    return { handled: true, result: runSchemaAction(table, action, options) };
  }
  return { handled: false };
}
