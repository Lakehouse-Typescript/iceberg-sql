import { invalidArgument } from '../shared/errors.ts';
import {
  geography, geometry, spatialSrid,
} from '../values/spatial.ts';
import { binary } from '../values/values.ts';
import type {
  SqlGeography, SqlGeometry, SqlType, SqlValue,
} from '../values/values.ts';
import { transcodeWkb } from '../values/wkb.ts';
import {
  arity, requireType, strict,
} from './scalar-signature.ts';
import type { ScalarCall } from './scalar-signature.ts';

const spatialTypes = new Set<SqlType>(['geometry', 'geography', 'unknown']);
const binaryTypes = new Set<SqlType>(['binary', 'unknown']);
const integerTypes = new Set<SqlType>(['integer', 'bigint', 'unknown']);
const textTypes = new Set<SqlType>(['string', 'unknown']);

function spatial(value: Exclude<SqlValue, null>): SqlGeometry | SqlGeography {
  if (
    typeof value === 'object' &&
    (value.kind === 'geometry' || value.kind === 'geography')
  ) {
    return value;
  }
  throw invalidArgument('Expected a GEOMETRY or GEOGRAPHY value');
}

function wkb(value: Exclude<SqlValue, null>): Uint8Array {
  if (typeof value === 'object' && value.kind === 'binary') {
    return value.bytes;
  }
  throw invalidArgument('Expected a binary WKB value');
}

function srid(value: Exclude<SqlValue, null>): number | bigint {
  if (typeof value === 'number' || typeof value === 'bigint') {
    return value;
  }
  throw invalidArgument('Expected an integer SRID');
}

function fromWkb(name: string, args: readonly SqlType[]): ScalarCall {
  const geog = name === 'st_geogfromwkb';
  arity(name, args, 1, geog ? 1 : 2);
  requireType(name, args.slice(0, 1), binaryTypes, 'binary');
  requireType(name, args.slice(1), integerTypes, 'integer SRID');
  return strict(geog ? 'geography' : 'geometry', ([value, id]) => {
    if (value === undefined) {
      throw invalidArgument('Expected a binary WKB value');
    }
    const bytes = wkb(value);
    return geog
      ? geography(bytes)
      : geometry(bytes, id === undefined ? 0 : srid(id));
  });
}

function asBinary(args: readonly SqlType[]): ScalarCall {
  const name = 'st_asbinary';
  arity(name, args, 1, 2);
  requireType(name, args.slice(0, 1), spatialTypes, 'geospatial');
  requireType(name, args.slice(1), textTypes, 'string endianness');
  return strict('binary', ([value, endian = 'NDR']) => {
    if (value === undefined) {
      throw invalidArgument('Expected a geospatial value');
    }
    if (
      typeof endian !== 'string' ||
      !['NDR', 'XDR'].includes(endian.toUpperCase())
    ) {
      throw invalidArgument('ST_ASBINARY endianness must be NDR or XDR');
    }
    const geo = spatial(value);
    return binary(transcodeWkb(
      geo.bytes, geo.kind === 'geography', endian.toUpperCase() === 'NDR',
    ));
  });
}

export function spatialScalar(
  name: string,
  args: readonly SqlType[],
): ScalarCall | undefined {
  switch (name) {
    case 'st_geogfromwkb':
    case 'st_geomfromwkb':
      return fromWkb(name, args);
    case 'st_asbinary':
      return asBinary(args);
    case 'st_srid':
      arity(name, args, 1);
      requireType(name, args, spatialTypes, 'geospatial');
      return strict('integer', ([value]) => {
        if (value === undefined) {
          throw invalidArgument('Expected a geospatial value');
        }
        return spatial(value).srid;
      });
    case 'st_setsrid':
      arity(name, args, 2);
      requireType(name, args.slice(0, 1), spatialTypes, 'geospatial');
      requireType(name, args.slice(1), integerTypes, 'integer SRID');
      return strict(args[0] ?? 'unknown', ([value, id]) => {
        if (value === undefined || id === undefined) {
          throw invalidArgument('Expected a geospatial value and SRID');
        }
        const geo = spatial(value);
        return { ...geo, srid: spatialSrid(geo.kind, srid(id)) };
      });
  }
}
