import { requireValue } from '../shared/require-value.ts';
import { parseJsonDocument } from '../values/variant.ts';
import { jsonPathArrayWildcard } from '../values/variant-path.ts';
import type {
  JsonObjectPathSegment,
  VariantPathSegment,
} from '../values/variant-path.ts';
import {
  isJsonRecord,
  stringifyJsonDocument,
} from './json-document.ts';

function jsonChild(value: unknown, segment: string | number): unknown {
  if (typeof segment === 'number') {
    return Array.isArray(value) ? value[segment] : undefined;
  }
  return isJsonRecord(value) && Object.prototype.hasOwnProperty.call(
    value, segment,
  )
    ? value[segment]
    : undefined;
}

export function getJsonPath(
  value: unknown,
  path: readonly VariantPathSegment[],
): unknown {
  let current = value;
  for (const segment of path) {
    current = jsonChild(current, segment);
    if (current === undefined) {return undefined;}
  }
  return current;
}

function getJsonPathMatches(
  value: unknown,
  path: readonly JsonObjectPathSegment[],
): unknown[] {
  let current = [value];
  for (const segment of path) {
    const next: unknown[] = [];
    for (const item of current) {
      if (segment === jsonPathArrayWildcard) {
        if (Array.isArray(item)) {
          const elements: unknown[] = item.map(
            (element: unknown) => element,
          );
          next.push(...elements);
        }
      } else if (typeof segment === 'number' || typeof segment === 'string') {
        const child = jsonChild(item, segment);
        if (child !== undefined) {
          next.push(child);
        }
      }
    }
    current = next;
    if (current.length === 0) {
      return current;
    }
  }
  return current;
}

export function getJsonObject(
  value: string,
  path: readonly JsonObjectPathSegment[],
): string | null {
  try {
    const json = parseJsonDocument(value, true);
    if (path.includes(jsonPathArrayWildcard)) {
      const matches = getJsonPathMatches(json, path);
      if (matches.length === 0) {return null;}
      if (matches.length === 1) {
        const match = requireValue(matches[0], 'Missing JSON path match');
        return typeof match === 'string'
          ? match
          : stringifyJsonDocument(match);
      }
      return stringifyJsonDocument(matches);
    }
    const variantPath = path.filter(
      (segment): segment is VariantPathSegment =>
        segment !== jsonPathArrayWildcard,
    );
    const result = getJsonPath(json, variantPath);
    if (result === undefined || result === null) {return null;}
    if (typeof result === 'string') {return result;}
    return stringifyJsonDocument(result);
  } catch {
    return null;
  }
}
