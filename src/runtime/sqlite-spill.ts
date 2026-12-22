/// <reference types="node" />
import { SqlLimitError } from './limits.ts';
import { SqlError } from '../shared/errors.ts';

export const spillPageBytes = 4096;
export const spillCacheBytes = 256 * 1024;

function hasFunctions(
  value: unknown, names: readonly string[],
): value is object {
  return typeof value === 'object' && value !== null && names.every((name) => {
    const member: unknown = Reflect.get(value, name);
    return typeof member === 'function';
  });
}

function isSqlite(value: unknown): value is Pick<
  typeof import('node:sqlite'), 'DatabaseSync'
> {
  return hasFunctions(value, ['DatabaseSync']);
}

function isFileSystem(value: unknown): value is Pick<
  typeof import('node:fs'), 'mkdtempSync' | 'rmSync'
> {
  return hasFunctions(value, ['mkdtempSync', 'rmSync']);
}

function isOs(
  value: unknown,
): value is Pick<typeof import('node:os'), 'tmpdir'> {
  return hasFunctions(value, ['tmpdir']);
}

function isPath(
  value: unknown,
): value is Pick<typeof import('node:path'), 'join'> {
  return hasFunctions(value, ['join']);
}

function isV8(value: unknown): value is Pick<
  typeof import('node:v8'), 'serialize' | 'deserialize'
> {
  return hasFunctions(value, ['serialize', 'deserialize']);
}

export function findSpillRuntime() {
  if (typeof process === 'undefined' || !process.versions?.node ||
      process.versions.bun || !process.getBuiltinModule) {
    return;
  }
  const builtin = process.getBuiltinModule.bind(process);
  const sqlite = builtin('node:sqlite');
  const fs = builtin('node:fs');
  const os = builtin('node:os');
  const path = builtin('node:path');
  const v8 = builtin('node:v8');
  if (!isSqlite(sqlite) || !isFileSystem(fs) || !isOs(os) ||
      !isPath(path) || !isV8(v8)) {
    return;
  }
  const { mkdtempSync, rmSync } = fs;
  const { tmpdir } = os;
  const { join } = path;
  const { serialize, deserialize } = v8;
  return { sqlite, mkdtempSync, rmSync, tmpdir, join, serialize, deserialize };
}

export function spillRuntime(operator: string) {
  const runtime = findSpillRuntime();
  if (!runtime) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE', `${operator} spill requires Node.js SQLite`,
    );
  }
  return runtime;
}

export function checkedSpillWrite<T>(
  name: 'maxAggregateSpillBytes' | 'maxJoinSpillBytes' | 'maxSortSpillBytes',
  limit: number,
  operator: string,
  work: () => T,
): T {
  try {
    return work();
  } catch (error) {
    if (typeof error === 'object' && error !== null &&
        'errcode' in error && error.errcode === 13) {
      throw new SqlLimitError(
        name, limit, limit + 1,
        `${operator} spill exceeds ${limit} bytes`, operator,
      );
    }
    throw error;
  }
}
