/// <reference types="node" />
import { SqlError } from '../shared/errors.ts';
import type { SqlRow } from '../values/values.ts';
import { sortSpillLimit, workingMemory } from './working-memory.ts';
import {
  checkedSpillWrite, spillRuntime, spillPageBytes, spillCacheBytes,
} from './sqlite-spill.ts';

export interface SortSpillRow {
  readonly row: SqlRow;
  readonly keys: SqlRow;
  readonly position: number;
}

function isSortSpillRow(value: unknown): value is SortSpillRow {
  return typeof value === 'object' && value !== null &&
    'row' in value && Array.isArray(value.row) &&
    'keys' in value && Array.isArray(value.keys) &&
    'position' in value && Number.isSafeInteger(value.position);
}

/** Temporary storage for sorted runs. Each run is read in insertion order. */
export function openSortSpill(signal?: AbortSignal) {
  const limit = sortSpillLimit(signal);
  if (limit === undefined) {
    throw new SqlError('INTERNAL_ERROR', 'Sort spill is not enabled');
  }
  signal?.throwIfAborted();
  const { sqlite, mkdtempSync, rmSync, tmpdir, join, serialize, deserialize } =
    spillRuntime('Sort');
  const budget = workingMemory(signal);
  const cache = budget?.reserve('Sort spill cache');
  const cacheBytes = Math.max(spillPageBytes, Math.min(
    spillCacheBytes, Math.floor((budget?.availableBytes ?? Infinity) / 8),
  ));
  cache?.adjust(cacheBytes);
  let directory: string | undefined;
  let database: InstanceType<typeof sqlite.DatabaseSync> | undefined;
  let closed = false;
  const checked = <T>(work: () => T) =>
    checkedSpillWrite('maxSortSpillBytes', limit, 'Sort', work);
  function close() {
    if (closed) {return;}
    closed = true;
    try {
      database?.close();
    } finally {
      cache?.release();
      if (directory) {rmSync(directory, { recursive: true, force: true });}
    }
  }
  try {
    directory = mkdtempSync(join(tmpdir(), 'sql-sort-'));
    database = new sqlite.DatabaseSync(join(directory, 'runs.db'));
    const db = database;
    const pages = Math.min(4_294_967_294, Math.floor(limit / spillPageBytes));
    checked(() => db.exec(`
      PRAGMA page_size = ${spillPageBytes};
      PRAGMA journal_mode = OFF;
      PRAGMA synchronous = OFF;
      PRAGMA temp_store = FILE;
      PRAGMA cache_size = -${Math.ceil(cacheBytes / 1024)};
      PRAGMA max_page_count = ${pages};
      CREATE TABLE rows (
        run INTEGER NOT NULL, position INTEGER NOT NULL, payload BLOB NOT NULL,
        PRIMARY KEY (run, position)
      ) WITHOUT ROWID;
      BEGIN;
    `));
    const insert = db.prepare('INSERT INTO rows VALUES (?, ?, ?)');
    const remove = db.prepare('DELETE FROM rows WHERE run = ?');
    let nextRun = 0;
    return {
      startRun() {
        return nextRun++;
      },
      add(run: number, position: number, row: SortSpillRow) {
        signal?.throwIfAborted();
        const payload = serialize(row);
        checked(() => insert.run(run, position, payload));
      },
      *rows(run: number): Generator<SortSpillRow, void, unknown> {
        const read = db.prepare(
          'SELECT payload FROM rows WHERE run = ? ORDER BY position',
        );
        for (const record of read.iterate(run)) {
          signal?.throwIfAborted();
          if (!(record.payload instanceof Uint8Array)) {
            throw new SqlError('INTERNAL_ERROR', 'Invalid sort spill payload');
          }
          const row: unknown = deserialize(record.payload);
          if (!isSortSpillRow(row)) {
            throw new SqlError('INTERNAL_ERROR', 'Invalid sort spill row');
          }
          yield row;
        }
      },
      removeRun(run: number) {
        checked(() => remove.run(run));
      },
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
