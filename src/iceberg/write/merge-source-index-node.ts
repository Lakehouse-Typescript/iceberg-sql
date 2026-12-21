/// <reference types="node" />
import type { SQLOutputValue } from 'node:sqlite';
import { SqlError } from '../../shared/errors.ts';
import type {
  MemoryReservation, workingMemory,
} from '../../runtime/working-memory.ts';
import { openMergeSourceDatabase } from './merge-source-database.ts';
import type {
  MergeSourceIndex, MergeSourceKey, MergeSourceRow,
} from './merge-source-index.ts';

const matchChunkRows = 65_536;
const matchChunkBytes = 2 * matchChunkRows / 8 + 128;
const maxMatchStateBytes = 512 * 1024;

function matchState(
  budget: ReturnType<typeof workingMemory>,
  persist: (id: number, value: boolean) => void,
) {
  const memory = budget?.reserve('MERGE match state');
  const chunks = new Map<number, { changed: Uint8Array; values: Uint8Array }>();
  let bytes = 0;
  function location(id: number) {
    const row = id - 1;
    return {
      chunk: Math.floor(row / matchChunkRows),
      byte: Math.floor((row % matchChunkRows) / 8),
      mask: 1 << (row % 8),
    };
  }
  return {
    get(id: number, stored: boolean): boolean {
      const { chunk, byte, mask } = location(id);
      const state = chunks.get(chunk);
      return state && (state.changed[byte]! & mask) !== 0
        ? (state.values[byte]! & mask) !== 0
        : stored;
    },
    set(id: number, value: boolean): void {
      const { chunk, byte, mask } = location(id);
      let state = chunks.get(chunk);
      if (!state && bytes + matchChunkBytes <= maxMatchStateBytes &&
          (budget?.availableBytes ?? Infinity) >= matchChunkBytes) {
        memory?.adjust(matchChunkBytes);
        state = {
          changed: new Uint8Array(matchChunkRows / 8),
          values: new Uint8Array(matchChunkRows / 8),
        };
        chunks.set(chunk, state);
        bytes += matchChunkBytes;
      }
      if (!state) {
        persist(id, value);
        return;
      }
      state.changed[byte] = state.changed[byte]! | mask;
      state.values[byte] = value
        ? state.values[byte]! | mask : state.values[byte]! & ~mask;
    },
    close(): void {
      chunks.clear();
      memory?.release();
    },
  };
}

function encodedKey(key: MergeSourceKey): Uint8Array {
  if (typeof key === 'string') {
    return Buffer.concat([Buffer.from('s'), Buffer.from(key, 'utf16le')]);
  }
  let prefix: string;
  switch (typeof key) {
    case 'number': prefix = 'n'; break;
    case 'bigint': prefix = 'i'; break;
    case 'boolean': prefix = 'b'; break;
    case 'symbol': prefix = 'z'; break;
    default: prefix = 'u';
  }
  return Buffer.from(prefix + (typeof key === 'symbol' ? '' : String(key)));
}

function sourceRowDecoder(
  source: NonNullable<ReturnType<typeof openMergeSourceDatabase>>,
  matches: ReturnType<typeof matchState>,
  readMemory: MemoryReservation | undefined,
) {
  const { deserialize, statements: { setPatch } } = source;
  return (record: Record<string, SQLOutputValue>): MergeSourceRow => {
    const payload = record.payload;
    const id = record.id;
    if (!(payload instanceof Uint8Array) || typeof id !== 'number') {
      throw new SqlError(
        'INTERNAL_ERROR', 'Invalid temporary MERGE source row',
      );
    }
    readMemory?.adjust(2 * payload.byteLength + 128);
    const entry = deserialize(payload) as MergeSourceRow;
    let storedMatch = record.matched === 1;
    let patch = typeof record.patch === 'string'
      ? JSON.parse(record.patch) as string[] : undefined;
    Object.defineProperty(entry, 'matched', {
      enumerable: true,
      get: () => matches.get(id, storedMatch),
      set(value: boolean) {
        if (value !== matches.get(id, storedMatch)) {
          matches.set(id, value);
          storedMatch = value;
        }
      },
    });
    Object.defineProperty(entry, 'patchKeys', {
      enumerable: true,
      get: () => patch,
      set(value: string[] | undefined) {
        if (value !== patch) {
          setPatch.run(value === undefined ? null : JSON.stringify(value), id);
          patch = value;
        }
      },
    });
    return entry;
  };
}

