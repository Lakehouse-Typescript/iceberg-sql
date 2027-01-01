import { invalidArgument } from '../shared/errors.ts';
import {
  isSqlLimitError, SqlLimitError, sqlLimitUnits,
} from '../error-definitions.ts';
export { SqlLimitError } from '../error-definitions.ts';

export interface SqlLimits {
  /** Maximum candidate pairs or expanded elements examined per statement. */
  readonly maxJoinComparisons?: number | undefined;
  /** Maximum recursion level per binding, counting the anchor as level 1. */
  readonly maxRecursionLevel?: number | undefined;
  /** Maximum rows produced per recursive binding, including the anchor. */
  readonly maxRecursionRows?: number | undefined;
  /** Maximum rows retained by query() or preview(). */
  readonly maxCollectedRows?: number | undefined;
  /** Maximum output rows per read, including streams and analyzed queries. */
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

function isSqlLimitName(name: string): name is keyof SqlLimits {
  return Object.hasOwn(sqlLimitUnits, name);
}

const sqlLimitNames = Object.keys(sqlLimitUnits).filter(isSqlLimitName);

export function isWorkingMemoryLimit(error: unknown): boolean {
  return isSqlLimitError(error, 'maxWorkingMemoryBytes');
}

/** Frozen session settings and the ceilings applied before per-call limits. */
export interface SqlLimitSnapshot {
  /** Explicit settings. Reuse these to retain automatic spill behavior. */
  readonly configured: Readonly<SqlLimits>;
  /** Applied ceilings. A null memory budget means tracking is disabled. */
  readonly effective: {
    readonly [K in keyof Required<SqlLimits>]:
      K extends 'maxWorkingMemoryBytes' ? number | null
      : K extends 'maxRecursionRows' | 'maxStringLength'
        ? number : number | undefined;
  };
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
  captureLimits(limits);
}

function captureLimits(limits: unknown): Readonly<SqlLimits> {
  if (limits === undefined) {
    return Object.freeze({});
  }
  if (!limits || typeof limits !== 'object' || Array.isArray(limits)) {
    throw invalidArgument('SQL limits must be an options object');
  }
  for (const name of Object.keys(limits)) {
    if (!isSqlLimitName(name)) {
      throw invalidArgument(`Unknown SQL limit: ${name}`);
    }
  }
  const settings: { -readonly [K in keyof SqlLimits]: SqlLimits[K] } = {};
  for (const name of sqlLimitNames) {
    if (!(name in limits)) {
      continue;
    }
    const value: unknown = Reflect.get(limits, name);
    if (name === 'maxWorkingMemoryBytes' && value === null) {
      settings.maxWorkingMemoryBytes = null;
    } else {
      settings[name] = validateLimit(name, value);
    }
  }
  return Object.freeze(settings);
}

export function resolveLimits(
  input: SqlLimits | undefined,
  restricted = false,
) {
  const limits = captureLimits(input);
  const defaults = restricted ? restrictedDefaults : fullDefaults;
  const get = (name: keyof SqlLimits) => {
    const value = limits[name];
    return value === null ? undefined : value ?? defaults[name];
  };
  const values = {
    maxJoinComparisons: get('maxJoinComparisons'),
    maxRecursionLevel: get('maxRecursionLevel'),
    maxRecursionRows: get('maxRecursionRows') ?? defaultRecursionRows,
    maxCollectedRows: get('maxCollectedRows'),
    maxResultRows: get('maxResultRows'),
    maxAggregateSpillBytes: get('maxAggregateSpillBytes') ??
      (!restricted && limits.maxWorkingMemoryBytes === undefined
        ? defaultSpillBytes : undefined),
    maxJoinSpillBytes: get('maxJoinSpillBytes') ??
      (!restricted && limits.maxWorkingMemoryBytes === undefined
        ? defaultSpillBytes : undefined),
    maxSortSpillBytes: get('maxSortSpillBytes') ??
      (!restricted && limits.maxWorkingMemoryBytes === undefined
        ? defaultSpillBytes : undefined),
    maxWorkingMemoryBytes: get('maxWorkingMemoryBytes'),
    maxSqlLength: get('maxSqlLength'),
    maxSqlTokens: get('maxSqlTokens'),
    maxScannedRows: get('maxScannedRows'),
    maxStringLength: get('maxStringLength') ?? defaultMaxStringLength,
  };
  const { maxCollectedRows, maxResultRows } = values;
  const snapshot: SqlLimitSnapshot = Object.freeze({
    configured: limits,
    effective: Object.freeze({
      ...values,
      maxWorkingMemoryBytes: values.maxWorkingMemoryBytes ?? null,
      maxCollectedRows: maxResultRows === undefined ? maxCollectedRows
        : Math.min(maxCollectedRows ?? maxResultRows, maxResultRows),
    }),
  });
  return {
    automaticAggregateSpill: !restricted &&
      limits.maxAggregateSpillBytes === undefined &&
      limits.maxWorkingMemoryBytes === undefined,
    automaticJoinSpill: !restricted &&
      limits.maxJoinSpillBytes === undefined &&
      limits.maxWorkingMemoryBytes === undefined,
    hasExplicitWorkingMemoryLimit:
      typeof limits.maxWorkingMemoryBytes === 'number',
    ...values,
    snapshot,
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
