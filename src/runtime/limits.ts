import { invalidArgument } from '../shared/errors.ts';
import { SqlLimitError } from '../error-definitions.ts';
export { SqlLimitError } from '../error-definitions.ts';

export interface SqlLimits {
  /** Maximum candidate pairs or expanded elements examined per statement. */
  readonly maxJoinComparisons?: number | undefined;
  /** Maximum recursion level per binding, counting the anchor as level 1. */
  readonly maxRecursionLevel?: number | undefined;
  /** Maximum rows produced per recursive binding, including the anchor. */
  readonly maxRecursionRows?: number | undefined;
  /** Maximum rows collected by query(), also applied to restricted reads. */
  readonly maxResultRows?: number | undefined;
  /** Maximum temporary bytes for disk-backed grouped aggregation. */
  readonly maxAggregateSpillBytes?: number | undefined;
  /** Maximum temporary bytes for disk-backed joins. */
  readonly maxJoinSpillBytes?: number | undefined;
  /** Maximum temporary bytes for disk-backed sorting. */
  readonly maxSortSpillBytes?: number | undefined;
  /** Estimated bytes retained per statement; null disables the budget. */
  readonly maxWorkingMemoryBytes?: number | null | undefined;
  /** Maximum UTF-16 code units in a SQL statement. */
  readonly maxSqlLength?: number | undefined;
  /** Maximum SQL tokens, excluding comments and whitespace. */
  readonly maxSqlTokens?: number | undefined;
  /** Maximum rows delivered by table scans per statement. */
  readonly maxScannedRows?: number | undefined;
  /** Maximum UTF-16 code units in a SQL string value. */
  readonly maxStringLength?: number | undefined;
}

const sqlLimitNames: readonly (keyof SqlLimits)[] = [
  'maxJoinComparisons',
  'maxRecursionLevel',
  'maxRecursionRows',
  'maxResultRows',
  'maxAggregateSpillBytes',
  'maxJoinSpillBytes',
  'maxSortSpillBytes',
  'maxWorkingMemoryBytes',
  'maxSqlLength',
  'maxSqlTokens',
  'maxScannedRows',
  'maxStringLength',
];
const sqlLimitNameSet = new Set<string>(sqlLimitNames);

function isSqlLimitName(name: string): name is keyof SqlLimits {
  return sqlLimitNameSet.has(name);
}

export interface SqlSessionOptions {
  /** SQL access mode. Defaults to `full`. */
  readonly access?: 'full' | 'restricted' | undefined;
  readonly limits?: SqlLimits | undefined;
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
const fullWorkingMemoryBytes = 256 * 1024 * 1024;
const defaultSpillBytes = 2 * 1024 * 1024 * 1024;
const restrictedWorkingMemoryBytes = 64 * 1024 * 1024;
const fullDefaults: Partial<Record<keyof SqlLimits, number>> = {
  maxWorkingMemoryBytes: fullWorkingMemoryBytes,
};
const restrictedDefaults: Partial<Record<keyof SqlLimits, number>> = {
  maxJoinComparisons: 1_000_000,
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
  value: unknown,
): number | undefined {
  if ((name === 'maxAggregateSpillBytes' || name === 'maxJoinSpillBytes' ||
      name === 'maxSortSpillBytes') &&
      value !== undefined &&
      (typeof value !== 'number' || value < 8192 ||
        value > 4096 * 4_294_967_294)) {
    throw invalidArgument(
      `${name} must be between 8192 and 17592186036224`,
    );
  }
  if (name === 'maxWorkingMemoryBytes' && value === null) {
    return;
  }
  if (value !== undefined &&
    (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)) {
    throw invalidArgument(`${name} must be a nonnegative safe integer`);
  }
  return typeof value === 'number' ? value : undefined;
}

/** Validates SQL limit keys and values without applying engine defaults. */
export function validateSqlLimits(
  limits: unknown,
): asserts limits is SqlLimits | undefined {
  if (limits === undefined) {
    return;
  }
  if (!limits || typeof limits !== 'object' || Array.isArray(limits)) {
    throw invalidArgument('SQL limits must be an options object');
  }
  const entries: [string, unknown][] = Object.entries(limits);
  for (const [name, value] of entries) {
    if (!isSqlLimitName(name)) {
      throw invalidArgument(`Unknown SQL limit: ${name}`);
    }
    validateLimit(name, value);
  }
}

export function resolveLimits(
  limits: SqlLimits | undefined,
  restricted = false,
) {
  validateSqlLimits(limits);
  const get = (name: keyof SqlLimits) => {
    const value = limits?.[name];
    if (value === null) {
      return undefined;
    }
    return validateLimit(name, value) ??
      (restricted ? restrictedDefaults[name] : fullDefaults[name]);
  };
  return {
    automaticAggregateSpill: !restricted &&
      limits?.maxAggregateSpillBytes === undefined &&
      limits?.maxWorkingMemoryBytes === undefined,
    automaticJoinSpill: !restricted &&
      limits?.maxJoinSpillBytes === undefined &&
      limits?.maxWorkingMemoryBytes === undefined,
    hasExplicitWorkingMemoryLimit:
      typeof limits?.maxWorkingMemoryBytes === 'number',
    maxJoinComparisons: get('maxJoinComparisons'),
    maxRecursionLevel: get('maxRecursionLevel'),
    maxRecursionRows: get('maxRecursionRows') ?? defaultRecursionRows,
    maxResultRows: get('maxResultRows'),
    maxAggregateSpillBytes: get('maxAggregateSpillBytes') ??
      (!restricted && limits?.maxWorkingMemoryBytes === undefined
        ? defaultSpillBytes : undefined),
    maxJoinSpillBytes: get('maxJoinSpillBytes') ??
      (!restricted && limits?.maxWorkingMemoryBytes === undefined
        ? defaultSpillBytes : undefined),
    maxSortSpillBytes: get('maxSortSpillBytes') ??
      (!restricted && limits?.maxWorkingMemoryBytes === undefined
        ? defaultSpillBytes : undefined),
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
