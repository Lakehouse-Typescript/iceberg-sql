import assert from 'node:assert/strict';
import { test } from 'node:test';
import { literal, comparable } from '../../../src/table-source/scan-literal.ts';
import { parseSql } from '../../../src/parser/parse.ts';
import type { Expr } from '../../../src/parser/ast.ts';
import type { ScopeColumn } from '../../../src/expression/expression.ts';
import { file } from '../../../src/values/values-file.ts';
import { binary, date, decimal } from '../../../src/values/values.ts';
import type { SqlRow } from '../../../src/values/values.ts';
import { timestamp } from '../../../src/values/timestamp.ts';
import {
  maximumSigned32,
  minimumSigned32,
  minimumSigned64,
  signed64Limit,
} from '../../../src/values/constants.ts';

const emptyLocation = {
  uri: null,
  offset: null,
  size: null,
  content_type: null,
  checksum: null,
  inline: null,
};
type FileOverride = readonly [string, unknown];

test('constructs external and inline FILE values with optional metadata', () => {
  assert.deepEqual(file({
    ...emptyLocation,
    uri: 's3://bucket/path',
    offset: 4n,
    size: 8n,
    content_type: 'application/octet-stream',
    checksum: 'sha256:abc',
  }), {
    kind: 'file',
    uri: 's3://bucket/path',
    offset: 4n,
    size: 8n,
    content_type: 'application/octet-stream',
    checksum: 'sha256:abc',
    inline: null,
  });
  const inline = binary(Uint8Array.of(1, 2, 3));
  assert.deepEqual(file({
    ...emptyLocation,
    inline,
    content_type: 'text/plain',
  }), {
    kind: 'file',
    uri: null,
    offset: null,
    size: null,
    content_type: 'text/plain',
    checksum: null,
    inline,
  });
});

test('rejects malformed FILE fields and invalid external locators', () => {
  const malformedFields: readonly (readonly FileOverride[])[] = [
    [['uri', 7]],
    [['offset', 1]],
    [['size', 1]],
    [['content_type', false]],
    [['checksum', 4]],
    [['inline', { kind: 'binary', bytes: [1] }]],
  ];
  for (const changes of malformedFields) {
    const value = { ...emptyLocation };
    for (const [name, fieldValue] of changes) {
      Object.defineProperty(value, name, { value: fieldValue });
    }
    assert.throws(() => file(value), /Invalid FILE value/);
  }
  assert.throws(() => file({
    ...emptyLocation,
    uri: 'https://example.test/file',
    offset: -1n,
    size: 1n,
  }), /Invalid FILE locator/);
  assert.throws(() => file({
    ...emptyLocation,
    uri: 'https://example.test/file',
    offset: 1n,
  }), /Invalid FILE locator/);
  assert.throws(() => file({
    ...emptyLocation,
    uri: 'https://example.test/file',
    size: -1n,
  }), /Invalid FILE locator/);
  assert.throws(() => file(emptyLocation), /Invalid FILE locator/);
  assert.throws(() => file({
    ...emptyLocation,
    inline: binary(new Uint8Array()),
    offset: 1n,
    size: 1n,
  }), /Invalid FILE locator/);
});

function expression(sql: string): Expr {
  const statement = parseSql(`SELECT ${sql}`);
  assert.equal(statement.type, 'select');
  const selected = statement.columns[0]?.expr;
  assert(selected);
  return selected;
}

function literalKind(sql: string): string | undefined {
  const value = literal(expression(sql), parameters);
  if (typeof value === 'object' && value !== null && 'kind' in value) {
    return value.kind;
  }
}

const parameters: SqlRow = [decimal('12.50')];

test('extracts scan literals from constants, parameters, casts, and intervals', () => {
  assert.equal(literal(expression('TRUE'), parameters), true);
  assert.equal(literal(expression('NULL'), parameters), null);
  assert.deepEqual(literal(expression('$1'), parameters), decimal('12.50'));
  assert.equal(literal(expression('-7'), parameters), -7);
  assert.equal(literal(expression('+7'), parameters), 7);
  assert.equal(literal(expression('-(7)'), parameters), -7);
  assert.equal(literal(expression('+(7)'), parameters), 7);
  assert.equal(literal(expression("'value'"), parameters), 'value');
  assert.equal(literalKind("INTERVAL '2' DAY"), 'interval');
  assert.equal(literalKind("CAST('2024-01-02' AS DATE)"), 'date');
  assert.equal(literal(expression('CAST(7 AS INT)'), parameters), 7);
  assert.equal(literal(expression('CAST(7 AS STRING)'), parameters), undefined);
  assert.equal(literal(expression('NOT TRUE'), parameters), undefined);
  assert.equal(literal(expression('+TRUE'), parameters), undefined);
  assert.equal(literal(expression('1 + 2'), parameters), undefined);
  assert.equal(literal(expression('-TRUE'), parameters), undefined);
  assert.equal(literal(expression('1 * 2'), parameters), undefined);
  assert.equal(
    literalKind("INTERVAL '2' DAY - INTERVAL '1' DAY"), 'interval',
  );
});

