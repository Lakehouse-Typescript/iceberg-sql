import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyMutation } from '../../../src/iceberg/write/row-mutations.ts';
import type {
  IcebergMutationTable,
  NativeMergeOptions,
  NativeRow,
} from '../../../src/iceberg/write/row-mutations.ts';
import { convertIcebergField } from '../../../src/iceberg/scan/read-values.ts';
import { writeValue } from '../../../src/iceberg/write/write-values.ts';
import type {
  IcebergField,
  IcebergNestedType,
} from '../../../src/table-source/source.ts';
import type { MutationRequest } from '../../../src/session/mutation.ts';
import type {
  IcebergPredicate, ScanPredicate,
} from '../../../src/table-source/scan-predicate.ts';
import { binary, date, decimal, time } from '../../../src/values/values.ts';
import type { SqlRow, SqlValue } from '../../../src/values/values.ts';
import { file } from '../../../src/values/values-file.ts';
import { timestamp } from '../../../src/values/timestamp.ts';
import { orderedStruct } from '../../../src/values/struct-order.ts';

const fields: readonly IcebergField[] = [
  { name: '__iceberg_sql_source', type: 'long', required: true },
  { name: 'label', type: 'string' },
];

function field(name: string): IcebergField {
  const result = fields.find((candidate) => candidate.name === name);
  assert(result, `Missing field ${name}`);
  return result;
}

function sql(row: NativeRow): SqlRow {
  return fields.map(({ name, type }) =>
    convertIcebergField(name, type, row[name])
  );
}

function native(name: string, value: SqlValue) {
  return writeValue(value, field(name));
}

function table(): IcebergMutationTable {
  const result: IcebergMutationTable = {
    schema: { fields },
    async *scanColumns() {},
    async countRows() {
      return 1n;
    },
    async append() {
      return result;
    },
  };
  return result;
}

test('applies DELETE and UPDATE predicates through Iceberg operations', async () => {
  const calls: unknown[] = [];
  const target = table();
  target.deleteWhere = async (where, options) => {
    calls.push(['delete', where, options]);
    return target;
  };
  target.updateWhere = async (where, update, options) => {
    calls.push(['update', where, update({
      __iceberg_sql_source: 7n,
      label: 'before',
    }), options]);
    return target;
  };
  const where: ScanPredicate = {
    op: 'eq', column: ['__iceberg_sql_source'], value: 7n,
  };
  const controller = new AbortController();
  await applyMutation(
    target,
    { type: 'delete', where, signal: controller.signal },
    sql,
    native,
    field,
  );
  await applyMutation(target, {
    type: 'update',
    where,
    update: () => ({ label: 'after', __iceberg_sql_source: 8n }),
    columnFiles: true,
    signal: controller.signal,
  }, sql, native, field);

  let scanOptions: unknown;
  let deleteOptions: unknown;
  let deleteCalls = 0;
  let deleted: Array<{ path: string; position: bigint | number }> = [];
  target.scanColumns = async function* (options) {
    scanOptions = options;
    yield {
      rowCount: 2,
      columns: {
        __iceberg_sql_source: [7n, 8n],
        label: ['keep', 'skip'],
        _file: ['data.parquet', 'data.parquet'],
        _pos: [1, 2],
      },
    };
  };
  target.deletePositions = async (positions, options) => {
    deleteCalls++;
    deleted = [...positions];
    deleteOptions = options;
    return target;
  };
  const runtimeDelete: ScanPredicate = {
    op: 'runtime',
    evaluate: (row) => {
      if (!Array.isArray(row)) {
        return false;
      }
      const values: readonly unknown[] = row;
      return values[0] === 7n;
    },
  };
  await applyMutation(target, {
    type: 'delete', where: runtimeDelete, branch: 'feature',
  }, sql, native, field);
  assert.deepEqual(scanOptions, {
    columns: ['__iceberg_sql_source', 'label', '_file', '_pos'],
    signal: undefined,
    ref: 'feature',
  });
  assert.deepEqual(deleted, [{ path: 'data.parquet', position: 1 }]);
  assert.deepEqual(deleteOptions, { signal: undefined, branch: 'feature' });
  await applyMutation(target, {
    type: 'delete',
    where: { op: 'runtime', evaluate: () => false },
  }, sql, native, field);
  assert.equal(deleteCalls, 1);

  let runtimeUpdatePredicate: IcebergPredicate | undefined;
  target.updateWhere = async (where, update, options) => {
    runtimeUpdatePredicate = where;
    calls.push(['runtime-update', update({
      __iceberg_sql_source: 7n,
      label: 'before',
    }), options]);
    return target;
  };
  await applyMutation(target, {
    type: 'update',
    where: {
      op: 'runtime',
      evaluate: (row) => {
        if (!Array.isArray(row)) {
          return false;
        }
        const values: readonly unknown[] = row;
        return values[0] === 7n;
      },
    },
    update: () => ({ label: 'after runtime filter' }),
    branch: 'feature',
  }, sql, native, field);
  const observedPredicate = runtimeUpdatePredicate;
  assert(observedPredicate);
  assert.equal(observedPredicate.op, 'runtime');
  assert.equal(observedPredicate.evaluate({
    __iceberg_sql_source: 7n,
    label: 'before',
  }), true);
  assert.deepEqual(calls, [
    ['delete', where, { signal: controller.signal }],
    ['update', where, { label: 'after', __iceberg_sql_source: 8n }, {
      signal: controller.signal,
      columnFiles: true,
    }],
    ['runtime-update', { label: 'after runtime filter' }, {
      signal: undefined,
      branch: 'feature',
    }],
  ]);
});

