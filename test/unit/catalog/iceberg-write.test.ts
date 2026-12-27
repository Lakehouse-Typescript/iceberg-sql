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
  type MutationCall =
    | ['delete', IcebergPredicate, unknown]
    | ['update', IcebergPredicate, unknown, unknown]
    | ['runtime-update', unknown, unknown];
  const calls: MutationCall[] = [];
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
  const directRuntimeDelete = calls.at(-1);
  assert(directRuntimeDelete);
  if (directRuntimeDelete[0] !== 'delete') {
    throw new Error('Expected a direct runtime delete call');
  }
  assert.equal(directRuntimeDelete[1].op, 'runtime');
  if (directRuntimeDelete[1].op === 'runtime') {
    assert.equal(directRuntimeDelete[1].evaluate({
      __iceberg_sql_source: 7n,
      label: 'match',
    }), true);
  }

  // A provider without predicate deletes uses the position-delete fallback.
  delete target.deleteWhere;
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
    ['delete', directRuntimeDelete[1], {
      signal: undefined,
      branch: 'feature',
    }],
    ['runtime-update', { label: 'after runtime filter' }, {
      signal: undefined,
      branch: 'feature',
    }],
  ]);

  target.deleteWhere = async (boundWhere, options) => {
    calls.push(['delete', boundWhere, options]);
    return target;
  };
  const boundDeleteIndex = calls.length;
  await applyMutation(target, {
    type: 'delete',
    where,
    whereAfterBind: () => where,
  }, sql, native, field);
  assert.deepEqual(calls[boundDeleteIndex], [
    'delete', where, { signal: undefined },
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
    keys: [{
      column: '__iceberg_sql_source',
      evaluate: (row) => row[0] ?? null,
      sourceType: 'bigint',
      nullsMatch: false,
    }],
    onMatch: (target, source) => target[0] === source[0],
    targetFilter: { op: 'gt', column: ['__iceberg_sql_source'], value: 0n },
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
    __iceberg_sql_source_: {
      values: [5n, 'from source'], matchable: true,
    },
  }]);
  assert(observed);
  const mergeOptions = observed;
  assert.deepEqual(mergeOptions.keys, [['__iceberg_sql_source']]);
  assert.deepEqual(mergeOptions.nullKeysMatch, [false]);
  assert.equal(mergeOptions.onMatch?.({
    __iceberg_sql_source: 5n, label: 'old',
  }, received[0] ?? {}), true);
  assert.deepEqual(mergeOptions.targetFilter, {
    op: 'gt', column: ['__iceberg_sql_source'], value: 0n,
  });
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
  const skippedSource = {
    __iceberg_sql_source_: { values: [5n, 'skip'], matchable: true },
  };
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

  const unconditionalDelete = table();
  let deleteOptions: NativeMergeOptions | undefined;
  unconditionalDelete.mergeInto = async (_rows, options) => {
    deleteOptions = options;
    return unconditionalDelete;
  };
  await applyMutation(unconditionalDelete, {
    type: 'merge',
    keys: [{
      column: '__iceberg_sql_source',
      evaluate: (row) => row[0] ?? null,
      sourceType: 'bigint',
      nullsMatch: false,
    }],
    onMatch: () => true,
    rows: (async function* () {})(),
  }, sql, native, field);
  assert.equal(
    deleteOptions !== undefined &&
      'whenMatchedIsUnconditionalDelete' in deleteOptions,
    false,
  );

  const numericPromotion = table();
  let promotedRows: NativeRow[] = [];
  numericPromotion.mergeInto = async (rows) => {
    promotedRows = await Array.fromAsync(rows);
    return numericPromotion;
  };
  await applyMutation(numericPromotion, {
    type: 'merge',
    keys: [{
      column: '__iceberg_sql_source',
      evaluate: (row) => row[0] ?? null,
      sourceType: 'integer',
      nullsMatch: false,
    }],
    rows: (async function* () {
      yield [5];
    })(),
  }, sql, native, field);
  assert.deepEqual(promotedRows, [{
    __iceberg_sql_source: 5n,
    __iceberg_sql_source_: { values: [5], matchable: true },
  }]);

  const nonExactNumeric = table();
  let stagedFractionalRows: NativeRow[] = [];
  nonExactNumeric.mergeInto = async (rows) => {
    stagedFractionalRows = await Array.fromAsync(rows);
    return nonExactNumeric;
  };
  await applyMutation(nonExactNumeric, {
    type: 'merge',
    keys: [{
      column: '__iceberg_sql_source',
      evaluate: (row) => row[0] ?? null,
      sourceType: 'decimal',
      nullsMatch: true,
    }],
    rows: (async function* () {
      yield [decimal(150n, 2), 'fractional key'];
    })(),
    byTarget: (row) => ({ label: row[1] ?? null }),
  }, sql, native, field);
  assert.deepEqual(stagedFractionalRows, [{
    __iceberg_sql_source: 1n,
    __iceberg_sql_source_: {
      values: [decimal(150n, 2), 'fractional key'],
      matchable: false,
    },
  }]);
});

