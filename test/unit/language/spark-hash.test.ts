import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sparkHashCall } from '../../../src/expression/spark-hash.ts';
import type { ScalarCall } from '../../../src/expression/scalar-signature.ts';
import type { SqlType, SqlValue } from '../../../src/values/values.ts';
import {
  binary,
  date,
  decimal,
  file,
  time,
} from '../../../src/values/values.ts';
import {
  interval,
  makeCalendarInterval,
} from '../../../src/values/interval.ts';
import { orderedStruct } from '../../../src/values/struct-order.ts';
import { timestamp } from '../../../src/values/timestamp.ts';
import { encodeJsonVariant } from '../../../src/values/variant.ts';

function hashCall(name: string, args: readonly SqlType[]): ScalarCall {
  const result = sparkHashCall(name, args);
  assert(result, `Expected hash function ${name}`);
  return result;
}

test('hashes primitive and nested Spark SQL values', () => {
  const values: readonly (readonly [SqlType, SqlValue])[] = [
    ['boolean', true],
    ['boolean', false],
    ['string', 'hello'],
    ['integer', -123],
    ['double', -0],
    ['double', 1.5],
    ['bigint', 9_007_199_254_740_993n],
    ['date', date('1969-12-31')],
    ['timestamp', timestamp('1969-12-31T23:59:59.999999999')],
    ['timestamp', timestamp('1970-01-01T00:00:00.000000001')],
    ['decimal', decimal('-12.30')],
    ['decimal', decimal('1000000000000000001')],
    ['interval day', interval(-86_400_000_000n, 'interval day')],
    ['interval year', interval(1n, 'interval year')],
    ['calendar_interval', makeCalendarInterval(14n, 2n, 3n)],
    ['time', time(123_456n)],
    ['binary', binary(Uint8Array.of(1, 2, 3))],
    ['variant', encodeJsonVariant('{"value":1}')],
    ['list', { kind: 'list', elements: [1, 'x', null] }],
    ['struct', orderedStruct([['first', 1], ['second', 'x']])],
    ['map', { kind: 'map', entries: [['x', 1], ['y', null]] }],
  ];
  for (const [type, value] of values) {
    assert.equal(typeof hashCall('hash', [type]).evaluate([value]), 'number');
  }
  assert.equal(hashCall('hash', ['string']).evaluate([null]), 42);
  assert.throws(
    () => hashCall('hash', ['file']).evaluate([file({
      uri: null,
      offset: null,
      size: null,
      content_type: null,
      checksum: null,
      inline: null,
    })]),
    { sqlCode: 'INVALID_ARGUMENT' },
  );
  assert.throws(() => hashCall('hash', []).evaluate([]), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  const unknownHash = sparkHashCall('hash', ['unknown']);
  assert(unknownHash);
  assert.throws(() => unknownHash.evaluate([
    { kind: 'unsupported' } as unknown as SqlValue,
  ]), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'HASH does not support this value',
  });
});

test('hashes strings and binary data with MD5 and SHA-2 variants', () => {
  const md5 = hashCall('md5', ['string']);
  assert.equal(
    md5.evaluate(['abc']),
    '900150983cd24fb0d6963f7d28e17f72',
  );
  assert.equal(
    hashCall('md5', ['binary']).evaluate([binary(Uint8Array.of(97, 98, 99))]),
    '900150983cd24fb0d6963f7d28e17f72',
  );
  const sha2 = hashCall('sha2', ['string', 'integer']);
  assert.equal(
    sha2.evaluate(['abc', 256]),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
  for (const [bits, length] of [
    [0, 64],
    [224, 56],
    [256, 64],
    [384, 96],
    [512, 128],
  ] as const) {
    const digest = sha2.evaluate(['abc', bits]);
    assert.equal(typeof digest, 'string');
    assert.equal(digest.length, length);
  }
  const bigintDigest = hashCall('sha2', ['string', 'bigint'])
    .evaluate(['abc', 256n]);
  assert.equal(typeof bigintDigest, 'string');
  if (typeof bigintDigest === 'string') {
    assert.equal(bigintDigest.length, 64);
  }
  assert.equal(sha2.evaluate(['abc', 128]), null);
  assert.equal(sha2.evaluate([null, 256]), null);
  assert.throws(() => md5.evaluate([decimal('1')]), {
    sqlCode: 'INVALID_ARGUMENT',
  });
});

test('validates Spark hash function names and argument types', () => {
  assert.equal(sparkHashCall('unknown_hash', []), undefined);
  assert.throws(() => sparkHashCall('md5', []), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.throws(() => sparkHashCall('md5', ['integer']), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.throws(() => sparkHashCall('sha2', ['string']), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.throws(() => sparkHashCall('sha2', ['integer', 'string']), {
    sqlCode: 'INVALID_ARGUMENT',
  });
});