test('encodes MERGE source keys and delegates all matched action forms', async () => {
  const target = table();
  const received: NativeRow[] = [];
  let observed: NativeMergeOptions | undefined;
  target.mergeInto = async (rows, options) => {
    observed = options;
    received.push(...await Array.fromAsync(rows));
    return target;
  };
  const request: MutationRequest = {
    type: 'merge',
    keys: [{ column: '__iceberg_sql_source', index: 0, sourceType: 'bigint' }],
    rows: (async function* () {
      yield [5n, 'from source'];
    })(),
    matched: (_target, source) => source[1] === 'skip' ? undefined : ({
      type: 'update', values: { label: source[1] ?? null },
    }),
    bySource: () => ({ type: 'delete' }),
    byTarget: (source) => source[1] === 'skip'
      ? undefined
      : { label: source[1] ?? null },
  };
  await applyMutation(target, request, sql, native, field);

  assert.deepEqual(received, [{
    __iceberg_sql_source: 5n,
    __iceberg_sql_source_: [5n, 'from source'],
  }]);
  assert(observed);
  const mergeOptions = observed;
  assert.deepEqual(mergeOptions.keys, [['__iceberg_sql_source']]);
  assert.equal(mergeOptions.nullKeysMatch, false);
  assert.deepEqual(mergeOptions.whenMatched?.({
    __iceberg_sql_source: 5n,
    label: 'old',
  }, received[0] ?? {}), {
    action: 'update',
    values: { label: 'from source' },
  });
  assert.deepEqual(mergeOptions.whenNotMatchedBySource?.({
    __iceberg_sql_source: 5n,
    label: 'old',
  }), { action: 'delete' });
  assert.deepEqual(mergeOptions.whenNotMatched?.(received[0] ?? {}), {
    label: 'from source',
  });
  const skippedSource = { __iceberg_sql_source_: [5n, 'skip'] };
  assert.equal(mergeOptions.whenMatched?.({
    __iceberg_sql_source: 5n,
    label: 'old',
  }, skippedSource), undefined);
  assert.equal(mergeOptions.whenNotMatched?.(skippedSource), undefined);
  assert.throws(
    () => mergeOptions.whenMatched?.({
      __iceberg_sql_source: 5n,
      label: 'old',
    }, {}),
    { sqlCode: 'INTERNAL_ERROR' },
  );
});

