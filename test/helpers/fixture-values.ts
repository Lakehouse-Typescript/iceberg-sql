import assert from 'node:assert/strict';
import type { IcebergColumnBatch } from '../../src/table-source/source.ts';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null && typeof value === 'object' && !Array.isArray(value)
  );
}

export function isList(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

interface PartitionProgram<T> {
  run(
    input: AsyncIterable<IcebergColumnBatch, unknown, unknown>,
    options: unknown,
  ): Promise<T>;
}

function isPartitionProgram<T>(
  value: unknown,
): value is PartitionProgram<T> {
  return isRecord(value) && typeof value.run === 'function';
}

export async function loadPartitionProgram<T>(program: URL) {
  const module: unknown = await import(program.href);
  assert(isPartitionProgram<T>(module), 'Missing partition program');
  return module.run;
}
