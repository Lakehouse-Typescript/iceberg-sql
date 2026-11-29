import { RestCatalog, createHttpFileIO } from '/build/bundle.js';
import { scanArrow } from '/build/arrow.js';
import { SqlSession, icebergRestCatalog, icebergSource } from '/build/sql.js';
import { resultDigest } from './digest.mjs';
import { draftFields, draftRow, identifier, select } from './model.mjs';
import { daySelection, planSummary, readerCases } from './reader-cases.mjs';
import { sqlCases } from './sql-cases.mjs';

const writes = draftFields.map(({ name }) => name);
const descriptors = new Map([...sqlCases, ...readerCases]
  .map((workload) => [workload.id, workload]));

function rowsFromBatches(batches, columns) {
  return batches.flatMap(({ rowCount, columns: data }) =>
    Array.from({ length: rowCount }, (_, index) =>
      columns.map((column) => data[column][index])));
}

function sortedRows(rows) {
  return rows.sort((left, right) => left[0] - right[0]);
}

async function receivePreview(stream, count, mark) {
  const rows = [];
  for await (const row of stream) {
    rows.push(row);
    if (rows.length === count) {
      mark();
    }
  }
  return rows;
}

function connect({ remote, warehouse }) {
  const io = createHttpFileIO({
    writable: true,
    resolve(file) {
      if (file.startsWith(warehouse)) {
        return new URL('/objects/' + file.slice(warehouse.length), remote);
      }
      if (file.startsWith('s3://benchmark/')) {
        return new URL('/drafts/' + file.slice('s3://benchmark/'.length),
          remote);
      }
      throw new Error('Unexpected fixture location ' + file);
    },
  });
  return RestCatalog.connect(remote, { fileIO: () => io });
}

async function verifyDraft(catalog, name) {
  const table = await catalog.openTable(identifier(name));
  const rows = await Array.fromAsync(table.scan({ columns: writes }));
  rows.sort((left, right) => left.id - right.id);
  return select(rows, writes);
}

async function sqlAction(workload, config, catalog, draft) {
  const session = new SqlSession();
  if (workload.mode === 'write') {
    session.attachCatalog('lake', icebergRestCatalog(catalog), ['shop']);
    const sql = workload.sql.replace('INTO draft', `INTO ${draft}`);
    return {
      run: () => session.execute(sql),
      normalize: () => verifyDraft(catalog, draft),
    };
  }
  for (const name of workload.tables ?? ['events']) {
    const table = await catalog.openTable(identifier(name));
    session.register(name, icebergSource(table));
  }
  const options = { parameters: workload.parameters?.(config) };
  if (workload.mode === 'preview') {
    return {
      run: async (mark) => {
        const stream = await session.stream(workload.sql, options);
        return receivePreview(stream.rows, workload.previewRows, mark);
      },
      normalize: (rows) => rows,
    };
  }
  return { run: () => session.query(workload.sql, options),
    normalize: ({ rows }) => rows };
}

async function readerAction(workload, config, catalog, draft) {
  const id = identifier(workload.name ?? draft);
  if (workload.mode === 'connect') {
    return {
      run: async () => (await connect(config)).openTable(id),
      normalize: (table) => {
        const metadata = table.metadata;
        return [metadata['format-version'], metadata.snapshots.length,
          table.schema.fields.map(({ name }) => name)];
      },
    };
  }
  if (workload.mode === 'append') {
    const rows = Array.from({ length: workload.rows }, (_, id) => draftRow(id));
    return {
      run: () => catalog.append(id, rows),
      normalize: () => verifyDraft(catalog, draft),
    };
  }
  const table = await catalog.openTable(id);
  const { columns } = workload;
  const snapshotId = workload.historical
    ? BigInt(config.historicalSnapshot) : undefined;
  const options = { ...workload.options, columns, snapshotId };
  switch (workload.mode) {
    case 'plan':
      return { run: () => table.planFiles(options), normalize: planSummary };
    case 'replan':
      return {
        run: async () => {
          const plans = [];
          for (let day = 0; day < 8; day++) {
            plans.push(await table.planFiles(daySelection(day)));
          }
          return plans;
        },
        normalize: (plans) => plans.map(planSummary),
      };
    case 'count':
      return {
        run: () => table.countRows(options),
        normalize: (count) => count,
      };
    case 'preview':
      return {
        run: (mark) => receivePreview(table.scan(options), options.limit, mark),
        normalize: (rows) => select(rows, columns),
      };
    case 'columns':
      return {
        run: () => Array.fromAsync(table.scanColumns(options)),
        normalize: (batches) => sortedRows(rowsFromBatches(batches, columns)),
      };
    case 'arrow':
      return {
        run: () => Array.fromAsync(scanArrow(table, options)),
        normalize: (batches) => sortedRows(batches.flatMap((batch) => {
          const vectors = columns.map((column) => batch.getChild(column));
          return Array.from({ length: batch.numRows }, (_, index) =>
            vectors.map((vector) => vector.get(index)));
        })),
      };
    default:
      throw new Error(`Unexpected mode ${workload.mode}`);
  }
}

let sample;
globalThis.browserBench = {
  async prepare(id, config, draft) {
    const workload = descriptors.get(id);
    const catalog = workload.mode === 'connect' ? undefined :
      await connect(config);
    sample = await (id.startsWith('sql-') ? sqlAction : readerAction)(
      workload, config, catalog, draft,
    );
  },
  async measure() {
    const start = performance.now();
    let ready;
    sample.result = await sample.run(() => { ready = performance.now(); });
    const completionMs = performance.now() - start;
    return { ms: ready === undefined ? completionMs : ready - start,
      completionMs };
  },
  async verify() {
    const result = await sample.normalize(sample.result);
    sample = undefined;
    const digest = await resultDigest(result);
    const preview = Array.isArray(result) ? result.slice(0, 3) : result;
    return { digest, preview };
  },
};