test('handles nullable MERGE keys only when the table advertises support', async () => {
  const target: IcebergMutationTable = {
    ...table(),
    supportsUnmatchedNullMergeKeys: true,
  };
  let input: NativeRow | undefined;
  target.mergeInto = async (rows, options) => {
    input = (await Array.fromAsync(rows))[0];
    assert.equal(options.nullKeysMatch, false);
    return target;
  };
  await applyMutation(target, {
    type: 'merge',
    keys: [{ column: '__iceberg_sql_source', index: 0, sourceType: 'unknown' }],
    rows: (async function* () {
      yield [null, 'unmatched'];
    })(),
  }, sql, native, field);
  assert.deepEqual(input, {
    __iceberg_sql_source: null,
    __iceberg_sql_source_: [null, 'unmatched'],
  });

  const unsupported = table();
  unsupported.mergeInto = async (rows) => {
    await Array.fromAsync(rows);
    return unsupported;
  };
  await assert.rejects(applyMutation(unsupported, {
    type: 'merge',
    keys: [{ column: '__iceberg_sql_source', index: 0, sourceType: 'bigint' }],
    rows: (async function* () {
      yield [null, 'unmatched'];
    })(),
  }, sql, native, field), { sqlCode: 'UNSUPPORTED_FEATURE' });

  const outOfRange: IcebergMutationTable = {
    ...table(),
    supportsUnmatchedNullMergeKeys: true,
  };
  let encodedRows: NativeRow[] = [];
  outOfRange.mergeInto = async (rows) => {
    encodedRows = await Array.fromAsync(rows);
    return outOfRange;
  };
  await applyMutation(outOfRange, {
    type: 'merge',
    keys: [{ column: '__iceberg_sql_source', index: 0, sourceType: 'bigint' }],
    rows: (async function* () {
      yield [9_223_372_036_854_775_808n, 'out of range'];
    })(),
  }, sql, native, field);
  assert.deepEqual(encodedRows, [{
    __iceberg_sql_source: null,
    __iceberg_sql_source_: [9_223_372_036_854_775_808n, 'out of range'],
  }]);

  const unknownType = table();
  let dynamicRows: NativeRow[] = [];
  unknownType.mergeInto = async (rows) => {
    dynamicRows = await Array.fromAsync(rows);
    return unknownType;
  };
  await applyMutation(unknownType, {
    type: 'merge',
    keys: [{ column: '__iceberg_sql_source', index: 0 }],
    rows: (async function* () {
      yield [6n, 'inferred'];
    })(),
  }, sql, native, field);
  assert.deepEqual(dynamicRows, [{
    __iceberg_sql_source: 6n,
    __iceberg_sql_source_: [6n, 'inferred'],
  }]);
});

test('skips MERGE for empty targets found by count or scan', async () => {
  let mergeCalls = 0;
  const merge = async (target: IcebergMutationTable) => {
    target.mergeInto = async (rows) => {
      mergeCalls++;
      await Array.fromAsync(rows);
      return target;
    };
    return target;
  };
  const request: MutationRequest = {
    type: 'merge',
    keys: [{ column: '__iceberg_sql_source', index: 0, sourceType: 'bigint' }],
    rows: (async function* () {
      yield [1n, 'source'];
    })(),
    byTarget: (row) => ({ label: row[1] ?? null }),
  };

  const countedEmpty = await merge(table());
  countedEmpty.countRows = async () => 0n;
  await applyMutation(countedEmpty, request, sql, native, field);
  assert.equal(mergeCalls, 0);

  const scannedEmpty = await merge(table());
  Reflect.deleteProperty(scannedEmpty, 'countRows');
  scannedEmpty.scanColumns = async function* () {
    yield { rowCount: 0, columns: {} };
  };
  await applyMutation(scannedEmpty, request, sql, native, field);
  assert.equal(mergeCalls, 0);

  const scannedWithRows = await merge(table());
  Reflect.deleteProperty(scannedWithRows, 'countRows');
  scannedWithRows.scanColumns = async function* () {
    yield { rowCount: 1, columns: {} };
  };
  await applyMutation(scannedWithRows, request, sql, native, field);
  assert.equal(mergeCalls, 1);
});

