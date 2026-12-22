/// <reference types="node" />
import { aggregateSpillLimit, workingMemory } from './working-memory.ts';
import type { SqlRow } from '../values/values.ts';
import { SqlError } from '../shared/errors.ts';
import {
  checkedSpillWrite, spillRuntime, spillPageBytes as pageBytes,
  spillCacheBytes as maxCacheBytes,
} from './sqlite-spill.ts';

function isSpillPayload(value: unknown): value is Omit<SpillRow, 'key'> {
  return typeof value === 'object' && value !== null &&
    'row' in value && Array.isArray(value.row) &&
    (!('values' in value) || value.values === undefined ||
      Array.isArray(value.values)) &&
    (!('level' in value) || value.level === undefined ||
      typeof value.level === 'number') &&
    (!('states' in value) || value.states === undefined ||
      (Array.isArray(value.states) && value.states.every(
        (state: unknown) => typeof state === 'object' && state !== null,
      )));
}

export interface SpillRow {
  readonly key: string;
  readonly row: SqlRow;
  readonly values?: SqlRow;
  readonly level?: number;
  readonly states?: readonly object[];
}

/** A temporary, key-ordered store for one aggregation. */
export function openAggregateSpill(signal?: AbortSignal) {
  const configuredLimit = aggregateSpillLimit(signal);
  if (configuredLimit === undefined) {
    throw new SqlError('INTERNAL_ERROR', 'Aggregate spill is not enabled');
  }
  const limit: number = configuredLimit;
  const checkedWrite = <T>(work: () => T) =>
    checkedSpillWrite('maxAggregateSpillBytes', limit, 'Aggregate', work);
  signal?.throwIfAborted();
  const {
    sqlite, mkdtempSync, rmSync, tmpdir, join, serialize, deserialize,
  } = spillRuntime('Aggregate');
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
      rowMemory?.release();
      cacheMemory?.release();
      if (directory) {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  }
  try {
    directory = mkdtempSync(join(tmpdir(), 'sql-aggregate-'));
    database = new sqlite.DatabaseSync(join(directory, 'groups.db'));
    const db = database;
    const pages = Math.min(4_294_967_294, Math.floor(limit / pageBytes));
    checkedWrite(() => db.exec(`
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
      add(
        key: string, row: SqlRow, values?: SqlRow, level?: number,
        states?: readonly object[],
      ) {
        signal?.throwIfAborted();
        if (finished) {
          throw new SqlError('INTERNAL_ERROR', 'Aggregate spill is sealed');
        }
        try {
          rowMemory?.row(row, 256 + 2 * key.length);
          if (values) {
            rowMemory?.row(values, 0);
          }
          const payload = serialize({ row, values, level, states });
          rowMemory?.adjust(payload.byteLength);
          checkedWrite(() =>
            insert.run(Buffer.from(key, 'utf16le'), sequence++, payload),
          );
        } finally {
          rowMemory?.release();
        }
      },
      finish() {
        checkedWrite(() => db.exec('COMMIT'));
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
            const entry: unknown = deserialize(payload);
            if (!isSpillPayload(entry)) {
              throw new SqlError('INTERNAL_ERROR', 'Invalid aggregate payload');
            }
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
