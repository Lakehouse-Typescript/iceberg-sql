import { invalidArgument, SqlError } from '../shared/errors.ts';

export interface SqlLimits {
  /** Maximum recursion level per binding, counting the anchor as level 1. */
  readonly maxRecursionLevel?: number | undefined;
  /** Maximum rows produced per recursive binding, including the anchor. */
  readonly maxRecursionRows?: number | undefined;
  /** Maximum rows collected by query(), also applied to restricted reads. */
  readonly maxResultRows?: number | undefined;
  /** Estimated bytes retained in tracked execution state per statement. */
  readonly maxWorkingMemoryBytes?: number | undefined;
  /** Maximum UTF-16 code units in a SQL statement. */
  readonly maxSqlLength?: number | undefined;
  /** Maximum SQL tokens, excluding comments and whitespace. */
  readonly maxSqlTokens?: number | undefined;
  /** Maximum rows delivered by table scans per statement. */
  readonly maxScannedRows?: number | undefined;
  /** Maximum UTF-16 code units in a SQL string value. */
  readonly maxStringLength?: number | undefined;
}

export interface SqlSessionOptions {
  /** SQL access mode. Defaults to `full`. */
  readonly access?: 'full' | 'restricted' | undefined;
  readonly limits?: SqlLimits | undefined;
}

export class SqlLimitError extends SqlError<'LIMIT_EXCEEDED'> {
  readonly limitName: keyof SqlLimits;
  readonly limit: number;
  readonly actual: number;
  declare readonly operator?: string;

  constructor(
    limitName: keyof SqlLimits,
    limit: number,
    actual: number,
    message: string,
    operator?: string,
  ) {
    super('LIMIT_EXCEEDED', message);
    this.name = 'SqlLimitError';
    this.limitName = limitName;
    this.limit = limit;
    this.actual = actual;
    if (operator !== undefined) {
      this.operator = operator;
    }
  }
}

export function checkStringLength(
  actual: number,
  maximum: number,
  operator: string,
): void {
  if (actual > maximum) {
    throw new SqlLimitError(
      'maxStringLength',
      maximum,
      actual,
      `${operator.toUpperCase()} result exceeds maxStringLength ${maximum}`,
      operator,
    );
  }
}

const defaultRecursionLevel = 100;
const defaultRecursionRows = 1_000_000;
export const defaultMaxStringLength = 1_000_000;
const restrictedWorkingMemoryBytes = 64 * 1024 * 1024;
const restrictedDefaults: SqlLimits = {
  maxRecursionLevel: defaultRecursionLevel,
  maxSqlLength: 16_384,
  maxSqlTokens: 1_024,
  maxScannedRows: 1_000_000,
  maxResultRows: 10_000,
  maxWorkingMemoryBytes: restrictedWorkingMemoryBytes,
  maxStringLength: defaultMaxStringLength,
};

export function validateLimit(
  name: keyof SqlLimits,
  value: number | undefined,
): number | undefined {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
    throw invalidArgument(`${name} must be a nonnegative safe integer`);
  }
  return value;
}

export function resolveLimits(
  limits: SqlLimits | undefined,
  restricted = false,
) {
  const get = (name: keyof SqlLimits) =>
    validateLimit(name, limits?.[name]) ??
      (restricted ? restrictedDefaults[name] : undefined);
  return {
    maxRecursionLevel: get('maxRecursionLevel'),
    maxRecursionRows: get('maxRecursionRows') ?? defaultRecursionRows,
    maxResultRows: get('maxResultRows'),
    maxWorkingMemoryBytes: get('maxWorkingMemoryBytes'),
    maxSqlLength: get('maxSqlLength'),
    maxSqlTokens: get('maxSqlTokens'),
    maxScannedRows: get('maxScannedRows'),
    maxStringLength: get('maxStringLength') ?? defaultMaxStringLength,
  };
}

export type ResolvedSqlLimits = ReturnType<typeof resolveLimits>;

export function recursionLevel(
  limits: ResolvedSqlLimits,
  bindingLevel: number | undefined,
): number {
  const sessionLevel = limits.maxRecursionLevel;
  if (sessionLevel === undefined) {
    return bindingLevel ?? defaultRecursionLevel;
  }
  return Math.min(bindingLevel ?? sessionLevel, sessionLevel);
}
