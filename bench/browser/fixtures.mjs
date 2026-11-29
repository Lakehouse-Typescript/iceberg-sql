import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  accountCount, accountFields, days, deleteCount, draftFields, eventFields,
  eventRows, fileRows, isEqualityDeleted, isPositionDeleted, restoredRow,
  rowsPerDay, schema, segmentFor, shardCount,
} from './model.mjs';

const partitionSpec = {
  'spec-id': 0,
  fields: [
    { 'source-id': 2, 'field-id': 1000, name: 'day', transform: 'identity' },
  ],
};
const properties = {
  'write.parquet.compression-codec': 'snappy',
  'commit.manifest-merge.enabled': 'false',
};

export async function createFixtures(reader, directory) {
  const root = pathToFileURL(reader + '/');
  const { LocalTable } = await import(new URL('entrypoints/table.js', root));
  const { createMetadata, parseIcebergJson, stringifyIcebergJson } =
    await import(new URL('index.js', root));
  const tables = new Map();
  const create = (name, fields = eventFields, spec) => LocalTable.create(
    join(directory, name), schema(fields), {
      formatVersion: 2, durability: 'buffered', partitionSpec: spec, properties,
    },
  );
  function publish(name, table) {
    assert.equal(table.metadata['format-version'], 2);
    tables.set(name, {
      metadata: table.metadata, 'metadata-location': table.metadataLocation,
    });
  }

  let events = await create('events', eventFields, partitionSpec);
  let historicalSnapshot;
  for (let day = 0; day < days; day++) {
    events = await events.append(eventRows(day * rowsPerDay, rowsPerDay), {
      maxRowsPerFile: fileRows,
    });
    if (day + 1 === days / 2) {
      historicalSnapshot = String(events.metadata['current-snapshot-id']);
    }
  }
  publish('events', events);
  const accounts = await (await create('accounts', accountFields)).append(
    Array.from({ length: accountCount }, (_, account) => ({
      account, segment: segmentFor(account),
    })),
  );
  publish('accounts', accounts);

  let shards = await create('shards', eventFields, partitionSpec);
  for (let day = 0; day < shardCount; day++) {
    shards = await shards.append(eventRows(day * rowsPerDay, 128));
  }
  publish('shards', shards);

  const seed = eventRows(0, deleteCount);
  const position = await (await create('position')).append(seed, {
    maxRowsPerFile: fileRows,
  });
  const deletes = [];
  for (const { file } of await position.planFiles()) {
    const start = Buffer.from(file.lowerBounds.get(1)).readInt32LE();
    for (let offset = 0; offset < Number(file.recordCount); offset++) {
      if (isPositionDeleted(start + offset)) {
        deletes.push({ path: file.path, position: BigInt(offset) });
      }
    }
  }
  publish('position', await position.deletePositions(deletes));
  const equality = await (await create('equality')).append(seed, {
    maxRowsPerFile: fileRows,
  });
  const tombstones = seed.filter(({ id }) => isEqualityDeleted(id))
    .map(({ id }) => ({ id }));
  const deleted = await equality.deleteEqual(['id'], tombstones);
  publish('equality', await deleted.append([restoredRow]));

  function draft(name) {
    const location = `s3://benchmark/${name}`;
    const metadata = createMetadata(location, schema(draftFields), {
      formatVersion: 2, properties,
    });
    const state = { metadata, 'metadata-location': `${location}/metadata/v0` };
    tables.set(name, state);
    return state;
  }

  return {
    tables, draft, stringifyIcebergJson, parseIcebergJson, historicalSnapshot,
  };
}