test('rejects unsupported mutations and inexact MERGE keys before writing', async () => {
  const empty = table();
  const where: ScanPredicate = { op: 'is-null', column: ['label'] };
  const controller = new AbortController();
  const reason = new Error('Cancelled mutation');
  controller.abort(reason);
  await assert.rejects(applyMutation(empty, {
    type: 'delete', where, signal: controller.signal,
  }, sql, native, field), (error) => error === reason);
  await assert.rejects(applyMutation(
    empty,
    { type: 'delete', where },
    sql,
    native,
    field,
  ), { sqlCode: 'UNSUPPORTED_FEATURE' });
  await assert.rejects(applyMutation(empty, {
    type: 'update', where, update: () => ({ label: 'x' }),
  }, sql, native, field), { sqlCode: 'UNSUPPORTED_FEATURE' });
  await assert.rejects(applyMutation(empty, {
    type: 'merge', keys: [], rows: (async function* () {})(),
  }, sql, native, field), { sqlCode: 'UNSUPPORTED_FEATURE' });

  const target = table();
  target.mergeInto = async (rows) => {
    await Array.fromAsync(rows);
    return target;
  };
  await assert.rejects(applyMutation(target, {
    type: 'merge',
    keys: [{ column: '__iceberg_sql_source', index: 0, sourceType: 'string' }],
    rows: (async function* () {
      yield ['not-a-long', 'x'];
    })(),
  }, sql, native, field), /cannot compare string with bigint exactly/);
  await assert.rejects(applyMutation(target, {
    type: 'merge',
    keys: [{ column: 'missing', index: 0, sourceType: 'bigint' }],
    rows: (async function* () {
      yield [1n];
    })(),
  }, sql, native, field), /Missing field missing/);

  const doubleField: IcebergField = { name: 'key', type: 'double' };
  const doubleTarget = table();
  doubleTarget.mergeInto = async (rows) => {
    await Array.fromAsync(rows);
    return doubleTarget;
  };
  await assert.rejects(
    applyMutation(
      doubleTarget,
      {
        type: 'merge',
        keys: [{ column: 'key', index: 0, sourceType: 'double' }],
        rows: (async function* () {
          yield [-0];
        })(),
      },
      sql,
      (_name, value) => writeValue(value, doubleField),
      () => doubleField,
    ),
    {
      sqlCode: 'INVALID_ARGUMENT',
      message: /cannot be represented with exact SQL equality/,
    },
  );
});

function write(type: IcebergField['type'], value: SqlValue, required = false) {
  return writeValue(value, { name: 'value', type, required });
}