test('uses the native MERGE contract for unmatched nullable keys', async () => {
  const target = table();
  let input: NativeRow | undefined;
  target.mergeInto = async (rows, options) => {
    input = (await Array.fromAsync(rows))[0];
    assert.deepEqual(options.nullKeysMatch, [false]);
    return target;
  };
  await applyMutation(target, {
    type: 'merge',
    keys: [{
      column: '__iceberg_sql_source',
      evaluate: (row) => row[0] ?? null,
      sourceType: 'unknown',
      nullsMatch: false,
    }],
    rows: (async function* () {
      yield [null, 'unmatched'];
    })(),
  }, sql, native, field);
  assert.deepEqual(input, {
    __iceberg_sql_source: null,
    __iceberg_sql_source_: {
      values: [null, 'unmatched'], matchable: true,
    },
  });

  const unsupported: IcebergMutationTable = {
    ...table(),
    supportsUnmatchedNullMergeKeys: false,
  };
  unsupported.mergeInto = async (rows) => {
    await Array.fromAsync(rows);
    return unsupported;
  };
  await assert.rejects(applyMutation(unsupported, {
    type: 'merge',
    keys: [{
      column: '__iceberg_sql_source',
      evaluate: (row) => row[0] ?? null,
      sourceType: 'bigint',
      nullsMatch: false,
    }],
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
    keys: [{
      column: '__iceberg_sql_source',
      evaluate: (row) => row[0] ?? null,
      sourceType: 'bigint',
      nullsMatch: false,
    }],
    rows: (async function* () {
      yield [9_223_372_036_854_775_808n, 'out of range'];
    })(),
  }, sql, native, field);
  assert.deepEqual(encodedRows, [{
    __iceberg_sql_source: null,
    __iceberg_sql_source_: {
      values: [9_223_372_036_854_775_808n, 'out of range'],
      matchable: false,
    },
  }]);

  const unknownType = table();
  let dynamicRows: NativeRow[] = [];
  unknownType.mergeInto = async (rows) => {
    dynamicRows = await Array.fromAsync(rows);
    return unknownType;
  };
  await applyMutation(unknownType, {
    type: 'merge',
    keys: [{
      column: '__iceberg_sql_source', evaluate: (row) => row[0] ?? null,
      sourceType: 'unknown', nullsMatch: false,
    }],
    rows: (async function* () {
      yield [6n, 'inferred'];
    })(),
  }, sql, native, field);
  assert.deepEqual(dynamicRows, [{
    __iceberg_sql_source: 6n,
    __iceberg_sql_source_: { values: [6n, 'inferred'], matchable: true },
  }]);
});

test('routes MERGE through native validation without target preflight', async () => {
  let mergeCalls = 0;
  let scanCalls = 0;
  const merge = (target: IcebergMutationTable) => {
    target.mergeInto = async (rows, options) => {
      mergeCalls++;
      const inputs = await Array.fromAsync(rows);
      assert.equal(options.sourceMatchable?.(inputs[0] ?? {}), true);
      return target;
    };
    return target;
  };
  const request = (): MutationRequest => ({
    type: 'merge',
    keys: [{
      column: '__iceberg_sql_source',
      evaluate: (row) => row[0] ?? null,
      sourceType: 'bigint',
      nullsMatch: false,
    }],
    rows: (async function* () {
      yield [1n, 'source'];
    })(),
    byTarget: (row) => ({ label: row[1] ?? null }),
  });
  let appendCalls = 0;
  const append = (target: IcebergMutationTable) => {
    target.append = async () => {
      appendCalls++;
      return target;
    };
    return target;
  };

  const countedEmpty = append(merge(table()));
  countedEmpty.countRows = async () => {
    throw new Error('MERGE must not count rows before native validation');
  };
  await applyMutation(countedEmpty, request(), sql, native, field);
  assert.equal(mergeCalls, 1);

  const scannedEmpty = append(merge(table()));
  Reflect.deleteProperty(scannedEmpty, 'countRows');
  scannedEmpty.scanColumns = () => {
    scanCalls++;
    throw new Error('MERGE must not scan before native validation');
  };
  await applyMutation(scannedEmpty, request(), sql, native, field);
  assert.equal(mergeCalls, 2);
  assert.equal(scanCalls, 0);

  const emptyWithoutInsert = append(merge(table()));
  const withoutTargetAction = request();
  Reflect.deleteProperty(withoutTargetAction, 'byTarget');
  await applyMutation(
    emptyWithoutInsert,
    withoutTargetAction,
    sql,
    native,
    field,
  );
  assert.equal(mergeCalls, 3);
  assert.equal(appendCalls, 0);
});

test('passes duplicate unmatched MERGE keys to Iceberg for target-aware validation', async () => {
  const keyCases: readonly {
    values: readonly [SqlValue, SqlValue];
    sourceType: 'bigint' | 'decimal';
  }[] = [
    { values: [5n, 5n], sourceType: 'bigint' },
    { values: [decimal('1.00'), decimal('1.0')], sourceType: 'decimal' },
  ];
  for (const { values, sourceType } of keyCases) {
    const target = table();
    let mergeCalls = 0;
    let received: NativeRow[] = [];
    target.mergeInto = async (rows) => {
      mergeCalls++;
      received = await Array.fromAsync(rows);
      return target;
    };
    await applyMutation(target, {
      type: 'merge',
      keys: [{
      column: '__iceberg_sql_source',
      evaluate: (row) => row[0] ?? null,
      sourceType,
        nullsMatch: false,
      }],
      rows: (async function* () {
        yield [values[0]];
        yield [values[1]];
      })(),
    }, sql, native, field);
    assert.equal(mergeCalls, 1);
    assert.equal(received.length, 2);
  }

  const unmatchedNulls = {
    ...table(), supportsUnmatchedNullMergeKeys: true,
  } satisfies IcebergMutationTable;
  unmatchedNulls.mergeInto = async (rows) => {
    await Array.fromAsync(rows);
    return unmatchedNulls;
  };
  await applyMutation(unmatchedNulls, {
    type: 'merge',
    keys: [{
      column: '__iceberg_sql_source',
      evaluate: (row) => row[0] ?? null,
      sourceType: 'bigint',
      nullsMatch: false,
    }],
    rows: (async function* () {
      yield [null];
      yield [null];
    })(),
  }, sql, native, field);
});

test('refuses to treat a user column as position-delete metadata', async () => {
  for (const name of ['_file', '_pos']) {
    const target: IcebergMutationTable = {
      ...table(),
      schema: { fields: [...fields, { name, type: 'long' }] },
    };
    target.scanColumns = () => assert.fail('Position metadata is shadowed');
    target.deletePositions = () => assert.fail('Must preserve all rows');
    await assert.rejects(applyMutation(target, {
      type: 'delete',
      where: { op: 'runtime', evaluate: () => true },
      prepare: async () => {},
    }, sql, native, field, fields), {
      sqlCode: 'UNSUPPORTED_FEATURE',
    });
  }
});

test('checks row mutation callbacks, invalid positions, and in-flight cancellation', async () => {
  const where: ScanPredicate = {
    op: 'runtime', evaluate: () => true,
  };
  const target = table();
  let bindCalls = 0;
  let prepareCalls = 0;
  let deleted: unknown;
  let rowsAffected: bigint | undefined;
  target.scanColumns = async function* () {
    yield {
      rowCount: 1,
      columns: {
        __iceberg_sql_source: [1n],
        label: ['row'],
        _file: ['data.parquet'],
        _pos: [1n],
      },
    };
  };
  target.deletePositions = async (positions) => {
    deleted = [...positions];
    return target;
  };
  await applyMutation(target, {
    type: 'delete',
    where,
    bind: async (signal) => {
      bindCalls++;
      assert.equal(signal, undefined);
    },
    prepare: async () => {
      prepareCalls++;
    },
  }, sql, native, field, fields, (count) => {
    rowsAffected = count;
  });
  assert.equal(bindCalls, 1);
  assert.equal(prepareCalls, 1);
  assert.equal(rowsAffected, 1n);
  assert.deepEqual(deleted, [{ path: 'data.parquet', position: 1n }]);

  const invalidOffset = table();
  invalidOffset.scanColumns = async function* () {
    yield {
      rowCount: 1,
      columns: {
        __iceberg_sql_source: [1n],
        label: ['row'],
        _file: ['data.parquet'],
        _pos: ['first'],
      },
    };
  };
  invalidOffset.deletePositions = async () => invalidOffset;
  await assert.rejects(applyMutation(invalidOffset, {
    type: 'delete', where,
  }, sql, native, field), {
    sqlCode: 'INVALID_RESPONSE',
    message: /invalid row position/,
  });

  const abortScan = table();
  const scanController = new AbortController();
  const scanReason = new Error('Cancel scanned delete');
  abortScan.scanColumns = async function* () {
    scanController.abort(scanReason);
    yield {
      rowCount: 1,
      columns: {
        __iceberg_sql_source: [1n],
        label: ['row'],
        _file: ['data.parquet'],
        _pos: [1],
      },
    };
  };
  abortScan.deletePositions = async () => abortScan;
  await assert.rejects(applyMutation(abortScan, {
    type: 'delete', where, signal: scanController.signal,
  }, sql, native, field), (error) => error === scanReason);

  const abortMerge = table();
  const mergeController = new AbortController();
  const mergeReason = new Error('Cancel streamed merge');
  abortMerge.mergeInto = async (rows) => {
    await Array.fromAsync(rows);
    return abortMerge;
  };
  await assert.rejects(applyMutation(abortMerge, {
    type: 'merge',
    keys: [{
      column: '__iceberg_sql_source',
      evaluate: (row) => row[0] ?? null,
      sourceType: 'bigint',
      nullsMatch: false,
    }],
    rows: (async function* () {
      mergeController.abort(mergeReason);
      yield [1n];
    })(),
    signal: mergeController.signal,
  }, sql, native, field), (error) => error === mergeReason);

  const abortAppend = table();
  const appendController = new AbortController();
  const appendReason = new Error('Cancel streamed append');
  abortAppend.countRows = async () => 0n;
  abortAppend.mergeInto = async (rows) => {
    await Array.fromAsync(rows);
    return abortAppend;
  };
  abortAppend.append = async (rows) => {
    await Array.fromAsync(rows);
    return abortAppend;
  };
  await assert.rejects(applyMutation(abortAppend, {
    type: 'merge',
    keys: [{
      column: '__iceberg_sql_source',
      evaluate: (row) => row[0] ?? null,
      sourceType: 'bigint',
      nullsMatch: false,
    }],
    rows: (async function* () {
      appendController.abort(appendReason);
      yield [1n];
    })(),
    byTarget: () => ({ label: 'inserted' }),
    signal: appendController.signal,
  }, sql, native, field), (error) => error === appendReason);

  const schemaLess = table();
  Reflect.deleteProperty(schemaLess, 'schema');
  schemaLess.updateWhere = async () => schemaLess;
  await applyMutation(schemaLess, {
    type: 'update',
    where: { op: 'is-null', column: ['label'] },
    update: () => ({}),
  }, sql, native, field);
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
  const runtimeWhere: ScanPredicate = {
    op: 'runtime', evaluate: () => true,
  };
  await assert.rejects(applyMutation(empty, {
    type: 'delete', where: runtimeWhere,
  }, sql, native, field), {
    sqlCode: 'UNSUPPORTED_FEATURE',
    message: /DELETE filters that require row evaluation/,
  });
  await assert.rejects(applyMutation(
    empty,
    { type: 'delete', where },
    sql,
    native,
    field,
  ), { sqlCode: 'UNSUPPORTED_FEATURE' });

  const invalidPosition = table();
  invalidPosition.scanColumns = async function* () {
    yield {
      rowCount: 1,
      columns: {
        __iceberg_sql_source: [1n],
        label: ['row'],
        _file: [null],
        _pos: [0],
      },
    };
  };
  invalidPosition.deletePositions = async () => invalidPosition;
  await assert.rejects(applyMutation(invalidPosition, {
    type: 'delete', where: runtimeWhere,
  }, sql, native, field), {
    sqlCode: 'INVALID_RESPONSE',
    message: /invalid row position/,
  });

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
    keys: [{
      column: '__iceberg_sql_source',
      evaluate: (row) => row[0] ?? null,
      sourceType: 'string',
      nullsMatch: false,
    }],
    rows: (async function* () {
      yield ['not-a-long', 'x'];
    })(),
  }, sql, native, field), /cannot compare string with bigint exactly/);
  await assert.rejects(applyMutation(target, {
    type: 'merge',
    keys: [{
      column: 'missing',
      evaluate: (row) => row[0] ?? null,
      sourceType: 'bigint',
      nullsMatch: false,
    }],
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
        keys: [{
          column: 'key',
          evaluate: (row) => row[0] ?? null,
          sourceType: 'double',
          nullsMatch: false,
        }],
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

  const stringField: IcebergField = { name: 'key', type: 'string' };
  const invalidNativeKey = table();
  invalidNativeKey.mergeInto = async (rows) => {
    await Array.fromAsync(rows);
    return invalidNativeKey;
  };
  await assert.rejects(
    applyMutation(
      invalidNativeKey,
      {
        type: 'merge',
        keys: [{
          column: 'key',
          evaluate: (row) => row[0] ?? null,
          sourceType: 'string',
          nullsMatch: false,
        }],
        rows: (async function* () {
          yield ['original'];
        })(),
      },
      sql,
      (_name, _value) => 'different',
      () => stringField,
    ),
    {
      sqlCode: 'INVALID_ARGUMENT',
      message: /cannot be represented with exact SQL equality/,
    },
  );
  await assert.rejects(
    applyMutation(
      invalidNativeKey,
      {
        type: 'merge',
        keys: [{
          column: 'key',
          evaluate: (row) => row[0] ?? null,
          sourceType: 'string',
          nullsMatch: false,
        }],
        rows: (async function* () {
          yield ['original'];
        })(),
      },
      sql,
      () => {
        throw new Error('native key writer failed');
      },
      () => stringField,
    ),
    /native key writer failed/,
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

test('writes FLOAT and DOUBLE values to Iceberg strings with their SQL text', () => {
  const target: IcebergField = { name: 'value', type: 'string' };
  const value = 1.23456789;
  assert.equal(writeValue(value, target, 'double', 'float'), '1.2345679');
  assert.equal(writeValue(value, target, 'double', 'double'), '1.23456789');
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

test('MERGE opts into signed-zero equality while preserving the source payload', async () => {
  const types: IcebergField['type'][] = ['float', 'double'];
  for (const type of types) {
    const key: IcebergField = { name: 'key', type };
    const target: IcebergMutationTable = {
      ...table(),
      supportsEqualSignedZeroMergeKeys: true,
      async mergeInto(rows, options) {
        assert.equal(options.equalSignedZeros, true);
        const inputs = await Array.fromAsync(rows);
        assert.deepEqual(inputs.map((row) => row.key), [-0, 0]);
        assert.deepEqual(inputs.map((row) => options.sourceMatchable?.(row)),
          [true, true]);
        return target;
      },
    };
    await applyMutation(target, {
      type: 'merge',
      keys: [{
        column: 'key', evaluate: (row) => row[0] ?? null,
        sourceType: 'double', nullsMatch: false,
      }],
      rows: (async function* () {
        yield [-0];
        yield [0];
      })(),
    }, sql, (_name, value) => writeValue(value, key), () => key);
  }
});