function column(
  type: ScopeColumn['type'],
  icebergType?: string,
): ScopeColumn {
  return { name: 'value', type, icebergType };
}

test('binds only exact string, boolean, date, integer, and decimal literals', () => {
  assert.equal(comparable(column('double'), 1.5, 'eq'), undefined);
  assert.equal(comparable(column('string'), 'plain', 'eq'), 'plain');
  assert.equal(comparable(column('string', 'uuid'), 'plain', 'eq'), undefined);
  const uuid = 'f79c3e09-677c-4bbd-a479-3f349cb785e7';
  assert.equal(comparable(column('string', 'uuid'), uuid, 'eq'), undefined);
  assert.equal(
    comparable(column('string', 'uuid'), uuid.toUpperCase(), 'eq'),
    undefined,
  );
  assert.equal(comparable(column('string'), '\uD800', 'eq'), undefined);
  assert.equal(comparable(column('boolean'), true, 'eq'), true);
  assert.equal(comparable(column('boolean'), true, 'lt'), undefined);
  assert.equal(comparable(column('boolean'), 1, 'eq'), undefined);

  assert.equal(
    comparable(column('date'), '2024-01-02', 'eq'),
    date('2024-01-02').day,
  );
  assert.equal(comparable(column('date'), date('1970-01-01'), 'lt'), 0);
  assert.equal(
    comparable(column('date'), date(minimumSigned32 - 1), 'eq'),
    undefined,
  );
  assert.equal(
    comparable(column('date'), date(maximumSigned32 + 1), 'eq'),
    undefined,
  );

  assert.equal(comparable(column('integer'), decimal('4.00'), 'eq'), 4);
  assert.equal(comparable(column('integer'), decimal('4.01'), 'eq'), undefined);
  assert.equal(comparable(column('integer'), '4', 'eq'), undefined);
  assert.equal(comparable(column('integer'), 2147483647, 'eq'), 2147483647);
  assert.equal(comparable(column('integer'), 2147483648, 'eq'), undefined);
  assert.equal(
    comparable(column('bigint'), 9007199254740993n, 'eq'),
    9007199254740993n,
  );
  assert.equal(
    comparable(column('bigint'), 9007199254740991, 'eq'),
    9007199254740991n,
  );
  assert.equal(
    comparable(column('bigint'), decimal('9007199254740992.5'), 'eq'),
    undefined,
  );

  assert.equal(
    comparable(column('decimal', 'decimal(8,2)'), decimal('1.2'), 'eq'),
    '1.20',
  );
  assert.equal(
    comparable(column('decimal', 'decimal(8,2)'), 3n, 'eq'),
    '3.00',
  );
  assert.equal(
    comparable(column('decimal', 'decimal(8,2)'), 4, 'eq'),
    '4.00',
  );
  assert.equal(comparable(column('decimal'), decimal('1.2'), 'eq'), undefined);
  assert.equal(
    comparable(column('decimal', 'decimal(2,1)'), decimal('123.4'), 'eq'),
    undefined,
  );
  assert.equal(
    comparable(column('decimal', 'decimal(8,2)'), '1.20', 'eq'),
    undefined,
  );
});

test('binds timestamps only when timezone and storage precision match', () => {
  const local = timestamp('2024-05-06T07:08:09.123456');
  const zoned = timestamp('2024-05-06T07:08:09.123456789Z');
  assert.equal(
    comparable(column('timestamp', 'timestamp'), local, 'eq'),
    local.epochNanoseconds / 1000n,
  );
  assert.equal(
    comparable(
      column('timestamp', 'timestamp'),
      '2024-05-06T07:08:09.123456',
      'eq',
    ),
    local.epochNanoseconds / 1000n,
  );
  assert.equal(
    comparable(column('timestamptz', 'timestamptz_ns'), zoned, 'eq'),
    zoned.epochNanoseconds,
  );
  assert.equal(
    comparable(column('timestamp', 'timestamp'), zoned, 'eq'),
    undefined,
  );
  assert.equal(
    comparable(column('timestamptz', 'timestamptz'), zoned, 'eq'),
    undefined,
  );
  assert.equal(comparable(column('timestamp'), local, 'eq'), undefined);
  assert.equal(
    comparable(
      column('timestamp', 'timestamp'),
      timestamp('2024-05-06T07:08:09.123456789'),
      'eq',
    ),
    undefined,
  );
  assert.equal(comparable(column('timestamp', 'timestamp'),
    timestamp((minimumSigned64 - 1n) * 1000n), 'eq'), undefined);
  assert.equal(comparable(column('timestamp', 'timestamp_ns'),
    timestamp(signed64Limit), 'eq'), undefined);
});
