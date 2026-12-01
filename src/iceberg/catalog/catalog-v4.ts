import { invalidArgument, SqlError } from '../../shared/errors.ts';
import { icebergColumn, icebergNestedType } from '../scan/read-values.ts';
import { translatePredicate } from '../../table-source/scan-predicate.ts';
import type { ScanPredicate } from '../../table-source/scan-predicate.ts';
import type { Expr, TableConstraintDefinition } from '../../parser/ast.ts';
import { sameIdentifier } from '../../parser/identifiers.ts';
import type {
  IcebergField,
  IcebergFieldType,
} from '../../table-source/source.ts';
import { compileExpression } from '../../expression/expression.ts';
import { writeValue } from '../write/write-values.ts';
import {
  columnDefaultsFormatVersion, fileAndConstraintsFormatVersion,
} from '../format-version.ts';

export type SqlConstraintInput = {
  readonly name: string;
  readonly enforced: boolean;
} & (
  | {
      readonly type: 'check';
      readonly expression: boolean | Readonly<Record<string, unknown>>;
    }
  | {
      readonly type: 'unique' | 'primary-key';
      readonly 'field-ids': number[];
    }
);

export type SqlConstraintEdit =
  | { readonly action: 'add'; readonly constraint: SqlConstraintInput }
  | {
      readonly action: 'update';
      readonly name: string;
      readonly constraint: SqlConstraintInput;
    }
  | { readonly action: 'remove'; readonly name: string };

interface ConstraintField extends IcebergField {
  readonly type: IcebergFieldType;
}

function constraintField(
  fields: readonly ConstraintField[],
  name: string,
): ConstraintField {
  const matches = fields.filter((field) => sameIdentifier(field.name, name));
  if (matches.length > 1) {
    throw new SqlError(
      'AMBIGUOUS_COLUMN',
      `Ambiguous constraint column: ${name}`,
    );
  }
  const field = matches[0];
  if (!field) {
    throw new SqlError(
      'COLUMN_NOT_FOUND',
      `Unknown constraint column: ${name}`,
    );
  }
  return field;
}

function constraintPath(
  fields: readonly ConstraintField[],
  path: readonly string[],
): ConstraintField {
  let field = constraintField(fields, path[0] ?? '');
  for (const name of path.slice(1)) {
    const type = field.type;
    const nested = icebergNestedType(type);
    const children = nested?.type === 'struct'
      ? nested.fields
      : [];
    field = constraintField(children, name);
  }
  return field;
}

function storedPredicate(
  predicate: ScanPredicate,
  fields: readonly ConstraintField[],
): Record<string, unknown> {
  if (predicate.op === 'runtime') {
    throw invalidArgument('Runtime predicates cannot define CHECK constraints');
  }
  if ('predicates' in predicate) {
    const [first, ...rest] = predicate.predicates;
    if (!first) {
      throw invalidArgument('Empty CHECK expression');
    }
    return rest.reduce<Record<string, unknown>>((left, item) => ({
      type: predicate.op,
      left,
      right: storedPredicate(item, fields),
    }), storedPredicate(first, fields));
  }
  const field = constraintPath(fields, predicate.column);
  if (!field.id) {
    throw invalidArgument(
      `Constraint column has no Iceberg field ID: ${field.name}`,
    );
  }
  const reference = { type: 'reference', id: field.id };
  if (predicate.op === 'is-null' || predicate.op === 'not-null') {
    return { type: predicate.op, child: reference };
  }
  if (predicate.op === 'in') {
    return {
      type: 'in',
      child: reference,
      values: predicate.values.map((value) => ({
        type: 'literal', 'data-type': field.type, value,
      })),
    };
  }
  const operations: Record<string, string> = {
    eq: 'eq', neq: 'not-eq', lt: 'lt', lte: 'lt-eq', gt: 'gt', gte: 'gt-eq',
  };
  const operation = operations[predicate.op];
  if (!operation || !('value' in predicate)) {
    throw invalidArgument(`Unsupported CHECK predicate: ${predicate.op}`);
  }
  return {
    type: operation,
    left: reference,
    right: {
      type: 'literal', 'data-type': field.type, value: predicate.value,
    },
  };
}

