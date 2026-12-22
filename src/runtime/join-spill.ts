/// <reference types="node" />
import { SqlError } from '../shared/errors.ts';
import type { HashKey, SqlRow } from '../values/values.ts';
import { joinSpillLimit, workingMemory } from './working-memory.ts';
import {
  checkedSpillWrite, spillRuntime, spillPageBytes, spillCacheBytes,
} from './sqlite-spill.ts';

function isSqlRow(value: unknown): value is SqlRow {
  return Array.isArray(value);
}

function encodedKey(key: HashKey): Buffer {
  return Buffer.from(`${typeof key}:${key}`, 'utf16le');
}

/** Temporary indexed storage for the build side of a join. */
export function openJoinSpill(signal?: AbortSignal) {
  const limit = joinSpillLimit(signal);
  if (limit === undefined) {
    throw new SqlError('INTERNAL_ERROR', 'Join spill is not enabled');
  }
  signal?.throwIfAborted();
  const {
    sqlite, mkdtempSync, rmSync, tmpdir, join, serialize, deserialize,
  } = spillRuntime('Join');
  const budget = workingMemory(signal);
  const cache = budget?.reserve('Join spill cache');
  const row = budget?.reserve('Join spill row');
  const cacheBytes = Math.max(spillPageBytes, Math.min(
    spillCacheBytes, Math.floor((budget?.availableBytes ?? Infinity) / 8),
  ));
  cache?.adjust(cacheBytes);
  let directory: string | undefined;
  let database: InstanceType<typeof sqlite.DatabaseSync> | undefined;
  const checked = <T>(work: () => T) =>
    checkedSpillWrite('maxJoinSpillBytes', limit, 'Join', work);
  function close() {
    try {
      database?.close();
    } finally {
      try {
        if (directory) {
          rmSync(directory, { recursive: true, force: true });
        }
      } finally {
        row?.release();
        cache?.release();
      }
    }
  }
  try {
    directory = mkdtempSync(join(tmpdir(), 'sql-join-'));
    database = new sqlite.DatabaseSync(join(directory, 'join.db'));
    const db = database;
    const pages = Math.min(4_294_967_294, Math.floor(limit / spillPageBytes));
    checked(() => db.exec(`
      PRAGMA page_size = ${spillPageBytes};
      PRAGMA journal_mode = OFF;
      PRAGMA synchronous = OFF;
      PRAGMA temp_store = FILE;
      PRAGMA cache_size = -${Math.ceil(cacheBytes / 1024)};
      PRAGMA max_page_count = ${pages};
      CREATE TABLE rows (id INTEGER PRIMARY KEY, k BLOB, payload BLOB NOT NULL);
      CREATE INDEX lookup ON rows(k);
      CREATE TABLE matched (id INTEGER PRIMARY KEY);
      BEGIN;
    `));
    const insert = db.prepare('INSERT INTO rows(k, payload) VALUES (?, ?)');
    const lookup = db.prepare(
      'SELECT id, payload FROM rows WHERE k = ? ORDER BY id',
    );
    const mark = db.prepare('INSERT OR IGNORE INTO matched VALUES (?)');
    const unmatched = db.prepare(`
      SELECT id, payload FROM rows
      WHERE NOT EXISTS (SELECT 1 FROM matched WHERE matched.id = rows.id)
      ORDER BY id
    `);
    let sealed = false;
    function* decode(
      records: Iterable<Record<string, unknown>, void, unknown>,
    ) {
      for (const record of records) {
        signal?.throwIfAborted();
        const { id, payload } = record;
        if (typeof id !== 'number' || !(payload instanceof Uint8Array)) {
          throw new SqlError('INTERNAL_ERROR', 'Invalid join spill row');
        }
        try {
          row?.adjust(payload.byteLength + 256);
          const values: unknown = deserialize(payload);
          if (!isSqlRow(values)) {
            throw new SqlError('INTERNAL_ERROR', 'Invalid join spill payload');
          }
          row?.row(values, 0);
          yield { id, row: values };
        } finally {
          row?.release();
        }
      }
    }
    return {
      add(key: HashKey | null, values: SqlRow) {
        signal?.throwIfAborted();
        if (sealed) {
          throw new SqlError('INTERNAL_ERROR', 'Join spill is sealed');
        }
        try {
          row?.row(values, 256);
          const encoded = key === null ? null : encodedKey(key);
          const payload = serialize(values);
          row?.adjust(payload.byteLength + (encoded?.byteLength ?? 0));
          checked(() => insert.run(encoded, payload));
        } finally {
          row?.release();
        }
      },
      seal(trackMatches: boolean) {
        checked(() => db.exec(trackMatches ? 'COMMIT; BEGIN;' : 'COMMIT;'));
        sealed = true;
      },
      candidates(key: HashKey) {
        return decode(lookup.iterate(encodedKey(key)));
      },
      mark(id: number) {
        checked(() => mark.run(id));
      },
      unmatched() {
        return decode(unmatched.iterate());
      },
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
