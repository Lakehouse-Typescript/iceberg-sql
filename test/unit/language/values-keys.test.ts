import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  interval,
  makeCalendarInterval,
} from '../../../src/values/interval.ts';
import {
  binary,
  date,
  decimal,
  file,
  keyPart,
  hashKey,
  pairHashKey,
  rowKey,
  time,
} from '../../../src/values/values.ts';
import type {
  SqlList,
  SqlMap,
  SqlStruct,
  SqlVariant,
} from '../../../src/values/values.ts';

test('encodes nested and temporal values as stable SQL keys', () => {
  assert.equal(keyPart(null), 'null');
  assert.equal(keyPart('text'), 'stext');
  assert.equal(keyPart(true), 'true');
  assert.equal(keyPart(false), 'false');
  assert.equal(keyPart(time(1n)), 'time1');
  assert.equal(keyPart(binary(new Uint8Array([0, 1, 255]))), 'binary0001ff');
  assert.equal(keyPart(date(0)), 'd0');
  assert.equal(
    keyPart({ kind: 'timestamp', epochNanoseconds: 1n, withTimeZone: true }),
    'z1',
  );
  assert.equal(
    keyPart({ kind: 'timestamp', epochNanoseconds: 1n, withTimeZone: false }),
    't1',
  );
  assert.equal(
    keyPart(interval(1n, 'interval year')),
    'calendar1:0:0',
  );
  assert.equal(
    keyPart(interval(1n, 'interval day')),
    'calendar0:0:1',
  );
  assert.equal(
    keyPart(makeCalendarInterval(1n, 2n, 3n)),
    'calendar1:2:3',
  );

  const struct: SqlStruct = {
    kind: 'struct', fields: { z: 1n, a: 2n, m: 3n },
  };
  const reorderedStruct: SqlStruct = {
    kind: 'struct', fields: { m: 3n, z: 1n, a: 2n },
  };
  assert.equal(keyPart(struct), keyPart(reorderedStruct));

  const list: SqlList = { kind: 'list', elements: [1n, 'x'] };
  assert.equal(keyPart(list), `list${rowKey([1n, 'x'])}`);

  const map: SqlMap = {
    kind: 'map', entries: [['b', 2n], ['a', 1n]],
  };
  const reorderedMap: SqlMap = {
    kind: 'map', entries: [['a', 1n], ['b', 2n]],
  };
  assert.equal(keyPart(map), keyPart(reorderedMap));

  const valueFile = file({
    uri: 'memory://object',
    offset: null,
    size: null,
    content_type: null,
    checksum: null,
    inline: null,
  });
  const variant: SqlVariant = {
    kind: 'variant', metadata: new Uint8Array(), value: new Uint8Array(),
  };
  assert.throws(
    () => keyPart(valueFile),
    /FILE values cannot be used as keys/,
  );
  assert.throws(
    () => keyPart(variant),
    /VARIANT values cannot be used as keys/,
  );
});

test('hashes exact numbers and packs only bounded numeric pairs', () => {
  const largeNumber = Number.MAX_SAFE_INTEGER + 1;
  const largeInteger = BigInt(largeNumber);
  assert.equal(keyPart(largeNumber), `n${largeInteger}`);
  assert.equal(hashKey(1), 1);
  assert.equal(hashKey(largeNumber), largeInteger);
  assert.equal(
    hashKey(BigInt(Number.MAX_SAFE_INTEGER)),
    Number.MAX_SAFE_INTEGER,
  );
  assert.equal(hashKey(largeInteger + 1n), largeInteger + 1n);
  assert.equal(hashKey(decimal('1.00')), 1);
  assert.equal(hashKey(decimal('1.25')), 'n1.25');
  assert.equal(hashKey(1e-7), 'n0.0000001');

  const radix = 2 ** 26;
  assert.equal(pairHashKey(1, 2), radix + 2);
  assert.equal(
    pairHashKey(-radix, -radix / 2),
    -radix * radix - radix / 2,
  );
  assert.equal(pairHashKey(1, radix / 2), rowKey([1, radix / 2]));
  assert.equal(pairHashKey(radix, 1), rowKey([radix, 1]));
  assert.equal(pairHashKey('left', 1), rowKey(['left', 1]));
  assert.equal(rowKey([]), '');
});

test('keeps decimal keys canonical across scales and signs', () => {
  const cases: [string, string][] = [
    ['0.000', 'n0'], ['-0.0100', 'n-0.01'], ['100.00', 'n100'],
    ['1.2300', 'n1.23'],
    ['-12345678901234567890.00100', 'n-12345678901234567890.001'],
  ];
  for (const [literal, expected] of cases) {
    assert.equal(keyPart(decimal(literal)), expected);
  }
  assert.equal(hashKey(decimal('1.000')), hashKey(1n));
  assert.equal(rowKey([decimal('1.2500'), 2n]), rowKey([1.25, 2]));
});
