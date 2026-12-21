/// <reference types="node" />
import { SqlLimitError } from './limits.ts';
import { aggregateSpillLimit, workingMemory } from './working-memory.ts';
import type { SqlRow } from '../values/values.ts';
import { SqlError } from '../shared/errors.ts';

export interface SpillRow {
  readonly key: string;
  readonly row: SqlRow;
  readonly values?: SqlRow;
  readonly level?: number;
}

const pageBytes = 4096;
const maxCacheBytes = 256 * 1024;

function spillRuntime() {
  const runtime = Reflect.get(globalThis, 'process') as
    NodeJS.Process | undefined;
  const unsupported = () => new SqlError(
    'UNSUPPORTED_FEATURE', 'Aggregate spill requires Node.js SQLite',
  );
  if (!runtime?.versions?.node || runtime.versions.bun ||
      !runtime.getBuiltinModule) {
    throw unsupported();
  }
  const builtin = runtime.getBuiltinModule.bind(runtime);
  const sqlite = builtin('node:sqlite') as
    typeof import('node:sqlite') | undefined;
  if (!sqlite) {
    throw unsupported();
  }
  const { mkdtempSync, rmSync } = builtin('node:fs') as
    typeof import('node:fs');
  const { tmpdir } = builtin('node:os') as typeof import('node:os');
  const { join } = builtin('node:path') as typeof import('node:path');
  const { serialize, deserialize } = builtin('node:v8') as
    typeof import('node:v8');
  return { sqlite, mkdtempSync, rmSync, tmpdir, join, serialize, deserialize };
}

function checkedSpillWrite<T>(limit: number, work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (typeof error === 'object' && error !== null &&
        'errcode' in error && error.errcode === 13) {
      throw new SqlLimitError(
        'maxAggregateSpillBytes', limit, limit + 1,
        `Aggregate spill exceeds ${limit} bytes`, 'Aggregate',
      );
    }
    throw error;
  }
}

/** A temporary, key-ordered store for one aggregation. */
export function openAggregateSpill(signal?: AbortSignal) {
  const configuredLimit = aggregateSpillLimit(signal);
  if (configuredLimit === undefined) {
    throw new SqlError('INTERNAL_ERROR', 'Aggregate spill is not enabled');
  }
  const limit: number = configuredLimit;
  signal?.throwIfAborted();
  const {
    sqlite, mkdtempSync, rmSync, tmpdir, join, serialize, deserialize,
  } = spillRuntime();
  const budget = workingMemory(signal);
  const cacheMemory = budget?.reserve('Aggregate spill cache');
  const rowMemory = budget?.reserve('Aggregate spill row');
  const cacheBytes = Math.max(pageBytes, Math.min(
    maxCacheBytes, Math.floor((budget?.availableBytes ?? Infinity) / 8),
  ));
  cacheMemory?.adjust(cacheBytes);
  let directory: string | undefined;
  let database: InstanceType<typeof sqlite.DatabaseSync> | undefined;
  function close() {
    try {
      database?.close();
    } finally {
      try {
        if (directory) {
          rmSync(directory, { recursive: true, force: true });
        }
      } finally {
        rowMemory?.release();
        cacheMemory?.release();
      }
    }
  }
  try {
    directory = mkdtempSync(join(tmpdir(), 'sql-aggregate-'));
    database = new sqlite.DatabaseSync(join(directory, 'groups.db'));
    const db = database;
    const pages = Math.min(4_294_967_294, Math.floor(limit / pageBytes));
    checkedSpillWrite(limit, () => db.exec(`
      PRAGMA page_size = ${pageBytes};
      PRAGMA journal_mode = OFF;
      PRAGMA synchronous = OFF;
      PRAGMA temp_store = FILE;
      PRAGMA cache_size = -${Math.ceil(cacheBytes / 1024)};
      PRAGMA max_page_count = ${pages};
      CREATE TABLE rows (
        k BLOB NOT NULL, seq INTEGER NOT NULL, payload BLOB NOT NULL,
        PRIMARY KEY (k, seq)
      ) WITHOUT ROWID;
      BEGIN;
    `));
    const insert = db.prepare('INSERT INTO rows VALUES (?, ?, ?)');
    const read = db.prepare('SELECT k, payload FROM rows ORDER BY k, seq');
    let sequence = 0;
    let finished = false;
    return {
      add(key: string, row: SqlRow, values?: SqlRow, level?: number) {
        signal?.throwIfAborted();
        if (finished) {
          throw new SqlError('INTERNAL_ERROR', 'Aggregate spill is sealed');
        }
        try {
          rowMemory?.row(row, 256 + 2 * key.length);
          if (values) {
            rowMemory?.row(values, 0);
          }
          const payload = serialize({ row, values, level });
          rowMemory?.adjust(payload.byteLength);
          checkedSpillWrite(limit, () =>
            insert.run(Buffer.from(key, 'utf16le'), sequence++, payload),
          );
        } finally {
          rowMemory?.release();
        }
      },
      finish() {
        checkedSpillWrite(limit, () => db.exec('COMMIT'));
        finished = true;
      },
      *rows(): Generator<SpillRow, void, unknown> {
        if (!finished) {
          throw new SqlError('INTERNAL_ERROR', 'Aggregate spill is not sealed');
        }
        try {
          for (const record of read.iterate()) {
            signal?.throwIfAborted();
            rowMemory?.release();
            const { k, payload } = record;
            if (!(k instanceof Uint8Array) ||
                !(payload instanceof Uint8Array)) {
              throw new SqlError(
                'INTERNAL_ERROR', 'Invalid aggregate spill row',
              );
            }
            rowMemory?.adjust(k.byteLength + payload.byteLength + 256);
            const entry = deserialize(payload) as Omit<SpillRow, 'key'>;
            rowMemory?.row(entry.row, 0);
            if (entry.values) {
              rowMemory?.row(entry.values, 0);
            }
            const key = Buffer.from(k.buffer, k.byteOffset, k.byteLength)
              .toString('utf16le');
            yield { ...entry, key };
          }
        } finally {
          rowMemory?.release();
        }
      },
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
