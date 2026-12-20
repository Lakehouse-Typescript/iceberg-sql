import { invalidArgument, SqlError } from '../shared/errors.ts';
import type { SqlGeography, SqlGeometry } from './values-core.ts';
import {
  epsgSridRanges, esriSridRanges, geographicSridRanges, registeredSridRanges,
} from './spatial-srid-registry.ts';
import { validateWkb } from './wkb.ts';

export type SpatialKind = 'geometry' | 'geography';

type Range = readonly [number, number];

function ranges(text: string): Range[] {
  return text.trim().split(/\s+/u).map((part) => {
    const [first, last = first] = part.split('-').map(Number);
    if (first === undefined || last === undefined) {
      throw new SqlError('INTERNAL_ERROR', 'Invalid SRID registry');
    }
    return [first, last];
  });
}

const registered = ranges(registeredSridRanges);
const geographic = ranges(geographicSridRanges);
const epsg = ranges(epsgSridRanges);
const esri = ranges(esriSridRanges);

function contains(ranges: readonly Range[], id: number): boolean {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const range = ranges[middle];
    if (!range) {
      return false;
    }
    if (id < range[0]) {
      high = middle;
    } else if (id > range[1]) {
      low = middle + 1;
    } else {
      return true;
    }
  }
  return false;
}

export function spatialSrid(kind: SpatialKind, value: number | bigint): number {
  const id = Number(value);
  if (
    !Number.isSafeInteger(id) || id < 0 ||
    !contains(kind === 'geography' ? geographic : registered, id)
  ) {
    throw invalidArgument(`Invalid ${kind.toUpperCase()} SRID: ${value}`);
  }
  return id;
}

export function spatialValue(
  kind: 'geometry',
  wkb: Uint8Array,
  srid: number | bigint,
): SqlGeometry;
export function spatialValue(
  kind: 'geography',
  wkb: Uint8Array,
  srid: number | bigint,
): SqlGeography;
export function spatialValue(
  kind: SpatialKind,
  wkb: Uint8Array,
  srid: number | bigint,
): SqlGeometry | SqlGeography;
export function spatialValue(
  kind: SpatialKind,
  wkb: Uint8Array,
  srid: number | bigint,
): SqlGeometry | SqlGeography {
  const checked = spatialSrid(kind, srid);
  validateWkb(wkb, kind === 'geography');
  const bytes = Uint8Array.from(wkb);
  if (kind === 'geometry') {
    return { kind, srid: checked, bytes };
  }
  return { kind, srid: checked, bytes };
}

/** Constructs a planar geometry from OGC WKB. */
export function geometry(
  wkb: Uint8Array, srid: number | bigint = 0,
): SqlGeometry {
  return spatialValue('geometry', wkb, srid);
}

/** Constructs a geography from OGC WKB in longitude/latitude coordinates. */
export function geography(
  wkb: Uint8Array, srid: number | bigint = 4326,
): SqlGeography {
  return spatialValue('geography', wkb, srid);
}

export function icebergSpatialKind(type: string): SpatialKind | undefined {
  const match = /^(geometry|geography)(?:\([^()]*\))?$/iu.exec(type);
  const kind = match?.[1]?.toLowerCase();
  if (kind === 'geometry' || kind === 'geography') {
    return kind;
  }
  return undefined;
}

export function icebergSpatialType(
  kind: SpatialKind, srid: number,
): `${SpatialKind}(${string})` {
  spatialSrid(kind, srid);
  if (srid === 4326) {
    return `${kind}(OGC:CRS84)`;
  }
  if (srid === 0) {
    return `${kind}(srid:0)`;
  }
  if (contains(epsg, srid)) {
    return `${kind}(EPSG:${srid})`;
  }
  if (contains(esri, srid)) {
    return `${kind}(ESRI:${srid})`;
  }
  throw new SqlError(
    'UNSUPPORTED_FEATURE', `Unsupported Iceberg spatial SRID: ${srid}`,
  );
}

export function icebergSpatialSrid(type: string): number {
  const kind = icebergSpatialKind(type);
  const parameters = /\(([^()]*)\)$/u.exec(type)?.[1];
  const [crs = 'OGC:CRS84', algorithm, ...extra] =
    (parameters ?? 'OGC:CRS84').split(',').map((part) => part.trim());
  if (
    !kind || extra.length ||
    (algorithm !== undefined &&
      (kind !== 'geography' || algorithm.toLowerCase() !== 'spherical'))
  ) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE', `Unsupported spatial type: ${type}`,
    );
  }
  const ogc: Readonly<Record<string, number>> = {
    'OGC:CRS84': 4326,
    'OGC:CRS27': 4267,
    'OGC:CRS83': 4269,
    'SRID:0': 0,
  };
  const authority = /^(EPSG|ESRI):(\d+)$/iu.exec(crs);
  const code = authority ? Number(authority[2]) : undefined;
  const registeredCode = authority && code !== undefined &&
    contains(authority[1]?.toUpperCase() === 'EPSG' ? epsg : esri, code)
    ? code
    : undefined;
  const id = ogc[crs.toUpperCase()] ?? registeredCode;
  if (id === undefined) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE', `Unsupported spatial CRS: ${crs}`,
    );
  }
  return spatialSrid(kind, id);
}
