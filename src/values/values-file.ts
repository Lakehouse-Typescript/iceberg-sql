import { invalidArgument } from '../shared/errors.ts';
import type { SqlBinary } from './values-core.ts';

export interface SqlFile {
  readonly kind: 'file';
  readonly uri: string | null;
  readonly offset: bigint | null;
  readonly size: bigint | null;
  readonly content_type: string | null;
  readonly checksum: string | null;
  readonly inline: SqlBinary | null;
}

export function file(value: Omit<SqlFile, 'kind'>): SqlFile {
  const {
    uri,
    offset,
    size,
    content_type: contentType,
    checksum,
    inline,
  } = value;
  if (
    (uri !== null && typeof uri !== 'string') ||
    (offset !== null && typeof offset !== 'bigint') ||
    (size !== null && typeof size !== 'bigint') ||
    (contentType !== null && typeof contentType !== 'string') ||
    (checksum !== null && typeof checksum !== 'string') ||
    (inline !== null && !isBinary(inline))
  ) {
    throw invalidArgument('Invalid FILE value');
  }
  if (
    (offset !== null && (offset < 0n || size === null)) ||
    (size !== null && size < 0n) ||
    (!uri && (inline === null || offset !== null || size !== null))
  ) {
    throw invalidArgument('Invalid FILE locator');
  }
  return {
    kind: 'file', uri, offset, size,
    content_type: contentType, checksum, inline,
  };
}

function isBinary(value: unknown): value is SqlBinary {
  return typeof value === 'object' && value !== null &&
    'kind' in value && value.kind === 'binary' &&
    'bytes' in value && value.bytes instanceof Uint8Array;
}