function sourceKeyEncoder(
  symbols: Map<symbol, number>,
  memory: MemoryReservation | undefined,
) {
  return (key: MergeSourceKey, create: boolean): Uint8Array | undefined => {
    if (typeof key !== 'symbol') {
      return encodedKey(key);
    }
    let id = symbols.get(key);
    if (id === undefined && create) {
      memory?.adjust(96);
      id = symbols.size;
      symbols.set(key, id);
    }
    return id === undefined ? undefined : Buffer.from(`z${id}`);
  };
}

export function createDiskMergeSourceIndex(
  budget: ReturnType<typeof workingMemory>,
  signal?: AbortSignal,
): MergeSourceIndex | undefined {
  signal?.throwIfAborted();
  const cacheLimit = Math.max(4096, Math.min(
    512 * 1024, Math.floor((budget?.availableBytes ?? Infinity) / 2),
  ));
  const source = openMergeSourceDatabase(cacheLimit);
  if (!source) {
    return;
  }
  const { database, statements, serialize } = source;
  const { addKey, addRow, byKey, all, first, setMatched } = statements;
  const cacheMemory = budget?.reserve('MERGE source cache');
  const readMemory = budget?.reserve('MERGE source rows');
  const symbolMemory = budget?.reserve('MERGE source keys');
  const symbols = new Map<symbol, number>();
  const matches = matchState(
    budget, (id, value) => setMatched.run(value ? 1 : 0, id),
  );
  const decode = sourceRowDecoder(source, matches, readMemory);
  let size = 0;
  let cacheBytes = 0;
  let storedBytes = 0;
  let closed = false;

  const encode = sourceKeyEncoder(symbols, symbolMemory);

  function* readRows(
    statement: ReturnType<typeof database.prepare>,
    key?: Uint8Array,
  ): Iterable<MergeSourceRow> {
    readMemory?.release();
    try {
      const records =
        key === undefined ? statement.iterate() : statement.iterate(key);
      for (const record of records) {
        signal?.throwIfAborted();
        readMemory?.release();
        yield decode(record);
      }
    } finally {
      readMemory?.release();
    }
  }

  return {
    get size() { return size; },
    add(key, entry) {
      signal?.throwIfAborted();
      const encoded = entry.matchable ? encode(key, true)! : null;
      const payload = serialize({
        row: entry.row, values: entry.values, matchable: entry.matchable,
      });
      const writeMemory = budget?.reserve('MERGE source write');
      writeMemory?.adjust(2 * payload.byteLength + 128);
      let isFirst: number;
      try {
        isFirst = encoded === null ? 0 : Number(addKey.run(encoded).changes);
        addRow.run(
          encoded, isFirst, payload, entry.matched ? 1 : 0,
          entry.patchKeys === undefined
            ? null : JSON.stringify(entry.patchKeys),
        );
      } finally {
        writeMemory?.release();
      }
      if (encoded === null || isFirst) {
        size += 1;
      }
      storedBytes += payload.byteLength + (encoded?.byteLength ?? 0) + 64;
      const nextCacheBytes = Math.min(storedBytes, cacheLimit);
      cacheMemory?.adjust(nextCacheBytes - cacheBytes);
      cacheBytes = nextCacheBytes;
    },
    get(key) {
      signal?.throwIfAborted();
      readMemory?.release();
      const encoded = encode(key, false);
      if (!encoded) {
        return;
      }
      const matches: MergeSourceRow[] = [];
      for (const record of byKey.iterate(encoded)) {
        signal?.throwIfAborted();
        matches.push(decode(record));
      }
      return matches.length ? matches : undefined;
    },
    *matches(key) {
      const encoded = encode(key, false);
      if (encoded !== undefined) {
        yield* readRows(byKey, encoded);
      }
    },
    rows() { return readRows(all); },
    representatives() { return readRows(first); },
    finishInput() { database.exec('COMMIT; BEGIN;'); },
    close() {
      if (closed) {
        return;
      }
      closed = true;
      try { source.close(); }
      finally {
        cacheMemory?.release();
        readMemory?.release();
        symbolMemory?.release();
        matches.close();
        symbols.clear();
      }
    },
  };
}
