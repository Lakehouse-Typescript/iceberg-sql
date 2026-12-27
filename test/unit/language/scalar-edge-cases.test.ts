import assert from 'node:assert/strict';
import { test } from 'node:test';
import { concatCall, scalarCall } from '../../../src/expression/scalar.ts';
import {
  bindTryCast,
  cast,
  castType,
  validateCastTarget,
} from '../../../src/expression/expression-cast.ts';
import {
  fromJsonValue,
  getJsonObject,
  getJsonPath,
  parseJsonSchema,
  parseJsonType,
  stringifyJsonDocument,
  toJson,
} from '../../../src/expression/json-support.ts';
import type { ParsedJsonSchema } from '../../../src/expression/json-support.ts';
import {
  jsonFunctionFieldType,
  jsonFunctionType,
} from '../../../src/expression/json-scalar.ts';
import type { ScalarCall } from '../../../src/expression/scalar-signature.ts';
import type {
  SqlType,
  SqlValue,
  SqlVariant,
} from '../../../src/values/values.ts';
import type { IcebergFieldType } from '../../../src/table-source/source.ts';
import {
  binary,
  date,
  decimal,
  isList,
  isStruct,
  time,
} from '../../../src/values/values.ts';
import {
  interval,
  makeCalendarInterval,
} from '../../../src/values/interval.ts';
import { orderedStruct } from '../../../src/values/struct-order.ts';
import { timestamp } from '../../../src/values/timestamp.ts';
import {
  compileExpression,
} from '../../../src/expression/expression.ts';
import type { ExpressionContext } from '../../../src/expression/expression.ts';
import { inferDecimalType } from
  '../../../src/expression/expression-decimal-types.ts';
import { parseSql } from '../../../src/parser/parse.ts';
import {
  decodeVariantValue,
  encodeJsonVariant,
  jsonDecimalParts,
  parseJsonDocument,
  parseJsonPath,
  variantAtPath,
} from '../../../src/values/variant.ts';

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSqlVariant(value: unknown): value is SqlVariant {
  return isJsonRecord(value) && value.kind === 'variant' &&
    value.metadata instanceof Uint8Array && value.value instanceof Uint8Array;
}

function call(
  name: string,
  types: readonly SqlType[],
  literalArguments?: readonly (string | undefined)[],
): ScalarCall {
  const result = scalarCall(
    name, types, undefined, undefined, literalArguments,
  );
  if (!result) {
    throw new Error(`No scalar implementation for ${name}`);
  }
  return result;
}

function primitiveVariant(type: number, payload: Uint8Array): SqlVariant {
  const value = new Uint8Array(payload.length + 1);
  value[0] = type << 2;
  value.set(payload, 1);
  return {
    kind: 'variant',
    metadata: encodeJsonVariant('null').metadata,
    value,
  };
}

function signedBytes(width: number, value: bigint): Uint8Array {
  let remaining = BigInt.asUintN(width * 8, value);
  return Uint8Array.from({ length: width }, () => {
    const byte = Number(remaining & 255n);
    remaining >>= 8n;
    return byte;
  });
}

function fixedBytes(
  width: number,
  write: (view: DataView) => void,
): Uint8Array {
  const bytes = new Uint8Array(width);
  write(new DataView(bytes.buffer));
  return bytes;
}

function inferredDecimalType(
  sql: string,
  parameters: SqlValue[] = [],
) {
  const statement = parseSql(`SELECT ${sql}`);
  if (statement.type !== 'select' || !statement.columns[0]) {
    throw new Error('Expected a SELECT expression');
  }
  const context: ExpressionContext = { columns: [], parameters };
  const expression = statement.columns[0].expr;
  return inferDecimalType(
    expression,
    context,
    (constant) => compileExpression(constant, context)([]),
  );
}