function constraint(
  definition: TableConstraintDefinition,
  fields: readonly ConstraintField[],
): SqlConstraintInput {
  if (definition.type === 'check') {
    const translated = translatePredicate(
      definition.expression,
      fields.map((field) => icebergColumn(field)),
      [],
      'check',
    );
    if (!translated?.exact) {
      throw new SqlError(
        'UNSUPPORTED_FEATURE',
        `CHECK constraint ${definition.name} must use an exact Iceberg ` +
          'predicate',
      );
    }
    return {
      name: definition.name,
      enforced: definition.enforced,
      type: 'check',
      expression: storedPredicate(translated.predicate, fields),
    };
  }
  const selected = definition.columns.map((name) =>
    constraintField(fields, name)
  );
  if (definition.type === 'primary-key') {
    for (const field of selected) {
      if (field.required !== true) {
        throw invalidArgument(
          `PRIMARY KEY column must be NOT NULL: ${field.name}`,
        );
      }
    }
  }
  const fieldIds = selected.map(({ id, name }) => {
    if (id === undefined) {
      throw invalidArgument(
        `Constraint column has no Iceberg field ID: ${name}`,
      );
    }
    return id;
  });
  return {
    name: definition.name,
    enforced: definition.enforced,
    type: definition.type,
    'field-ids': fieldIds,
  };
}

export function icebergTableConstraint(
  definition: TableConstraintDefinition,
  fields: readonly IcebergField[],
): SqlConstraintInput {
  return constraint(definition, fields);
}

export function icebergConstraintInput(
  definition: TableConstraintDefinition,
  fields: readonly IcebergField[],
): SqlConstraintInput {
  return constraint(definition, fields);
}

function constantExpression(expression: Expr): boolean {
  switch (expression.type) {
    case 'null':
    case 'integer':
    case 'double':
    case 'numeric':
    case 'string':
    case 'boolean':
      return true;
    case 'cast':
      return constantExpression(expression.operand);
    case 'unary':
      return (expression.op === '+' || expression.op === '-') &&
        constantExpression(expression.operand);
    case 'binary':
      return ['+', '-', '*', '/', '%'].includes(expression.op) &&
        constantExpression(expression.left) &&
        constantExpression(expression.right);
    default:
      return false;
  }
}

function currentTimestamp(expression: Expr): boolean {
  return (
    (expression.type === 'ref' &&
      !expression.table &&
      sameIdentifier(expression.name, 'current_timestamp')) ||
    (expression.type === 'call' &&
      sameIdentifier(expression.function.name, 'current_timestamp') &&
      expression.args.length === 0 &&
      !expression.distinct &&
      !expression.filter &&
      !expression.over)
  );
}

export function icebergDefaultValue(
  type: IcebergFieldType,
  expression: Expr,
  required: boolean,
  formatVersion: number,
): { readonly initial?: unknown; readonly write: unknown } {
  if (currentTimestamp(expression)) {
    if (formatVersion < fileAndConstraintsFormatVersion) {
      throw new SqlError(
        'UNSUPPORTED_FEATURE',
        'Function-valued defaults require Iceberg format version 4',
      );
    }
    return {
      write: {
        type: 'apply',
        function: {
          catalog: 'sql_functions',
          identifier: ['current_timestamp'],
        },
        arguments: [],
      },
    };
  }
  if (!constantExpression(expression)) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      'DEFAULT requires a constant expression or CURRENT_TIMESTAMP',
    );
  }
  if (formatVersion < columnDefaultsFormatVersion) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      'Column defaults require Iceberg format version 3 or later',
    );
  }
  const value = compileExpression(expression, {
    columns: [],
    parameters: [],
  })([]);
  const native = writeValue(value, {
    id: 1,
    name: 'default',
    type,
    required,
  });
  return { initial: native, write: native };
}
