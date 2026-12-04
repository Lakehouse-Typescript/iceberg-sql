import { invalidArgument } from '../shared/errors.ts';

export type VariantPathSegment = string | number;

export const jsonPathArrayWildcard: { readonly kind: 'array-wildcard' } = {
  kind: 'array-wildcard',
};
export type JsonObjectPathSegment =
  | VariantPathSegment
  | typeof jsonPathArrayWildcard;

interface PathCursor {
  index: number;
}

function escapedCharacter(path: string, cursor: PathCursor): string {
  const escaped = path[cursor.index++];
  if (escaped === undefined) {throw invalidArgument('Invalid JSON path');}
  const simple: Readonly<Record<string, string>> = {
    b: '\b', f: '\f', n: '\n', r: '\r', t: '\t',
  };
  if (escaped !== 'u') {return simple[escaped] ?? escaped;}
  const digits = path.slice(cursor.index, cursor.index + 4);
  if (!/^[\da-f]{4}$/i.test(digits)) {
    throw invalidArgument('Invalid JSON path escape');
  }
  cursor.index += 4;
  return String.fromCharCode(Number.parseInt(digits, 16));
}

function quotedSegment(
  path: string,
  cursor: PathCursor,
): string {
  const quote = path[cursor.index++];
  let name = '';
  while (cursor.index < path.length && path[cursor.index] !== quote) {
    if (path[cursor.index] === '\\') {
      cursor.index++;
      name += escapedCharacter(path, cursor);
    } else {
      name += path[cursor.index++];
    }
  }
  if (path[cursor.index++] !== quote || path[cursor.index++] !== ']') {
    throw invalidArgument('Invalid JSON path');
  }
  return name;
}

function arraySegment(
  path: string,
  cursor: PathCursor,
  allowWildcard: boolean,
): number | typeof jsonPathArrayWildcard {
  if (
    allowWildcard && path[cursor.index] === '*' &&
    path[cursor.index + 1] === ']'
  ) {
    cursor.index += 2;
    return jsonPathArrayWildcard;
  }
  const start = cursor.index;
  while (cursor.index < path.length) {
    const digit = path[cursor.index];
    if (digit === undefined || !/\d/.test(digit)) {break;}
    cursor.index++;
  }
  if (start === cursor.index || path[cursor.index++] !== ']') {
    throw invalidArgument('Invalid JSON path array index');
  }
  const value = Number(path.slice(start, cursor.index - 1));
  if (!Number.isSafeInteger(value)) {
    throw invalidArgument(
      'JSON path array index is outside the supported range',
    );
  }
  return value;
}

function parsePath(
  path: string,
  allowWildcard: boolean,
): readonly JsonObjectPathSegment[] {
  if (!path.startsWith('$')) {
    throw invalidArgument('JSON path must start with $');
  }
  const segments: JsonObjectPathSegment[] = [];
  const cursor = { index: 1 };
  while (cursor.index < path.length) {
    const current = path[cursor.index];
    if (current === '.') {
      cursor.index++;
      const start = cursor.index;
      while (
        cursor.index < path.length &&
        path[cursor.index] !== '.' &&
        path[cursor.index] !== '['
      ) {
        cursor.index++;
      }
      const name = path.slice(start, cursor.index);
      if (!name || name === '*') {
        throw invalidArgument('Unsupported JSON path field');
      }
      segments.push(name);
      continue;
    }
    if (current !== '[') {
      throw invalidArgument('Invalid JSON path');
    }
    cursor.index++;
    const quote = path[cursor.index];
    if (quote === '"' || quote === "'") {
      segments.push(quotedSegment(path, cursor));
      continue;
    }
    segments.push(arraySegment(path, cursor, allowWildcard));
  }
  return segments;
}

export function parseJsonPath(path: string): readonly VariantPathSegment[] {
  return parsePath(path, false).filter(
    (segment): segment is VariantPathSegment =>
      segment !== jsonPathArrayWildcard,
  );
}

export function parseJsonObjectPath(
  path: string,
): readonly JsonObjectPathSegment[] {
  return parsePath(path, true);
}