test('trims configurable Unicode characters and validates collection calls', () => {
  assert.equal(call('trim', ['string', 'string']).evaluate(['😀x😀', '😀']), 'x');
  assert.equal(call('ltrim', ['string']).evaluate(['  left  ']), 'left  ');
  assert.equal(call('rtrim', ['string']).evaluate(['  right  ']), '  right');
  assert.equal(call('btrim', ['string']).evaluate(['  both  ']), 'both');
  assert.equal(
    call('trim', ['string', 'string']).evaluate(['xyyx', 'xy']),
    '',
  );
  assert.equal(call('lower', ['double']).evaluate([1.25]), '1.25');
  assert.equal(call('length', ['double']).evaluate([1.25]), 4);

  const items: SqlValue = { kind: 'list', elements: [1, null, 'three'] };
  const arrayLength = call('array_length', ['list', 'integer']);
  assert.equal(arrayLength.evaluate([items, 1]), 3);
  assert.equal(arrayLength.evaluate([items, 2]), null);
  assert.equal(arrayLength.evaluate([
    { kind: 'list', elements: [] }, 1,
  ]), null);
  assert.throws(() => arrayLength.evaluate([items]), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.equal(call('cardinality', ['list']).evaluate([items]), 3);
  assert.equal(call('cardinality', ['map']).evaluate([{
    kind: 'map', entries: [['a', 1], ['b', null]],
  }]), 2);
  assert.deepEqual(
    call('concat', ['list', 'list']).evaluate([
      { kind: 'list', elements: [1] },
      { kind: 'list', elements: [2, 3] },
    ]),
    { kind: 'list', elements: [1, 2, 3] },
  );
  assert.throws(() => concatCall(['list', 'string']), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.deepEqual(concatCall(['list', 'unknown']).evaluate([
    { kind: 'list', elements: [1] },
    { kind: 'list', elements: [2] },
  ]), { kind: 'list', elements: [1, 2] });
  assert.throws(() => call('concat', ['list']).evaluate(['not a list']), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.throws(() => concatCall(['map']), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.throws(() => call('array_length', ['list', 'integer']).evaluate([
    { kind: 'map', entries: [] }, 1,
  ]), { sqlCode: 'INVALID_ARGUMENT' });
  assert.throws(() => call('trim', ['integer']), {
    sqlCode: 'INVALID_ARGUMENT',
  });
});

test('truncates timestamps across fixed units, calendar units, dates, and aliases', () => {
  const value = timestamp('2024-05-15T13:14:15.123456789Z');
  const trunc = (format: string, type: SqlType = 'timestamptz') =>
    call('date_trunc', ['string', type]).evaluate([format, value]);
  assert.deepEqual(
    trunc('microsecond'), timestamp('2024-05-15T13:14:15.123456Z'),
  );
  assert.deepEqual(trunc('hour'), timestamp('2024-05-15T13:00:00Z'));
  assert.deepEqual(trunc('dd'), timestamp('2024-05-15T00:00:00Z'));
  assert.deepEqual(trunc('week'), timestamp('2024-05-13T00:00:00Z'));
  assert.deepEqual(trunc('month'), timestamp('2024-05-01T00:00:00Z'));
  assert.deepEqual(trunc('quarter'), timestamp('2024-04-01T00:00:00Z'));
  assert.deepEqual(trunc('yyyy'), timestamp('2024-01-01T00:00:00Z'));
  assert.equal(trunc('not-a-unit'), null);

  assert.deepEqual(
    call('date_trunc', ['string', 'date']).evaluate([
      'month', date('2024-05-15'),
    ]),
    timestamp('2024-05-01T00:00:00'),
  );
  assert.deepEqual(
    call('date_trunc', ['string', 'string']).evaluate([
      'day', '2024-05-15',
    ]),
    timestamp('2024-05-15T00:00:00'),
  );
  assert.throws(() => call('date_trunc', ['integer', 'timestamp']), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.throws(() => call('date_trunc', ['string', 'timestamp']).evaluate([
    1,
    value,
  ]), { sqlCode: 'INVALID_ARGUMENT' });
  assert.throws(
    () => call('date_trunc', ['string', 'timestamp']).evaluate([
      'year', timestamp(10n ** 30n),
    ]),
    { sqlCode: 'NUMERIC_OUT_OF_RANGE' },
  );
  assert.throws(
    () => call('date_trunc', ['string', 'timestamp']).evaluate([]),
    { sqlCode: 'INVALID_ARGUMENT' },
  );
});

test('covers numeric, date, and interval scalar boundaries', () => {
  assert.equal(call('round', ['integer']).evaluate([1.5]), 2);
  assert.equal(call('round', ['bigint']).evaluate([-1.5]), -2);
  assert.equal(call('round', ['bigint']).evaluate([1n]), 1n);
  assert.deepEqual(
    call('round', ['decimal']).evaluate([decimal('1.235')]), decimal('1'),
  );
  const bround = call('bround', ['decimal', 'integer']);
  assert.deepEqual(bround.evaluate([decimal('1.25'), 1]), decimal('1.2'));
  assert.deepEqual(bround.evaluate([decimal('1.35'), 1]), decimal('1.4'));
  assert.deepEqual(bround.evaluate([decimal('1.235'), 3]), decimal('1.235'));
  assert.deepEqual(bround.evaluate([decimal('25'), -1]), decimal('20'));
  assert.equal(
    call('round', ['double']).evaluate([Number.POSITIVE_INFINITY]), Infinity,
  );
  assert.deepEqual(call('abs', ['interval day']).evaluate([
    interval(-5n, 'interval day'),
  ]), interval(5n, 'interval day'));
  assert.equal(call('abs', ['bigint']).evaluate([-5n]), 5n);
  assert.equal(call('abs', ['integer']).evaluate([-5]), 5);
  assert.throws(() => call('abs', ['string']), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.throws(() => call('abs', ['integer']).evaluate([]), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.throws(() => call('abs', ['integer']).evaluate([
    'not numeric',
  ]), { sqlCode: 'INVALID_ARGUMENT' });
  assert.throws(() => call('round', ['integer']).evaluate([]), {
    sqlCode: 'INVALID_ARGUMENT',
  });

  assert.equal(call('greatest', ['integer', 'integer']).evaluate([1, 3]), 3);
  assert.equal(call('least', ['integer', 'integer']).evaluate([null, 2]), 2);
  assert.deepEqual(call('greatest', ['interval day', 'interval day']).evaluate([
    interval(2n, 'interval day'), interval(1n, 'interval day'),
  ]), interval(2n, 'interval day'));
  assert.throws(() => call('greatest', ['map', 'map']), {
    sqlCode: 'INVALID_ARGUMENT',
  });

  const unixMicros = call('unix_micros', ['timestamptz']);
  assert.throws(() => unixMicros.evaluate([]), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.equal(unixMicros.evaluate([
    timestamp('1969-12-31T23:59:59.999999999Z'),
  ]), -1n);
  assert.equal(unixMicros.evaluate([
    timestamp('1970-01-01T00:00:00.000001Z'),
  ]), 1n);

  const floor = call('floor', ['decimal']);
  const ceil = call('ceil', ['decimal']);
  assert.deepEqual(floor.evaluate([decimal('1.2')]), decimal('1'));
  assert.deepEqual(floor.evaluate([decimal('-1.2')]), decimal('-2'));
  assert.deepEqual(ceil.evaluate([decimal('1.2')]), decimal('2'));
  assert.deepEqual(ceil.evaluate([decimal('-1.2')]), decimal('-1'));
  assert.equal(call('floor', ['double']).evaluate([Number.NaN]), 0n);
  assert.equal(
    call('ceil', ['double']).evaluate([Infinity]),
    9_223_372_036_854_775_807n,
  );
  assert.equal(
    call('floor', ['double']).evaluate([-Infinity]),
    -9_223_372_036_854_775_808n,
  );

  const floorScale = call('floor', ['decimal', 'integer']);
  const ceilScale = call('ceiling', ['decimal', 'integer']);
  assert.deepEqual(
    floorScale.evaluate([decimal('123.45'), 2]), decimal('123.45'),
  );
  assert.deepEqual(
    floorScale.evaluate([decimal('123.45'), -1]), decimal('120'),
  );
  assert.deepEqual(
    ceilScale.evaluate([decimal('-123.45'), -1]), decimal('-120'),
  );
  assert.deepEqual(floorScale.evaluate([decimal('1.2'), -100]), decimal(0n));
  assert.throws(
    () => floorScale.evaluate([decimal('-1.2'), -100]),
    { sqlCode: 'NUMERIC_OUT_OF_RANGE' },
  );
  assert.throws(
    () => ceilScale.evaluate([decimal('1.2'), -100]),
    { sqlCode: 'NUMERIC_OUT_OF_RANGE' },
  );
  assert.deepEqual(
    floorScale.evaluate([decimal('-123.45'), 1]), decimal('-123.5'),
  );
  assert.deepEqual(
    ceilScale.evaluate([decimal('123.45'), 1]), decimal('123.5'),
  );
  assert.deepEqual(ceilScale.evaluate([decimal('-1.2'), -100]), decimal(0n));

  const modulo = call('pmod', ['integer', 'integer']);
  const moduloCases: readonly (readonly [number, number, number])[] = [
    [-7, 3, 2],
    [-7, -3, -1],
    [7, 3, 1],
  ];
  for (const [left, right, expected] of moduloCases) {
    assert.equal(modulo.evaluate([left, right]), expected);
  }
  const divide = call('try_divide', ['integer', 'integer']);
  assert.equal(divide.evaluate([6, 2]), 3);
  assert.equal(divide.evaluate([6, 0]), null);
  assert.equal(
    call('try_divide', ['integer', 'decimal']).evaluate([1, decimal(0n)]),
    null,
  );

  assert.equal(call('pow', ['integer', 'integer']).evaluate([2, 3]), 8);
  assert.equal(call('power', ['double', 'double']).evaluate([2, 3]), 8);
  assert.deepEqual(call('date_add', ['date', 'integer']).evaluate([
    date('2024-02-28'), 1,
  ]), date('2024-02-29'));
  assert.deepEqual(call('date_sub', ['timestamp', 'integer']).evaluate([
    timestamp('2024-03-01T12:00:00Z'), 1,
  ]), date('2024-02-29'));
  assert.deepEqual(call('add_months', ['date', 'integer']).evaluate([
    date('2024-01-31'), 1,
  ]), date('2024-02-29'));
  assert.deepEqual(call('dateadd', ['string', 'string']).evaluate([
    '2024-02-28', '1',
  ]), date('2024-02-29'));
  assert.equal(call('datediff', ['date', 'date']).evaluate([
    date('2024-03-01'), date('2024-02-28'),
  ]), 2);
  assert.equal(call('date_diff', ['string', 'timestamp']).evaluate([
    '2024-03-01', timestamp('2024-02-28T12:00:00Z'),
  ]), 2);
});

test('covers scalar rounding, text, collection, and absolute-value branches', () => {
  const bround = call('bround', ['decimal', 'integer']);
  assert.deepEqual(bround.evaluate([decimal('-1.25'), 1]), decimal('-1.2'));
  assert.deepEqual(bround.evaluate([decimal('-1.35'), 1]), decimal('-1.4'));
  assert.deepEqual(
    call('date_trunc', ['string', 'string']).evaluate([
      'day', '2024-05-15T11:30:00',
    ]),
    timestamp('2024-05-15T00:00:00'),
  );
  assert.equal(call('lower', ['integer']).evaluate([123]), '123');
  assert.equal(call('upper', ['string']).evaluate(['mixed']), 'MIXED');
  const lowerFloat = scalarCall('lower', ['double'], undefined, [true]);
  assert.ok(lowerFloat);
  assert.equal(lowerFloat.evaluate([1.23456789]), '1.2345679');
  const trimWithFloatFlags = scalarCall(
    'trim', ['string', 'string'], undefined, [true, true],
  );
  assert.ok(trimWithFloatFlags);
  assert.equal(trimWithFloatFlags.evaluate(['xxtextxx', 'x']), 'text');
  assert.equal(
    concatCall(['double'], 100, [true]).evaluate([1.23456789]),
    '1.2345679',
  );

  const list: SqlValue = { kind: 'list', elements: [1, 2] };
  const missingCollectionType = new Array<SqlType>(2);
  missingCollectionType[1] = 'integer';
  assert.equal(
    call('array_length', missingCollectionType).evaluate([list, 1]),
    2,
  );
  const missingDimensionType: SqlType[] = ['list'];
  missingDimensionType.length = 2;
  assert.equal(
    call('array_length', missingDimensionType).evaluate([list, 1]),
    2,
  );

  assert.deepEqual(call('abs', ['interval day']).evaluate([
    interval(5n, 'interval day'),
  ]), interval(5n, 'interval day'));
  assert.deepEqual(
    call('abs', ['decimal']).evaluate([decimal('-1.25')]),
    decimal('1.25'),
  );
  assert.deepEqual(
    call('abs', ['decimal']).evaluate([decimal('1.25')]),
    decimal('1.25'),
  );
  assert.equal(call('abs', ['bigint']).evaluate([5n]), 5n);
  assert.equal(call('abs', ['double']).evaluate([-1.25]), 1.25);
  assert.throws(
    () => call('abs', ['interval day']).evaluate([
      makeCalendarInterval(1n, 0n, 0n),
    ]),
    {
      sqlCode: 'INVALID_ARGUMENT',
      message: 'ABS does not support calendar_interval',
    },
  );
});

test('infers decimal shapes through literals, parameters, calls, and cases', () => {
  for (const sql of [
    '1', '1.25', '-1', 'CAST(1 AS DECIMAL(8, 2))',
    '1 + 2.5', '-(1)', '+(1)', '-(1.25)', 'abs(-1.25)', 'nullif(1.25, 0)',
    'greatest(1, 2.5)', 'least(NULL, 2.5)',
    'coalesce(NULL, 1.25)',
    'coalesce(-(1), 2.5)', 'coalesce(+(1), 2.5)',
    'coalesce(1.5, 2)', 'coalesce(1.5, -2)',
    'CASE WHEN true THEN 1 ELSE 2.5 END',
    'pmod(5.5, 2)', 'try_divide(5.5, 2)',
    'round(1.25)', 'round(1.25, 1)',
    'floor(1.25)', 'floor(12)', 'floor(12, 1)',
    'floor(CAST(1.25 AS FLOAT), 1)',
    'ceiling(CAST(1.25 AS DOUBLE), 1)', "floor('x', 1)",
    'sum(1.25)', 'sum(1)', 'avg(1.25)',
    'min(1.25)', 'EXTRACT(SECOND FROM TIMESTAMP \'2024-01-01 00:00:00\')',
    'lag(1.25) OVER (ORDER BY 1)',
    'lead(1.25, 1, 2.5) OVER (ORDER BY 1)',
    'nth_value(1.25, 1) OVER (ORDER BY 1)',
    '+1',
  ]) {
    assert(inferredDecimalType(sql), sql);
  }

  assert(inferredDecimalType('$1', [decimal('1.25')]));
  assert(inferredDecimalType('$1', [1]));
  assert(inferredDecimalType('$1', [1n]));
  assert.equal(inferredDecimalType('$1', ['text']), undefined);
  assert.equal(inferredDecimalType("CAST(1 AS STRING)"), undefined);
  assert.equal(inferredDecimalType('EXTRACT(MONTH FROM DATE \'2024-01-01\')')
    ?.scale, 0);
  assert(inferredDecimalType('round(1, NULL)'));
  assert.equal(inferredDecimalType('round(NULL, NULL)'), undefined);
  assert.equal(inferredDecimalType('round(NULL, 1)'), undefined);
  assert.equal(inferredDecimalType('NULL + 1.25'), undefined);
  assert.equal(inferredDecimalType('1 = 1'), undefined);
  assert.equal(inferredDecimalType('NOT 1.25'), undefined);
  assert.equal(inferredDecimalType('pmod(NULL, 1.25)'), undefined);
  assert.equal(inferredDecimalType('try_divide(1.25, NULL)'), undefined);
  assert.equal(inferredDecimalType('unknown_function()'), undefined);
  assert.equal(
    inferredDecimalType("EXTRACT(SECOND FROM INTERVAL '1' DAY)")?.scale,
    6,
  );
  assert.equal(inferredDecimalType('CASE WHEN true THEN \'x\' END'), undefined);
  assert.equal(inferredDecimalType("greatest(1, 'x')"), undefined);

  const reference = parseSql('SELECT amount');
  assert.equal(reference.type, 'select');
  if (reference.type !== 'select' || !reference.columns[0]) {
    throw new Error('Expected a decimal reference');
  }
  const amount = reference.columns[0].expr;
  const referenceContext: ExpressionContext = {
    columns: [{ name: 'amount', type: 'decimal', icebergType: 'decimal(9,2)' }],
    parameters: [],
  };
  assert.deepEqual(
    inferDecimalType(amount, referenceContext, () => null),
    { precision: 9, scale: 2 },
  );
  assert.equal(inferDecimalType(amount, {
    ...referenceContext,
    referenceTypes: new Map([[amount, 'decimal']]),
  }, () => null), undefined);
  assert.deepEqual(inferDecimalType(amount, {
    ...referenceContext,
    referenceTypes: new Map([[amount, 'decimal']]),
    referenceFieldTypes: new Map([[amount, 'decimal(12,3)']]),
  }, () => null), { precision: 12, scale: 3 });

  const dynamicScale = parseSql('SELECT round(1.25, amount)');
  assert.equal(dynamicScale.type, 'select');
  if (dynamicScale.type !== 'select' || !dynamicScale.columns[0]) {
    throw new Error('Expected a dynamic scale expression');
  }
  assert.throws(() => inferDecimalType(
    dynamicScale.columns[0]?.expr ?? (() => {
      throw new Error('Expected a dynamic scale expression');
    })(),
    referenceContext,
    () => null,
  ), { sqlCode: 'INVALID_ARGUMENT' });
});

test('covers TRY_CAST recovery and numeric timestamp conversion boundaries', () => {
  assert.equal(castType('interval day'), 'interval day');
  assert.equal(castType('not_a_type'), 'unknown');
  assert.throws(() => validateCastTarget('uuid'), {
    sqlCode: 'UNSUPPORTED_FEATURE',
  });
  assert.equal(bindTryCast({ name: 'integer' }, 'unknown')('bad'), null);
  assert.equal(bindTryCast({ name: 'date' }, 'string')('not-a-date'), null);
  assert.equal(
    bindTryCast({ name: 'decimal', modifiers: [2, 0] }, 'integer')(123),
    null,
  );
  const unexpected = new Error('unexpected cast failure');
  const hostileType = new Proxy({}, {
    get() {
      throw unexpected;
    },
  });
  assert.throws(
    () => bindTryCast({ name: 'text' }, 'integer', hostileType)(1),
    (error: unknown) => error === unexpected,
  );

  assert.deepEqual(
    cast({ name: 'timestamp' }, false, 'boolean'), timestamp(0n),
  );
  assert.deepEqual(
    cast({ name: 'timestamp' }, 2n, 'bigint'),
    timestamp(2_000_000_000n),
  );
  assert.deepEqual(
    cast({ name: 'timestamp' }, decimal('1.5'), 'decimal'),
    timestamp(1_500_000_000n),
  );
  assert.deepEqual(
    cast({ name: 'timestamp' }, 1.5, 'double'),
    timestamp(1_500_000_000n),
  );
  assert.deepEqual(
    cast({ name: 'timestamp' }, '1970-01-01T00:00:00.6', 'string'),
    timestamp(600_000_000n),
  );
  assert.deepEqual(
    cast(
      { name: 'timestamp', modifiers: [0] },
      '1969-12-31T23:59:59.4',
      'string',
    ),
    timestamp(-1_000_000_000n),
  );
  assert.deepEqual(
    cast(
      { name: 'timestamp', modifiers: [0] },
      '1970-01-01T00:00:00.6',
      'string',
    ),
    timestamp(1_000_000_000n),
  );
  assert.throws(
    () => cast({ name: 'timestamp' }, Infinity, 'double'),
    { sqlCode: 'INVALID_ARGUMENT' },
  );
  assert.throws(
    () => cast({ name: 'date' }, 2, 'string'),
    { sqlCode: 'INVALID_ARGUMENT' },
  );
  assert.throws(
    () => cast({ name: 'boolean' }, binary(Uint8Array.of(1)), 'string'),
    { sqlCode: 'INVALID_ARGUMENT' },
  );

  const day = date('2024-05-15');
  assert.deepEqual(cast({ name: 'date' }, day, 'date'), day);
  assert.deepEqual(
    cast({ name: 'date' }, timestamp('2024-05-15T12:00:00Z'), 'timestamp'),
    day,
  );
  assert.deepEqual(cast({ name: 'date' }, '2024-05-15', 'string'), day);
  assert.deepEqual(
    cast({ name: 'timestamp' }, day, 'date'),
    timestamp('2024-05-15T00:00:00'),
  );
  assert.deepEqual(
    cast({ name: 'timestamptz' }, true, 'boolean'),
    timestamp(1_000_000_000n, true),
  );
  assert.equal(cast({ name: 'integer' }, timestamp(-1n), 'timestamp'), -1);
  assert.equal(
    cast({ name: 'integer' }, timestamp(-1_000_000_000n), 'timestamp'),
    -1,
  );
  assert.equal(
    cast(
      { name: 'integer' }, interval(172_800_000_000n, 'interval day'),
      'interval day',
    ),
    2,
  );
  assert.equal(cast({ name: 'bigint' }, true, 'boolean'), 1n);
  assert.equal(cast({ name: 'bigint' }, false, 'boolean'), 0n);
  assert.equal(cast({ name: 'boolean' }, 'true', 'string'), true);
  assert.equal(cast({ name: 'boolean' }, decimal('0'), 'decimal'), false);
  assert.equal(cast({ name: 'boolean' }, 1, 'double'), true);
  assert.equal(cast({ name: 'varchar' }, 1.25, 'double'), '1.25');
  assert.equal(cast({ name: 'text' }, 1, 'integer'), '1');
  assert.equal(cast({ name: 'float' }, 1.1, 'double'), Math.fround(1.1));
  assert.equal(cast({ name: 'double' }, '1.5', 'string'), 1.5);
  assert.deepEqual(cast({ name: 'decimal' }, true, 'boolean'), decimal('1'));
  assert.deepEqual(
    cast({ name: 'interval day' }, decimal('1.5'), 'decimal'),
    interval(129_600_000_000n, 'interval day'),
  );
  assert.deepEqual(
    cast({ name: 'interval day' }, 2, 'integer'),
    interval(172_800_000_000n, 'interval day'),
  );
  const calendar = makeCalendarInterval(1n, 0n, 0n);
  assert.throws(
    () => cast({ name: 'interval day' }, calendar, 'interval day'),
    { sqlCode: 'INVALID_ARGUMENT' },
  );
  assert.throws(
    () => cast({ name: 'interval day' }, 1.5, 'integer'),
    { sqlCode: 'INVALID_ARGUMENT' },
  );
  assert.throws(
    () => cast({ name: 'integer' }, calendar, 'bigint'),
    { sqlCode: 'INVALID_ARGUMENT' },
  );
  assert.throws(
    () => cast({ name: 'decimal' }, calendar, 'decimal'),
    { sqlCode: 'INVALID_ARGUMENT' },
  );
  assert.deepEqual(
    cast({ name: 'interval day' }, '2', 'string'),
    interval(172_800_000_000n, 'interval day'),
  );
  assert.deepEqual(
    cast(
      { name: 'interval day' }, interval(86_400_000_000n, 'interval day'),
      'interval day',
    ),
    interval(86_400_000_000n, 'interval day'),
  );
});

test('concatenates lists and applies scalar coercion, NULL, and length checks', () => {
  assert.equal(
    concatCall(['double', 'double'], 7, [true, false]).evaluate([1.25, 2.5]),
    '1.252.5',
  );
  assert.equal(
    concatCall(['double'], 10, [true]).evaluate([1.0]),
    '1.0',
  );
  assert.equal(concatCall(['string', 'string']).evaluate(['a', null]), null);
  assert.throws(() => concatCall(['struct']), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.throws(
    () => concatCall(['string', 'string'], 2).evaluate(['a', 'bc']),
    {
      sqlCode: 'LIMIT_EXCEEDED',
    },
  );

  const concatWithSeparator = scalarCall('concat_ws', [
    'string', 'list', 'string',
  ]);
  assert(concatWithSeparator);
  assert.equal(concatWithSeparator.evaluate([
    '-', { kind: 'list', elements: ['a', null, 2] }, 'b',
  ]), 'a-2-b');
  assert.equal(concatWithSeparator.evaluate([
    null, { kind: 'list', elements: ['a'] }, 'b',
  ]), null);
  assert.equal(scalarCall('concat_ws', ['string'])?.evaluate(['-']), '');
  assert.throws(() => scalarCall('concat_ws', []), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.throws(() => scalarCall('concat_ws', ['string', 'struct']), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.throws(
    () => scalarCall('startswith', ['string', 'string'])?.evaluate([]),
    { sqlCode: 'INVALID_ARGUMENT' },
  );
  assert.throws(
    () => scalarCall('concat_ws', ['string', 'list'])?.evaluate([
      '-', { kind: 'list', elements: [{ kind: 'map', entries: [] }] },
    ]),
    { sqlCode: 'INVALID_ARGUMENT' },
  );
  assert.equal(
    scalarCall('startswith', ['double', 'double'], undefined, [true, false])
      ?.evaluate([1.23456789, 1.23456789]),
    false,
  );
  assert.throws(
    () => scalarCall('concat_ws', ['string', 'string'], 3)?.evaluate([
      '-', 'long',
    ]),
    { sqlCode: 'LIMIT_EXCEEDED' },
  );
});

test('slices, pads, translates, and reverses Unicode strings', () => {
  const substring = call('substr', ['string', 'integer', 'integer']);
  const substringCases:
    readonly (readonly [string, number, number, string])[] = [
    ['😀abc', -2, 1, 'b'],
    ['😀abc', 0, 2, '😀a'],
    ['abc', 2, -1, ''],
  ];
  for (const [input, start, count, expected] of substringCases) {
    assert.equal(substring.evaluate([input, start, count]), expected);
  }
  assert.equal(call('substr', ['string', 'integer']).evaluate([
    '😀abc', -2,
  ]), 'bc');

  const leftPad = call('lpad', ['string', 'integer', 'string']);
  assert.equal(leftPad.evaluate(['a', 5, 'xy']), 'xyxya');
  assert.equal(leftPad.evaluate(['😀a', 4, 'xy']), 'xy😀a');
  assert.equal(leftPad.evaluate(['ab', 2, 'x']), 'ab');
  assert.equal(leftPad.evaluate(['a', 4, 'abcdef']), 'abca');
  assert.equal(leftPad.evaluate(['abcdef', 2, 'x']), 'ab');
  assert.equal(leftPad.evaluate(['a', 3, '']), 'a');
  assert.equal(call('rpad', ['string', 'integer', 'string']).evaluate([
    '😀', 3, 'xy',
  ]), '😀xy');

  assert.equal(call('split_part', ['string', 'string', 'integer']).evaluate([
    'a/b/c', '/', -1,
  ]), 'c');
  assert.throws(
    () => call('split_part', ['string', 'string', 'integer']).evaluate([
      'a/b', '/', 0,
    ]),
    { sqlCode: 'INVALID_ARGUMENT' },
  );
  assert.equal(call('split_part', ['string', 'string', 'integer']).evaluate([
    'abc', '', 1,
  ]), 'abc');
  assert.equal(call('translate', ['string', 'string', 'string']).evaluate([
    'banana', 'ana', 'XY',
  ]), 'bXYXYX');
  assert.equal(call('translate', ['string', 'string', 'string']).evaluate([
    'banana', 'an', '',
  ]), 'b');
  assert.equal(call('repeat', ['string', 'integer']).evaluate(['x', -2]), '');
  assert.deepEqual(call('reverse', ['list']).evaluate([
    { kind: 'list', elements: [1, null, 3] },
  ]), { kind: 'list', elements: [3, null, 1] });
  assert.throws(() => call('reverse', ['list']).evaluate([
    { kind: 'struct', fields: {} },
  ]), /REVERSE expects a list/);
  assert.equal(call('reverse', ['string']).evaluate(['😀ab']), 'ba😀');
});

test('parses exact JSON values and reads typed VARIANT paths', () => {
  const source = '{"ints":[127,128,32768,2147483648,9007199254740991],' +
    '"decimal":1.2300,"amount8":1234567890.12,' +
    '"amount16":1234567890123456789.12,"odd.key":"ok",' +
    '"items":[true,false,null],"nested":{"odd.key":"again"},' +
    '"payload":{"count":4,"labels":["a","b"]},' +
    '"measures":[1.2300,2.5]}';
  const document = parseJsonDocument(source);
  assert(isJsonRecord(document));
  const integers = document.ints;
  assert(Array.isArray(integers));
  assert.equal(integers[4], 9_007_199_254_740_991);
  assert.deepEqual(jsonDecimalParts(document.decimal), {
    unscaled: 123n, scale: 2,
  });
  assert.deepEqual(jsonDecimalParts(parseJsonDocument('1.2e3')), {
    unscaled: 1200n, scale: 0,
  });
  assert.equal(jsonDecimalParts(1), undefined);
  assert.equal(jsonDecimalParts(null), undefined);
  assert.equal(jsonDecimalParts({}), undefined);
  assert.equal(Object.is(parseJsonDocument('-0'), -0), true);
  assert.throws(() => parseJsonDocument('{'), SyntaxError);
  assert.equal(typeof parseJsonDocument('1'.repeat(41)), 'number');
  assert.equal(typeof parseJsonDocument('1e77'), 'number');
  assert.equal(typeof parseJsonDocument('0.' + '1'.repeat(39)), 'number');
  assert.equal(typeof parseJsonDocument('1e-39'), 'number');
  assert.equal(decodeVariantValue(encodeJsonVariant('1e77')), 1e77);
  assert.equal(
    decodeVariantValue(encodeJsonVariant('9007199254740993')),
    9_007_199_254_740_993n,
  );
  assert.deepEqual(
    decodeVariantValue(encodeJsonVariant('9223372036854775808')),
    decimal('9223372036854775808'),
  );
  assert.deepEqual(decodeVariantValue(encodeJsonVariant('[]')), {
    kind: 'list', elements: [],
  });
  assert.deepEqual(decodeVariantValue(encodeJsonVariant('{}')), {
    kind: 'struct', fields: {},
  });
  const integerCases: readonly (readonly [string, SqlValue])[] = [
    ['-128', -128],
    ['-129', -129],
    ['-32768', -32_768],
    ['-32769', -32_769],
    ['-2147483648', -2_147_483_648],
    ['-2147483649', -2_147_483_649n],
    ['-9223372036854775808', -9_223_372_036_854_775_808n],
    ['-9223372036854775809', decimal('-9223372036854775809')],
  ];
  for (const [text, value] of integerCases) {
    assert.deepEqual(decodeVariantValue(encodeJsonVariant(text)), value, text);
  }
  assert.deepEqual(
    decodeVariantValue(encodeJsonVariant('{"a":1,"ab":2}')),
    orderedStruct([['a', 1], ['ab', 2]]),
  );
  assert.equal(
    typeof parseJsonDocument('1.23456789012345678901234567890123456789'),
    'number',
  );

  const parsed = call('parse_json', ['string']).evaluate([source]);
  assert(parsed && typeof parsed === 'object' && parsed.kind === 'variant');
  assert(isSqlVariant(parsed));
  const variant = parsed;
  const decoded = decodeVariantValue(variant);
  assert.deepEqual(decoded, {
    kind: 'struct',
    fields: {
      ints: {
        kind: 'list',
        elements: [127, 128, 32768, 2_147_483_648n, 9_007_199_254_740_991n],
      },
      decimal: decimal('1.23'),
      amount8: decimal('1234567890.12'),
      amount16: decimal('1234567890123456789.12'),
      'odd.key': 'ok',
      items: { kind: 'list', elements: [true, false, null] },
      nested: orderedStruct([['odd.key', 'again']]),
      payload: orderedStruct([
        ['count', 4],
        ['labels', { kind: 'list', elements: ['a', 'b'] }],
      ]),
      measures: {
        kind: 'list', elements: [decimal('1.23'), decimal('2.5')],
      },
    },
  });

  const largeInteger = call('variant_get', ['variant', 'string', 'string'], [
    undefined,
    undefined,
    'BIGINT',
  ]);
  assert.equal(largeInteger.type, 'bigint');
  assert.equal(
    jsonFunctionType(
      'variant_get', ['variant', 'string', 'string'], [
        undefined,
        undefined,
        'BIGINT',
      ],
    ),
    'bigint',
  );
  assert.equal(jsonFunctionFieldType('variant_get', [
    undefined,
    undefined,
    'BIGINT',
  ]), 'long');
  assert.equal(
    largeInteger.evaluate([variant, '$.ints[4]', 'BIGINT']),
    9_007_199_254_740_991n,
  );
  const anyType = call('variant_get', ['variant', 'string']);
  const key = anyType.evaluate([variant, '$["odd.key"]']);
  assert(key && typeof key === 'object' && key.kind === 'variant');
  assert(isSqlVariant(key));
  assert.equal(decodeVariantValue(key), 'ok');
  assert.equal(anyType.evaluate([variant, '$.missing']), null);
  assert.equal(anyType.evaluate([variant, '$.items.missing']), null);
  assert.equal(anyType.evaluate([variant, '$.items[9]']), null);
  assert.equal(anyType.evaluate(['not variant', '$.items']), null);
  const structType = 'STRUCT<count: INTEGER, labels: ARRAY<STRING>>';
  assert.deepEqual(call('variant_get', ['variant', 'string', 'string'], [
    undefined,
    undefined,
    structType,
  ]).evaluate([variant, '$.payload', structType]), orderedStruct([
    ['count', 4],
    ['labels', { kind: 'list', elements: ['a', 'b'] }],
  ]));
  const mapType = 'MAP<STRING, BIGINT>';
  assert.deepEqual(call('variant_get', ['variant', 'string', 'string'], [
    undefined,
    undefined,
    mapType,
  ]).evaluate([variant, '$.payload', mapType]), {
    kind: 'map', entries: [['count', 4n], ['labels', null]],
  });
  const measureType = 'ARRAY<DECIMAL(10,2)>';
  assert.deepEqual(call('variant_get', ['variant', 'string', 'string'], [
    undefined,
    undefined,
    measureType,
  ]).evaluate([variant, '$.measures', measureType]), {
    kind: 'list', elements: [decimal('1.23'), decimal('2.50')],
  });
  assert.throws(() => call('variant_get', ['variant', 'string', 'string']), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.throws(
    () => call('parse_json', ['string']).evaluate([42]),
    { sqlCode: 'INVALID_ARGUMENT' },
  );
  assert.throws(() => call('parse_json', ['string']).evaluate(['{']), {
    sqlCode: 'INVALID_ARGUMENT',
  });

  const invalidNumber = call('parse_json', ['string']).evaluate([
    '{"value":"not a number"}',
  ]);
  assert(isSqlVariant(invalidNumber));
  const tryInteger = call(
    'try_variant_get', ['variant', 'string', 'string'],
    [undefined, undefined, 'INTEGER'],
  );
  assert.equal(
    tryInteger.evaluate([invalidNumber, '$.value', 'INTEGER']), null,
  );
  const strictInteger = call(
    'variant_get', ['variant', 'string', 'string'],
    [undefined, undefined, 'INTEGER'],
  );
  assert.throws(
    () => strictInteger.evaluate([invalidNumber, '$.value', 'INTEGER']),
    { sqlCode: 'INVALID_ARGUMENT' },
  );

  assert.deepEqual(
    parseJsonPath('$["odd.key"][0]'), ['odd.key', 0],
  );
  assert.deepEqual(parseJsonPath('$'), []);
  assert.deepEqual(
    parseJsonPath('$["line\\nkey"]'), ['line\nkey'],
  );
  assert.deepEqual(parseJsonPath('$["unicode\\u0061"]'), ['unicodea']);
  assert.deepEqual(parseJsonPath('$["escaped\\q"]'), ['escapedq']);
  assert.deepEqual(variantAtPath(variant, ['odd.key'])?.kind, 'variant');
  assert.equal(variantAtPath(variant, [0]), undefined);
  assert.equal(variantAtPath(variant, ['ints', '0']), undefined);
  assert.equal(variantAtPath(variant, ['ints', -1]), undefined);
  assert.equal(getJsonObject(source, parseJsonPath('$["odd.key"]')), 'ok');
  const jsonObject = call('get_json_object', ['string', 'string']);
  assert.equal(jsonObject.evaluate([source, '$["odd.key"]']), 'ok');
  assert.equal(jsonObject.evaluate([source, '$.*']), null);
  assert.equal(
    jsonObject.evaluate([source, '$.items[*]']), '[true,false,null]',
  );
  assert.equal(
    jsonObject.evaluate(['[[1,2],[],[3,null]]', '$[*][*]']),
    '[1,2,3,null]',
  );
  assert.equal(jsonObject.evaluate([source, '$.missing[*]']), null);
  assert.equal(jsonObject.evaluate([42, '$']), null);
  assert.equal(jsonObject.evaluate([source, null]), null);
  assert.deepEqual(getJsonPath({ values: ['a', 'b'] }, ['values', 1]), 'b');
  assert.equal(getJsonPath({ values: ['a'] }, ['values', 3]), undefined);
  assert.equal(getJsonPath({ values: {} }, ['values', 0]), undefined);
  assert.equal(getJsonPath([], ['missing']), undefined);
  for (const path of [
    'x', '$x', '$.*', '$.', '$[bad]', '$["unterminated',
    '$["closed"]tail', '$["bad\\uZZZZ"]',
    '$["trailing\\',
    '$[9007199254740992]',
  ]) {
    assert.throws(() => parseJsonPath(path), { sqlCode: 'INVALID_ARGUMENT' });
  }

  const largeArray = decodeVariantValue(encodeJsonVariant(
    JSON.stringify(Array.from({ length: 256 }, (_value, index) => index)),
  ));
  assert(isList(largeArray));
  assert.equal(largeArray.elements.length, 256);
  const largeObject = decodeVariantValue(encodeJsonVariant(JSON.stringify(
    Object.fromEntries(Array.from({ length: 257 }, (_value, index) => [
      `k${index}`,
      index,
    ])),
  )));
  assert(isStruct(largeObject));
  assert.equal(Object.keys(largeObject.fields).length, 257);
  const longString = '😀'.repeat(20);
  assert.equal(
    decodeVariantValue(encodeJsonVariant(JSON.stringify(longString))),
    longString,
  );
  assert.throws(
    () => encodeJsonVariant('['.repeat(102) + '0' + ']'.repeat(102)),
    { sqlCode: 'INVALID_ARGUMENT' },
  );
  const emptyMetadata: SqlVariant = {
    kind: 'variant', metadata: new Uint8Array(), value: Uint8Array.of(2),
  };
  assert.throws(() => decodeVariantValue(emptyMetadata), {
    sqlCode: 'INVALID_ARGUMENT',
  });

  const malformedObject = encodeJsonVariant('{"x":1,"y":2}');
  const objectHeader = malformedObject.value[0] ?? 0;
  const objectCountWidth = objectHeader & 64 ? 4 : 1;
  const objectOffsetWidth = ((objectHeader >>> 2) & 3) + 1;
  const objectIdWidth = ((objectHeader >>> 4) & 3) + 1;
  const objectOffsets = 1 + objectCountWidth + 2 * objectIdWidth;
  const corruptObject = (index: number, value: number): SqlVariant => {
    const bytes = malformedObject.value.slice();
    bytes[index] = value;
    return { ...malformedObject, value: bytes };
  };
  const malformedArray = encodeJsonVariant('[1,2]');
  const arrayHeader = malformedArray.value[0] ?? 0;
  const arrayCountWidth = arrayHeader & 16 ? 4 : 1;
  const arrayOffsetWidth = ((arrayHeader >>> 2) & 3) + 1;
  const arrayOffsets = 1 + arrayCountWidth;
  const corruptArray = (index: number, value: number): SqlVariant => {
    const bytes = malformedArray.value.slice();
    bytes[index] = value;
    return { ...malformedArray, value: bytes };
  };
  const malformedMetadata = (metadata: Uint8Array): SqlVariant => ({
    ...malformedObject,
    metadata,
  });
  const invalidVariants: SqlVariant[] = [
    malformedMetadata(Uint8Array.of(0)),
    malformedMetadata(Uint8Array.of(1)),
    malformedMetadata(Uint8Array.of(1, 255, 0)),
    malformedMetadata(Uint8Array.of(1, 0, 0, 0)),
    malformedMetadata((() => {
      const bytes = malformedObject.metadata.slice();
      bytes[4] = 3;
      return bytes;
    })()),
    malformedMetadata((() => {
      const bytes = malformedObject.metadata.slice();
      bytes[5] = 255;
      return bytes;
    })()),
    malformedMetadata((() => {
      const bytes = malformedObject.metadata.slice();
      bytes[4] = 255;
      return bytes;
    })()),
    { ...malformedObject, value: Uint8Array.of(2) },
    { ...malformedArray, value: Uint8Array.of(3) },
    corruptObject(1 + objectCountWidth, 255),
    corruptObject(objectOffsets, 1),
    corruptObject(objectOffsets + objectOffsetWidth, 0),
    corruptObject(
      objectOffsets + 2 * objectOffsetWidth,
      (malformedObject.value[objectOffsets + 2 * objectOffsetWidth] ?? 0) - 1,
    ),
    corruptArray(arrayOffsets, 1),
    corruptArray(
      arrayOffsets + 2 * arrayOffsetWidth,
      (malformedArray.value[
        arrayOffsets + 2 * arrayOffsetWidth
      ] ?? 0) - 1,
    ),
    corruptArray(arrayOffsets + arrayOffsetWidth, 0),
    {
      ...encodeJsonVariant('"x"'),
      value: Uint8Array.of(9, 255),
    },
    {
      ...encodeJsonVariant('null'),
      value: new Uint8Array(),
    },
    primitiveVariant(8, Uint8Array.of(2, 0)),
    primitiveVariant(0, Uint8Array.of(0)),
    primitiveVariant(1, Uint8Array.of(0)),
    primitiveVariant(2, Uint8Array.of(0)),
    primitiveVariant(3, new Uint8Array()),
    primitiveVariant(4, new Uint8Array(1)),
    primitiveVariant(5, new Uint8Array(3)),
    primitiveVariant(6, new Uint8Array(7)),
    primitiveVariant(7, new Uint8Array(7)),
    primitiveVariant(11, new Uint8Array(3)),
    primitiveVariant(12, new Uint8Array(7)),
    primitiveVariant(14, new Uint8Array(3)),
    primitiveVariant(15, new Uint8Array(3)),
    primitiveVariant(16, new Uint8Array(3)),
    primitiveVariant(16, Uint8Array.of(3, 0, 0, 0, 65)),
    primitiveVariant(17, new Uint8Array(7)),
    primitiveVariant(16, Uint8Array.of(1, 0, 0, 0)),
    primitiveVariant(16, Uint8Array.of(1, 0, 0, 0, 255)),
    primitiveVariant(18, new Uint8Array(7)),
    primitiveVariant(13, new Uint8Array(7)),
    primitiveVariant(19, new Uint8Array(7)),
    primitiveVariant(20, new Uint8Array(15)),
    primitiveVariant(21, new Uint8Array(15)),
  ];
  for (const invalid of invalidVariants) {
    assert.throws(() => decodeVariantValue(invalid), {
      sqlCode: 'INVALID_ARGUMENT',
    });
  }
  assert.throws(() => encodeJsonVariant('9'.repeat(39)), {
    sqlCode: 'INVALID_ARGUMENT',
  });
});

test('decodes Iceberg VARIANT primitive tags and rejects malformed values', () => {
  const signed = (type: number, width: number, value: bigint) =>
    decodeVariantValue(primitiveVariant(type, signedBytes(width, value)));
  const fixed = (
    type: number,
    width: number,
    write: (view: DataView) => void,
  ) => decodeVariantValue(primitiveVariant(type, fixedBytes(width, write)));

  assert.equal(decodeVariantValue(primitiveVariant(0, new Uint8Array())), null);
  assert.equal(decodeVariantValue(primitiveVariant(1, new Uint8Array())), true);
  assert.equal(
    decodeVariantValue(primitiveVariant(2, new Uint8Array())), false,
  );
  assert.equal(signed(3, 1, -3n), -3);
  assert.equal(signed(4, 2, 32000n), 32000);
  assert.equal(signed(5, 4, -2_000_000_000n), -2_000_000_000);
  assert.equal(signed(6, 8, -9_223_372_036_854_775_808n),
    -9_223_372_036_854_775_808n);
  assert.equal(fixed(7, 8, (view) => view.setFloat64(0, 1.25, true)), 1.25);
  assert.deepEqual(decodeVariantValue(primitiveVariant(8, Uint8Array.of(
    2, ...signedBytes(4, 123n),
  ))), decimal('1.23'));
  assert.deepEqual(decodeVariantValue(primitiveVariant(9, Uint8Array.of(
    2, ...signedBytes(8, -123n),
  ))), decimal('-1.23'));
  assert.deepEqual(decodeVariantValue(primitiveVariant(10, Uint8Array.of(
    2, ...signedBytes(16, 123n),
  ))), decimal('1.23'));
  assert.deepEqual(fixed(11, 4, (view) => view.setInt32(0, 1, true)),
    date('1970-01-02'));
  assert.deepEqual(signed(12, 8, 1_234n), timestamp(1_234_000n, true));
  assert.deepEqual(signed(13, 8, 1_234n), timestamp(1_234_000n));
  assert.equal(fixed(14, 4, (view) => view.setFloat32(0, 1.5, true)), 1.5);

  const variable = (type: number, value: Uint8Array) => {
    const payload = new Uint8Array(value.length + 4);
    new DataView(payload.buffer).setUint32(0, value.length, true);
    payload.set(value, 4);
    return decodeVariantValue(primitiveVariant(type, payload));
  };
  assert.deepEqual(
    variable(15, Uint8Array.of(1, 2)), binary(Uint8Array.of(1, 2)),
  );
  assert.equal(
    variable(16, new TextEncoder().encode('long string')), 'long string',
  );
  assert.deepEqual(signed(17, 8, 123_456n), time(123_456n));
  assert.deepEqual(signed(18, 8, 1_234n), timestamp(1_234n, true));
  assert.deepEqual(signed(19, 8, 1_234n), timestamp(1_234n));
  assert.equal(decodeVariantValue(primitiveVariant(
    20,
    Uint8Array.from({ length: 16 }, (_value, index) => index),
  )), '00010203-0405-0607-0809-0a0b0c0d0e0f');
  const structured = call('variant_get', ['variant', 'string', 'string'], [
    undefined,
    undefined,
    'STRUCT<value: INTEGER>',
  ]);
  for (const value of [
    primitiveVariant(11, fixedBytes(4, (view) => view.setInt32(0, 1, true))),
    primitiveVariant(12, signedBytes(8, 1_234n)),
    primitiveVariant(17, signedBytes(8, 123_456n)),
    primitiveVariant(15, Uint8Array.of(2, 0, 0, 0, 1, 2)),
  ]) {
    assert.equal(
      structured.evaluate([value, '$', 'STRUCT<value: INTEGER>']), null,
    );
  }

  assert.throws(
    () => decodeVariantValue(primitiveVariant(63, new Uint8Array())),
    { sqlCode: 'INVALID_ARGUMENT' },
  );
  assert.throws(() => decodeVariantValue(primitiveVariant(8, Uint8Array.of(
    39, ...signedBytes(4, 1n),
  ))), { sqlCode: 'INVALID_ARGUMENT' });
  assert.throws(() => decodeVariantValue({
    ...encodeJsonVariant('{"a":1}'),
    value: (() => {
      const value = encodeJsonVariant('{"a":1}').value.slice();
      value[1] = 255;
      return value;
    })(),
  }), { sqlCode: 'INVALID_ARGUMENT' });
  assert.throws(() => decodeVariantValue(
    encodeJsonVariant('0'),
    encodeJsonVariant('0').value,
    101,
  ), { sqlCode: 'INVALID_ARGUMENT' });
});

test('converts JSON schemas to SQL values and nulls invalid fields', () => {
  const schemaText = 'id INT, name STRING, tags ARRAY<STRING>, at TIME, ' +
    'data BINARY, uid UUID, amount NUMERIC(10,2), doc VARIANT';
  const schema = parseJsonSchema(schemaText);
  assert.equal(parseJsonSchema(schemaText), schema);
  assert.equal(schema.sqlType, 'struct');
  assert.equal(parseJsonSchema('ARRAY<INT>').sqlType, 'list');
  const emptyStruct = parseJsonType('STRUCT');
  assert.deepEqual(emptyStruct.fieldType, { type: 'struct', fields: [] });
  assert.deepEqual(fromJsonValue({}, emptyStruct), orderedStruct([]));
  assert.equal(jsonFunctionType('from_json', ['string', 'string'], [
    undefined,
    schemaText,
  ]), 'struct');
  const fromJsonFieldType = jsonFunctionFieldType(
    'from_json', [undefined, schemaText],
  );
  assert(
    fromJsonFieldType && typeof fromJsonFieldType === 'object' &&
      fromJsonFieldType.type === 'struct',
  );
  const json = '{"id":"7","name":"User01","tags":[1,null],"at":' +
    '"12:34:56.125","data":"AQI=","uid":' +
    '"A0B1C2D3-E4F5-6789-ABCD-0123456789AB",' +
    '"amount":1.2300,"doc":{"x":1}}';
  const converted = fromJsonValue(JSON.parse(json), schema);
  assert.deepEqual(converted, orderedStruct([
    ['id', 7],
    ['name', 'User01'],
    ['tags', { kind: 'list', elements: ['1', null] }],
    ['at', time(45_296_125_000n)],
    ['data', binary(Uint8Array.of(1, 2))],
    ['uid', 'a0b1c2d3-e4f5-6789-abcd-0123456789ab'],
    ['amount', decimal('1.23')],
    ['doc', encodeJsonVariant('{"x":1}')],
  ]));
  assert(isStruct(converted));
  const fields = converted.fields;
  assert.deepEqual(fields.amount, decimal('1.23'));
  const documentValue = fields.doc;
  assert(isSqlVariant(documentValue));
  assert.deepEqual(decodeVariantValue(documentValue), {
    kind: 'struct', fields: { x: 1 },
  });
  const fromJson = call('from_json', ['string', 'string'], [
    undefined,
    schemaText,
  ]);
  assert.deepEqual(fromJson.evaluate([json, schemaText]), converted);
  assert.equal(fromJson.evaluate(['{', schemaText]), null);
  assert.equal(fromJson.evaluate([42, schemaText]), null);
  assert.equal(fromJsonValue('not an object', schema), null);
  const invalidStruct = fromJsonValue({ id: 'bad' }, schema);
  assert(isStruct(invalidStruct));
  assert.equal(invalidStruct.fields.id, null);
  assert.equal(
    fromJsonValue(Symbol('unsupported'), parseJsonType('INTEGER')), null,
  );
  assert.equal(fromJsonValue({ nested: 1 }, parseJsonType('INTEGER')), null);
  const cyclic: { self?: unknown } = {};
  cyclic.self = cyclic;
  assert.equal(fromJsonValue(cyclic, parseJsonType('VARIANT')), null);

  const mapType = parseJsonType('MAP<STRING, BIGINT>');
  assert.equal(parseJsonType('MAP<STRING, BIGINT>'), mapType);
  const mapWithoutEntries: ParsedJsonSchema = structuredClone(mapType);
  Reflect.deleteProperty(mapWithoutEntries.dataType, 'entries');
  assert.equal(fromJsonValue({}, mapWithoutEntries), null);
  assert.deepEqual(fromJsonValue({ x: 3 }, mapType), {
    kind: 'map', entries: [['x', 3n]],
  });
  assert.deepEqual(fromJsonValue({ x: 'bad' }, mapType), {
    kind: 'map', entries: [['x', null]],
  });
  assert.equal(fromJsonValue([], mapType), null);
  const arrayType = parseJsonType('ARRAY<INTEGER>');
  assert.deepEqual(fromJsonValue(['1', 'bad'], arrayType), {
    kind: 'list', elements: [1, null],
  });
  assert.equal(fromJsonValue({ x: 1 }, arrayType), null);
  assert.equal(fromJsonValue('AQI$', parseJsonType('BINARY')), null);
  assert.equal(fromJsonValue('AB==', parseJsonType('BINARY')), null);
  assert.equal(fromJsonValue('A', parseJsonType('BINARY')), null);
  assert.deepEqual(fromJsonValue('_w==', parseJsonType('BINARY')),
    binary(Uint8Array.of(255)));
  assert.deepEqual(fromJsonValue('12:34:56', parseJsonType('TIME')),
    time(45_296_000_000n));
  assert.deepEqual(fromJsonValue('12:34:56.123456', parseJsonType('TIME')),
    time(45_296_123_456n));
  assert.equal(fromJsonValue('12:34', parseJsonType('TIME')), null);
  assert.equal(fromJsonValue('25:00:00', parseJsonType('TIME')), null);
  assert.equal(fromJsonValue(new Date(), schema), null);
  const nullPrototype: Record<string, unknown> = { id: '8' };
  Object.setPrototypeOf(nullPrototype, null);
  const nullPrototypeValue = fromJsonValue(nullPrototype, schema);
  assert(isStruct(nullPrototypeValue));
  assert.equal(nullPrototypeValue.fields.id, 8);
  const variant = fromJsonValue(
    { nested: [1, true] }, parseJsonType('VARIANT'),
  );
  assert(isSqlVariant(variant));
  assert.deepEqual(decodeVariantValue(variant), {
    kind: 'struct',
    fields: { nested: { kind: 'list', elements: [1, true] } },
  });
  const typeCases: readonly (readonly [string, SqlType])[] = [
    ['TINYINT', 'integer'],
    ['SMALLINT', 'integer'],
    ['INTEGER', 'integer'],
    ['BIGINT', 'bigint'],
    ['REAL', 'double'],
    ['DOUBLE PRECISION', 'double'],
    ['TEXT', 'string'],
    ['VARCHAR(10)', 'string'],
    ['CHAR(4)', 'string'],
    ['UUID', 'string'],
    ['TIMESTAMP(6)', 'timestamp'],
    ['TIMESTAMPTZ', 'timestamptz'],
    ['DATE', 'date'],
    ['BOOLEAN', 'boolean'],
    ['FLOAT', 'double'],
    ['DOUBLE', 'double'],
    ['DECIMAL', 'decimal'],
    ['NUMERIC', 'decimal'],
  ];
  for (const [type, sqlType] of typeCases) {
    assert.equal(parseJsonType(type).sqlType, sqlType, type);
  }
  assert.throws(() => parseJsonSchema('unknown_type'), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.throws(() => parseJsonType('unknown_type'), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.throws(() => parseJsonType('INT) AS value, CAST(NULL AS INT'), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.throws(() => parseJsonType('INT) + 1 --'), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.throws(() => call('from_json', ['string', 'string']), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.equal(getJsonObject('{"v":"text"}', ['v']), 'text');
  assert.equal(getJsonObject('{"v":null}', ['v']), null);
  assert.equal(getJsonObject('{', ['v']), null);
  assert.equal(getJsonObject('{"v":{"nested":1}}', ['v']), '{"nested":1}');
});

test('serializes nested SQL values and VARIANT as JSON', () => {
  const value = orderedStruct([
    ['text', 'hello'],
    ['decimal', decimal('1.25')],
    ['date', date('2024-05-15')],
    ['time', time(45_296_123_456n)],
    ['timestamp', timestamp('2024-05-15T12:34:56.123456789Z')],
    ['bytes', binary(Uint8Array.of(1, 2))],
    ['list', { kind: 'list', elements: [true, null] }],
    ['map', { kind: 'map', entries: [[null, 'none'], ['x', 3n]] }],
  ]);
  const expected = '{"text":"hello","decimal":1.25,' +
    '"date":"2024-05-15","time":"12:34:56.123456",' +
    '"timestamp":"2024-05-15 12:34:56.123456789",' +
    '"bytes":"AQI=","list":[true,null],"map":{"null":"none","x":3}}';
  const toJsonCall = call('to_json', ['struct']);
  assert.equal(toJsonCall.evaluate([value]), expected);
  assert.equal(toJsonCall.evaluate([null]), null);
  assert.equal(toJsonCall.evaluate([Infinity]), 'null');
  assert.equal(toJson(value), expected);
  assert.equal(toJson(null), null);
  assert.equal(stringifyJsonDocument(parseJsonDocument('{"amount":-1.23}')),
    '{"amount":-1.23}');
  assert.equal(stringifyJsonDocument(parseJsonDocument('-1.23')), '-1.23');
  assert.equal(stringifyJsonDocument(parseJsonDocument('1e3')), '1000');
  assert.equal(stringifyJsonDocument([undefined, NaN]), '[null,null]');
  assert.equal(stringifyJsonDocument(42n), '42');
  assert.equal(stringifyJsonDocument([null, 'x', true, false, 3.5]),
    '[null,"x",true,false,3.5]');
  assert.equal(toJson(binary(Uint8Array.of(255))), '"/w=="');
  assert.equal(toJson(binary(Uint8Array.of(1, 2, 3))), '"AQID"');
  assert.equal(toJson(false), 'false');
  assert.equal(toJson(3.5), '3.5');
  assert.equal(toJson(orderedStruct([['empty', null]])), '{"empty":null}');

  const nestedType: IcebergFieldType = {
    type: 'struct',
    fields: [
      { name: 'list', type: { type: 'list', element: 'boolean' } },
      { name: 'map', type: { type: 'map', key: 'string', value: 'long' } },
    ],
  };
  assert.equal(toJson(value, nestedType), expected);
  assert.equal(toJson(Infinity), 'null');
  assert.throws(() => toJson(interval(1n, 'interval day')), {
    sqlCode: 'INVALID_ARGUMENT',
  });

  const variant = encodeJsonVariant('{"decimal":1.2300,"ok":true}');
  assert.equal(call('to_json', ['variant']).evaluate([variant]),
    '{"decimal":1.23,"ok":true}');
  const brokenValue = new Proxy(orderedStruct([]), {
    get() {
      throw 'serialization failed';
    },
  });
  assert.throws(
    () => call('to_json', ['variant']).evaluate([
      brokenValue,
    ]),
    { sqlCode: 'INVALID_ARGUMENT', message: /TO_JSON could not serialize/ },
  );
  assert.throws(() => call('to_json', ['integer']), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.equal(
    jsonFunctionType('unknown_json_function', ['string']), undefined,
  );
  assert.equal(jsonFunctionFieldType('unknown_json_function', []), undefined);
});
