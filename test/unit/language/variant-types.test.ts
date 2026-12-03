import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  decodeVariantPrimitive,
} from '../../../src/values/variant-primitive.ts';
import {
  readSigned,
  readUnsigned,
  unsignedWidth,
  writeSigned,
  writeUnsigned,
} from '../../../src/values/variant-types.ts';

test('reads signed and unsigned Variant integers in little-endian order', () => {
  const bytes = Uint8Array.of(0x34, 0x12, 0x80, 0xff);
  assert.equal(readUnsigned(bytes, 0, 2), 0x1234);
  assert.equal(readSigned(bytes, 0, 2), 0x1234n);
  assert.equal(readSigned(bytes, 2, 1), -128n);
  assert.equal(readSigned(bytes, 2, 2), -128n);
});

test('rejects invalid Variant integer ranges and offsets', () => {
  const bytes = Uint8Array.of(0, 1, 2, 3);
  const unsignedOffsets: readonly [number, number][] = [
    [0, 0],
    [0, 5],
    [-1, 1],
    [3, 2],
  ];
  for (const [offset, width] of unsignedOffsets) {
    assert.throws(() => readUnsigned(bytes, offset, width), {
      sqlCode: 'INVALID_ARGUMENT',
    });
  }
  const signedOffsets: readonly [number, number][] = [
    [0, 0],
    [-1, 1],
    [3, 2],
  ];
  for (const [offset, width] of signedOffsets) {
    assert.throws(() => readSigned(bytes, offset, width), {
      sqlCode: 'INVALID_ARGUMENT',
    });
  }

  for (const value of [-1, Number.NaN, 1.5, Number.POSITIVE_INFINITY]) {
    assert.throws(() => writeUnsigned(bytes, 0, 2, value), {
      sqlCode: 'INVALID_ARGUMENT',
    });
  }
  assert.throws(() => writeUnsigned(bytes, 0, 0, 1), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.throws(() => writeUnsigned(bytes, 0, 5, 1), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.throws(() => writeUnsigned(bytes, 0, 1, 256), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.throws(() => writeSigned(bytes, 0, 1, -129n), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.throws(() => writeSigned(bytes, 0, 1, 128n), {
    sqlCode: 'INVALID_ARGUMENT',
  });
});

test('writes fixed-width Variant integers and selects unsigned widths', () => {
  const bytes = new Uint8Array(4);
  writeUnsigned(bytes, 0, 3, 0xabcdef);
  assert.deepEqual(bytes.slice(0, 3), Uint8Array.of(0xef, 0xcd, 0xab));
  writeSigned(bytes, 0, 2, -32_768n);
  assert.deepEqual(bytes.slice(0, 2), Uint8Array.of(0x00, 0x80));
  writeSigned(bytes, 0, 2, 32_767n);
  assert.deepEqual(bytes.slice(0, 2), Uint8Array.of(0xff, 0x7f));

  assert.equal(unsignedWidth(0xff), 1);
  assert.equal(unsignedWidth(0x100), 2);
  assert.equal(unsignedWidth(0x1_0000), 3);
  assert.equal(unsignedWidth(0x1_000000), 4);
  assert.throws(() => unsignedWidth(0x1_00000000), {
    sqlCode: 'INVALID_ARGUMENT',
  });
});

test('rejects missing and unsupported Iceberg Variant primitive headers', () => {
  assert.throws(() => decodeVariantPrimitive(new Uint8Array()), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'Missing Iceberg Variant value',
  });
  assert.throws(() => decodeVariantPrimitive(Uint8Array.of(0x02)), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'Expected a primitive Iceberg Variant value',
  });
  assert.throws(() => decodeVariantPrimitive(Uint8Array.of(0xfc)), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'Unsupported Iceberg Variant type 63',
  });
});
