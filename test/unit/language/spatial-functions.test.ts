import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  geography, geometry, icebergSource, memorySource, SqlSession,
} from '../../../src/index.ts';
import {
  convertIcebergField, icebergColumn,
} from '../../../src/iceberg/scan/read-values.ts';
import { writeValue } from '../../../src/iceberg/write/write-values.ts';
import { tableDefinition } from
  '../../../src/iceberg/catalog/catalog-definition.ts';
import { parseSql } from '../../../src/parser/parse.ts';
import { transcodeWkb, validateWkb } from '../../../src/values/wkb.ts';
import {
  icebergSpatialSrid, icebergSpatialType,
} from '../../../src/values/spatial.ts';

const pointHex = '0101000000000000000000F03F0000000000000040';
const bigPointHex = '00000000013FF00000000000004000000000000000';

function bytes(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex, 'hex'));
}

function combine(...parts: readonly Uint8Array[]): Uint8Array {
  const result = new Uint8Array(
    parts.reduce((total, part) => total + part.length, 0),
  );
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function uint(value: number, little: boolean): Uint8Array {
  const result = new Uint8Array(4);
  new DataView(result.buffer).setUint32(0, value, little);
  return result;
}

function coordinates(values: readonly number[], little: boolean): Uint8Array {
  const result = new Uint8Array(values.length * 8);
  const view = new DataView(result.buffer);
  values.forEach((value, index) => view.setFloat64(index * 8, value, little));
  return result;
}

function header(type: number, little: boolean): Uint8Array {
  return combine(Uint8Array.of(Number(little)), uint(type, little));
}

function point(values: readonly number[], type = 1, little = true) {
  return combine(header(type, little), coordinates(values, little));
}

function line(points: readonly number[][], type = 2, little = true) {
  return combine(
    header(type, little), uint(points.length, little),
    ...points.map((p) => coordinates(p, little)),
  );
}

function collection(type: number, children: Uint8Array[], little = true) {
  return combine(
    header(type, little), uint(children.length, little), ...children,
  );
}

test('runs Spark spatial functions with WKB literals and SQL nulls', async () => {
  const sql = new SqlSession();
  const result = await sql.query(
    `SELECT hex(st_asbinary(st_geogfromwkb(X'${pointHex}'))),
       hex(st_asbinary(st_geomfromwkb(X'${pointHex}'), 'xdr')),
       st_srid(st_geogfromwkb(X'${pointHex}')),
       st_srid(st_geomfromwkb(X'${pointHex}')),
       st_srid(st_setsrid(st_geomfromwkb(X'${pointHex}', 4326), 3857)),
       st_srid(st_setsrid(st_geogfromwkb(X'${pointHex}'), 4269)),
       st_srid(NULL), st_asbinary(NULL), st_geomfromwkb(NULL, 4326),
       st_setsrid(NULL, 4326)`,
  );
  assert.deepEqual(result.rows, [[
    pointHex, bigPointHex, 4326, 0, 3857, 4269, null, null, null, null,
  ]]);
  const dynamic = new SqlSession().register('srids', memorySource(
    [{ name: 'id', type: 'integer' }], [[0], [4326], [3857]],
  ));
  assert.deepEqual((await dynamic.query(
    `SELECT st_srid(st_geomfromwkb(X'${pointHex}', id)) FROM srids`,
  )).rows, [[0], [4326], [3857]]);
  assert.deepEqual((await sql.query(
    "SELECT hex(X'0aF'), hex(unhex('ff00')), unhex('zz'), hex(-1)",
  )).rows, [['00AF', 'FF00', null, 'FFFFFFFFFFFFFFFF']]);
});

test('transcodes nested WKB in both byte orders and all dimensions', () => {
  const cases: readonly (readonly [number, readonly number[]])[] = [
    [1, [1, 2]],
    [1001, [1, 2, 3]],
    [2001, [1, 2, 4]],
    [3001, [1, 2, 3, 4]],
  ];
  for (const [type, values] of cases) {
    const little = point(values, type);
    const big = point(values, type, false);
    assert.deepEqual(transcodeWkb(little, false, false), big);
    assert.deepEqual(transcodeWkb(big, false, true), little);
  }
  const ring = [[0, 0], [1, 0], [1, 1], [0, 0]];
  const polygon = combine(
    header(3, false), uint(1, false), uint(ring.length, false),
    ...ring.map((p) => coordinates(p, false)),
  );
  const mixed = collection(7, [
    collection(4, [point([1, 2], 1, false), point([3, 4])], false),
    collection(5, [line([[0, 0], [1, 1]], 2, false)]),
    collection(6, [polygon]),
    collection(7, []),
  ], false);
  const little = transcodeWkb(mixed, true, true);
  const big = transcodeWkb(mixed, true, false);
  assert.deepEqual(transcodeWkb(little, true, false), big);
  assert.deepEqual(transcodeWkb(big, true, true), little);
  const padded = combine(Uint8Array.of(99), mixed, Uint8Array.of(99));
  assert.deepEqual(transcodeWkb(padded.subarray(1, -1), true, true), little);
});

test('validates WKB structure and geographic coordinate bounds', () => {
  const partial = point([1, NaN]);
  validateWkb(partial, true);
  validateWkb(point([NaN, 2]), true);
  validateWkb(point([NaN, NaN]), true);
  validateWkb(line([[1, NaN], [2, 3]]), true);
  for (const invalid of [
    point([181, NaN]),
    point([NaN, 91]),
    line([[1, NaN], [181, 0]]),
    point([Infinity, 0]),
    new Uint8Array(),
    Uint8Array.of(2, 0, 0, 0, 1),
    combine(header(1, true), coordinates([1], true)),
    combine(point([1, 2]), Uint8Array.of(0)),
    header(0x80000001, true),
    combine(header(2, true), uint(0xffffffff, true)),
    line([[1, 2]]),
    combine(header(3, true), uint(1, true), uint(0, true)),
    collection(4, [line([[0, 0], [1, 1]])]),
    collection(7, [point([1, 2, 3], 1001)]),
  ]) {
    assert.throws(() => validateWkb(invalid, true), {
      sqlCode: 'INVALID_ARGUMENT',
    });
  }
  const openRing = combine(
    header(3, true), uint(1, true), uint(4, true),
    coordinates([0, 0, 1, 0, 1, 1, 0, 1], true),
  );
  assert.throws(() => validateWkb(openRing, false), /ring is not closed/);
  validateWkb(point([1000, 1000]), false);
  let deep = point([1, 2]);
  for (let i = 0; i < 130; i++) {
    deep = collection(7, [deep]);
  }
  assert.throws(() => validateWkb(deep, false), /nesting is too deep/);
});

test('validates signatures, SRIDs and binary literal input', async () => {
  const sql = new SqlSession();
  for (const query of [
    'SELECT st_geogfromwkb()',
    "SELECT st_geomfromwkb('not binary')",
    `SELECT st_geogfromwkb(X'${pointHex}', 4326)`,
    `SELECT st_geomfromwkb(X'${pointHex}', 999999999)`,
    `SELECT st_setsrid(st_geogfromwkb(X'${pointHex}'), 3857)`,
    `SELECT st_asbinary(st_geomfromwkb(X'${pointHex}'), 'bad')`,
    "SELECT st_srid(X'00')",
    "SELECT X'0g'",
    "SELECT st_geomfromwkb(X'00')",
  ]) {
    await assert.rejects(sql.query(query), {
      sqlCode: /INVALID_ARGUMENT|SYNTAX_ERROR/,
    });
  }
  const original = Buffer.from(pointHex, 'hex');
  const value = geometry(original);
  original[0] = 0;
  assert.deepEqual(value.bytes, bytes(pointHex));
  assert.equal(value.srid, 0);
  assert.equal(geography(bytes(pointHex)).srid, 4326);
});

test('reads and writes typed Iceberg spatial columns with fixed CRS', async () => {
  const fields = [
    { id: 1, name: 'shape', type: 'geometry(EPSG:3857)' },
    { id: 2, name: 'area', type: 'geography(OGC:CRS84, spherical)' },
  ];
  const raw = bytes(pointHex);
  const source = icebergSource({
    schema: { fields },
    async *scanColumns({ columns }) {
      yield {
        rowCount: 1,
        columns: Object.fromEntries(columns.map((name) => [name, [raw]])),
      };
    },
  });
  const sql = new SqlSession().register('geo', source);
  assert.deepEqual((await sql.query(
    "SELECT st_srid(shape), st_srid(area), hex(st_asbinary(shape, 'XDR')) " +
      'FROM geo',
  )).rows, [[3857, 4326, bigPointHex]]);
  const shape = convertIcebergField('shape', fields[0]?.type ?? '', raw);
  assert.deepEqual(shape, geometry(raw, 3857));
  assert.deepEqual(writeValue(shape, fields[0] ?? {
    name: 'shape', type: 'geometry(EPSG:3857)',
  }), raw);
  assert.throws(() => writeValue(geometry(raw), {
    name: 'shape', type: 'geometry(EPSG:3857)',
  }), /does not match/);
  assert.throws(() => convertIcebergField('shape', 'geometry', bytes('00')), {
    sqlCode: 'INVALID_RESPONSE',
  });
  assert.equal(icebergColumn({ name: 'shape', type: 'geometry' }).type,
    'geometry');
  assert.equal(icebergSpatialSrid('geometry'), 4326);
  assert.equal(icebergSpatialSrid('geography(OGC:CRS27, spherical)'), 4267);
  const unspecified = icebergSpatialType('geometry', 0);
  assert.equal(unspecified, 'geometry(srid:0)');
  const localShape = geometry(raw);
  const stored = writeValue(localShape, { name: 'shape', type: unspecified });
  assert.deepEqual(
    convertIcebergField('shape', unspecified, stored), localShape,
  );
  for (const crs of ['IGNF:ATI', 'EPSG:115949', 'projjson:my_crs', '4326']) {
    assert.throws(() => icebergSpatialSrid(`geometry(${crs})`), {
      sqlCode: 'UNSUPPORTED_FEATURE',
    });
  }
});

test('builds fixed spatial Iceberg schemas and infers constant SRIDs', async () => {
  const sql = new SqlSession();
  const result = await sql.query(
    `SELECT st_geomfromwkb(X'${pointHex}') AS shape,
       st_geogfromwkb(X'${pointHex}') AS area,
       st_setsrid(st_geomfromwkb(X'${pointHex}'), 3857) AS projected`,
  );
  assert.deepEqual(result.columns.map((column) => column.icebergType), [
    'geometry(srid:0)', 'geography(OGC:CRS84)', 'geometry(EPSG:3857)',
  ]);
  const statement = parseSql(
    "CREATE TABLE geo (shape GEOMETRY(3857), area GEOGRAPHY(4326)) " +
      "USING ICEBERG TBLPROPERTIES ('format-version'='3')",
  );
  if (statement.type !== 'create-table') {
    throw new Error('Expected CREATE TABLE');
  }
  assert.deepEqual(
    tableDefinition(statement).schema.fields.map((f) => f.type),
    ['geometry(EPSG:3857)', 'geography(OGC:CRS84)'],
  );
  assert.throws(() => tableDefinition({
    ...statement, properties: { 'format-version': '2' },
  }), /format version 3/);
});