test('writes Iceberg scalar, temporal, and extended values', () => {
  assert.equal(write('int', decimal('7.9')), 7);
  assert.equal(write('long', decimal('-8.9')), -8n);
  assert.equal(write('float', 1.1), Math.fround(1.1));
  assert.equal(write('double', decimal('2.5')), 2.5);
  assert.equal(write('date', date('2024-03-04')), date('2024-03-04').day);
  assert.equal(write('time', time(123_456n)), 123_456n);
  assert.equal(write('timestamp', timestamp('2024-03-04T05:06:07.123456')),
    timestamp('2024-03-04T05:06:07.123456').epochNanoseconds / 1000n);
  assert.equal(
    write('timestamp_ns', timestamp('2024-03-04T05:06:07.123456789')),
    timestamp('2024-03-04T05:06:07.123456789').epochNanoseconds);
  assert.equal(write('boolean', true), true);
  assert.equal(write('string', decimal('2.50')), '2.50');
  assert.equal(write('uuid', 'A0B1C2D3'), 'a0b1c2d3');
  assert.equal(write('decimal(6,2)', decimal('1.2')), '1.20');
  const bytes = Uint8Array.of(0, 255);
  assert.equal(write('binary', binary(bytes)), bytes);
  assert.equal(write('fixed[2]', binary(bytes)), bytes);
  assert.deepEqual(write('variant', {
    kind: 'variant', metadata: Uint8Array.of(1), value: Uint8Array.of(2),
  }), { metadata: Uint8Array.of(1), value: Uint8Array.of(2) });
  const attachment = file({
    uri: null,
    offset: null,
    size: null,
    content_type: 'text/plain',
    checksum: null,
    inline: binary(Uint8Array.of(65)),
  });
  assert.deepEqual(write('file', attachment), {
    uri: null,
    offset: null,
    size: null,
    content_type: 'text/plain',
    checksum: null,
    inline: Uint8Array.of(65),
  });
  assert.equal(write('string', null), null);
  assert.throws(
    () => writeValue(null, { name: 'required', type: 'long', required: true }),
    /cannot be NULL/);
  assert.throws(
    () => write('int', '1'),
    /Expected an Iceberg int numeric value/,
  );
  assert.throws(() => write('int', 2 ** 31), /32-bit range/);
  assert.throws(() => write('decimal(2,1)', decimal('123.4')), /precision/);
  assert.throws(
    () => write('timestamp', timestamp('2024-03-04T05:06:07.123456789')),
    { sqlCode: 'NUMERIC_OUT_OF_RANGE' });
  assert.throws(() => write('timestamptz', timestamp('2024-03-04T05:06:07')),
    /Expected an Iceberg timestamptz value/);
});

test('writes nested structs, lists, and maps with Iceberg field names', () => {
  const struct: SqlValue = orderedStruct([
    ['COUNT', 3],
    ['label', 'ok'],
  ]);
  assert.deepEqual(write({
    type: 'struct',
    fields: [
      { name: 'label', type: 'string', required: true },
      { name: 'count', type: 'long', required: true },
      { name: 'optional', type: 'int' },
    ],
  }, struct), { label: 'ok', count: 3n });

  assert.deepEqual(write({
    type: 'list',
    element: 'long',
    'element-required': false,
  }, { kind: 'list', elements: [1, null, 3n] }), [1n, null, 3n]);
  assert.deepEqual(write({
    type: 'map',
    key: 'long',
    value: 'string',
    'value-required': false,
  }, { kind: 'map', entries: [[1, 'one'], [2n, null]] }), [
    [1n, 'one'],
    [2n, null],
  ]);
  assert.deepEqual(write({
    type: 'map', key: 'double', value: 'string',
  }, { kind: 'map', entries: [[-0, 'negative'], [0, 'positive']] }), [
    [-0, 'negative'], [0, 'positive'],
  ]);
});

test('rejects ambiguous nested fields, unknown map keys, and invalid values', () => {
  const structType: IcebergNestedType = {
    type: 'struct',
    fields: [{ name: 'label', type: 'string' }],
  };
  assert.throws(() => write(structType, orderedStruct([
    ['label', 'a'], ['LABEL', 'b'],
  ])), /Ambiguous struct field/);
  assert.throws(() => write(structType, orderedStruct([['other', 'a']])),
    /Unexpected struct field/);
  assert.throws(() => write({
    type: 'struct',
    fields: [
      { name: 'label', type: 'string' },
      { name: 'LABEL', type: 'string' },
    ],
  }, orderedStruct([['label', 'a']])), /Ambiguous target struct field/);
  assert.throws(() => write({
    type: 'struct',
    fields: [{ name: 'label', type: 'string', required: true }],
  }, orderedStruct([['label', null]])), /cannot be NULL/);
  assert.throws(() => write({
    type: 'map', key: 'long', value: 'string',
  }, { kind: 'map', entries: [[1, 'one'], [1n, 'duplicate']] }),
  /map keys must be unique/);
  assert.throws(
    () => write('unknown-type', 1),
    /Expected an Iceberg unknown-type value/,
  );
});
