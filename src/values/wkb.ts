import { invalidArgument } from '../shared/errors.ts';
import { requireValue } from '../shared/require-value.ts';

const maximumDepth = 128;
const coordinateBytes = 8;

class WkbReader {
  readonly #bytes: Uint8Array;
  readonly #view: DataView;
  readonly #output: Uint8Array | undefined;
  readonly #target: DataView | undefined;
  readonly #little: boolean;
  readonly #geography: boolean;
  #offset = 0;

  constructor(bytes: Uint8Array, geography: boolean, little?: boolean) {
    this.#bytes = bytes;
    this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.#geography = geography;
    this.#little = little ?? true;
    if (little !== undefined) {
      this.#output = new Uint8Array(bytes.length);
      this.#target = new DataView(this.#output.buffer);
    }
  }

  #error(message: string, offset = this.#offset): never {
    throw invalidArgument(`Invalid WKB at byte ${offset}: ${message}`);
  }

  #need(bytes: number): void {
    if (bytes > this.#bytes.length - this.#offset) {
      this.#error('unexpected end of input');
    }
  }

  #uint32(little: boolean): number {
    this.#need(4);
    const value = this.#view.getUint32(this.#offset, little);
    this.#target?.setUint32(this.#offset, value, this.#little);
    this.#offset += 4;
    return value;
  }

  #count(little: boolean, minimumBytes: number): number {
    const offset = this.#offset;
    const count = this.#uint32(little);
    if (
      count > 0x7fffffff ||
      count > Math.floor((this.#bytes.length - this.#offset) / minimumBytes)
    ) {
      this.#error('invalid item count', offset);
    }
    return count;
  }

  #coordinate(little: boolean): number {
    this.#need(coordinateBytes);
    const offset = this.#offset;
    const value = this.#view.getFloat64(offset, little);
    if (!Number.isFinite(value) && !Number.isNaN(value)) {
      this.#error('invalid coordinate', offset);
    }
    if (this.#output) {
      for (let i = 0; i < coordinateBytes; i++) {
        const source = offset + (little === this.#little ? i : 7 - i);
        this.#output[offset + i] = requireValue(
          this.#bytes[source], 'Missing WKB coordinate byte',
        );
      }
    }
    this.#offset += coordinateBytes;
    return value;
  }

  #point(
    little: boolean,
    dimensions: number,
  ): readonly [number, number] {
    const offset = this.#offset;
    const x = this.#coordinate(little);
    const y = this.#coordinate(little);
    for (let i = 2; i < dimensions; i++) {
      this.#coordinate(little);
    }
    if (
      this.#geography &&
      (x < -180 || x > 180 || y < -90 || y > 90)
    ) {
      this.#error('geography coordinates are outside longitude/latitude bounds',
        offset);
    }
    return [x, y];
  }

  #ring(little: boolean, dimensions: number): void {
    const offset = this.#offset;
    const count = this.#count(little, dimensions * coordinateBytes);
    if (count < 4) {
      this.#error('a polygon ring needs at least four points', offset);
    }
    const first = this.#point(little, dimensions);
    let last = first;
    for (let i = 1; i < count; i++) {
      last = this.#point(little, dimensions);
    }
    if (first[0] !== last[0] || first[1] !== last[1]) {
      this.#error('polygon ring is not closed', offset);
    }
  }

  #geometry(depth: number, expected?: number, dimension?: number): void {
    if (depth > maximumDepth) {
      this.#error('geometry nesting is too deep');
    }
    this.#need(1);
    const offset = this.#offset++;
    const endian = this.#bytes[offset];
    if (endian !== 0 && endian !== 1) {
      this.#error('invalid byte order', offset);
    }
    if (this.#output) {
      this.#output[offset] = Number(this.#little);
    }
    const little = endian === 1;
    const encodedType = this.#uint32(little);
    const dimensionality = Math.floor(encodedType / 1000);
    const type = encodedType % 1000;
    if (
      dimensionality > 3 || type < 1 || type > 7 ||
      (expected !== undefined && type !== expected) ||
      (dimension !== undefined && dimensionality !== dimension)
    ) {
      this.#error('invalid or inconsistent geometry type', offset + 1);
    }
    const dimensions = 2 +
      (dimensionality === 3 ? 2 : Number(dimensionality > 0));
    if (type === 1) {
      this.#point(little, dimensions);
    } else if (type === 2) {
      const countOffset = this.#offset;
      const count = this.#count(little, dimensions * coordinateBytes);
      if (count === 1) {
        this.#error('a linestring needs zero or at least two points',
          countOffset);
      }
      for (let i = 0; i < count; i++) {
        this.#point(little, dimensions);
      }
    } else if (type === 3) {
      const count = this.#count(little, 4);
      for (let i = 0; i < count; i++) {
        this.#ring(little, dimensions);
      }
    } else {
      const count = this.#count(little, 5);
      const child = type === 7 ? undefined : type - 3;
      for (let i = 0; i < count; i++) {
        this.#geometry(depth + 1, child, dimensionality);
      }
    }
  }

  read(): Uint8Array | undefined {
    this.#geometry(0);
    if (this.#offset !== this.#bytes.length) {
      this.#error('trailing bytes');
    }
    return this.#output;
  }
}

export function validateWkb(bytes: Uint8Array, geography: boolean): void {
  new WkbReader(bytes, geography).read();
}

export function transcodeWkb(
  bytes: Uint8Array,
  geography: boolean,
  little: boolean,
): Uint8Array {
  return requireValue(
    new WkbReader(bytes, geography, little).read(),
    'Missing WKB output',
  );
}
