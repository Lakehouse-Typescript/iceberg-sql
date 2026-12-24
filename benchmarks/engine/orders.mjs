import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { orders, schema, workload } from './orders-fixture.mjs';

const [engine, arg, folder] = process.argv.slice(2);
assert.ok(['java', 'iceberg-sql', 'spark-sql'].includes(engine));
const config = workload(
  Number(process.env.ROWS ?? 1000000),
  Number(process.env.TRIALS ?? 5),
);
const { size, trials, steps } = config;
const root =
  process.env.PROJECTS ??
  fileURLToPath(new URL('../../../', import.meta.url));
const entry = (name, file) =>
  import(pathToFileURL(resolve(root, name, 'dist', file)).href);

async function runNode() {
  console.log('READY');
  async function timed(phase, fn) {
    const cpu = process.cpuUsage();
    const start = performance.now();
    const result = await fn();
    const ms = performance.now() - start;
    const { user, system } = process.cpuUsage(cpu);
    console.log(
      'ORDERS ' +
        JSON.stringify({
          phase,
          ms,
          cpuMs: (user + system) / 1000,
          heap: process.memoryUsage().heapUsed,
          peakRssKiB: process.resourceUsage().maxRSS,
          result,
        }),
    );
  }
  let api, LocalTable, session;
  await timed('imports', async () => {
    api = await entry(engine, 'index.js');
    ({ LocalTable } = await entry(
      'iceberg-typescript',
      'entrypoints/table.js',
    ));
  });
  await timed('session', async () => {
    session = new api.SqlSession();
  });
  await timed('firstQuery', async () =>
    Number((await session.query('SELECT 1')).rows[0][0]),
  );
  const text = (v) =>
    v?.kind === 'decimal' ? api.formatDecimal(v) : String(v);
  for (let trial = 0; trial < trials; trial++) {
    const dir = join(folder, String(trial));
    const create = (name) =>
      LocalTable.create(join(dir, name), schema, {
        formatVersion: 2,
        properties: { 'write.parquet.compression-codec': 'snappy' },
      });
    let table = await create('orders');
    let direct = await create('direct_orders');
    let snapshot;
    const db = new api.SqlSession();
    const register = (name, value) =>
      db.register(name, api.writableIcebergSource(value));
    register('orders', table);
    for (const { phase, sql, mutation } of steps) {
      await timed(phase, async () => {
        if (phase === 'append') {
          direct = await direct.append(orders(size), {
            maxRowsPerFile: 1000000,
          });
        } else if (mutation) {
          await db.execute(sql);
        } else {
          return (
            await db.query(sql.replace('__SNAPSHOT__', String(snapshot)))
          ).rows.map((r) => r.map(text));
        }
        return [];
      });
      if (!mutation) {
        continue;
      }
      if (phase === 'append') {
        register('direct_orders', direct);
      } else {
        table = await LocalTable.open(join(dir, 'orders'));
        if (phase === 'insert') {
          snapshot = table.currentSnapshot()['snapshot-id'];
        }
      }
      const current = phase === 'append' ? direct : table;
      const tasks = await current.planFiles();
      console.log(
        'FILES ' +
          JSON.stringify({
            phase,
            files: tasks.length,
            bytes: tasks.reduce(
              (sum, task) => sum + Number(task.file.fileSize),
              0,
            ),
            snapshots: current.metadata.snapshots.length,
          }),
      );
    }
    await rm(dir, { recursive: true, force: true });
  }
}

async function compare(work) {
  const java = engine === 'java';
  const path = join(work, 'fixture.json');
  await writeFile(path, JSON.stringify(config));
  const master = process.env.SPARK_MASTER ?? 'local[4]';
  assert.match(master, /^local\[(?:\*|[1-9]\d*)\]$/);
  const args = java
    ? [
        '--class',
        'OrdersBench',
        '--master',
        master,
        '--jars',
        process.env.ICEBERG_RUNTIME,
        '--conf',
        'spark.driver.host=127.0.0.1',
        '--conf',
        'spark.driver.bindAddress=127.0.0.1',
        '--conf',
        'spark.ui.enabled=false',
        arg,
        path,
        pathToFileURL(join(work, 'warehouse')).href,
      ]
    : [fileURLToPath(import.meta.url), engine, 'child', work];
  const start = performance.now();
  const child = spawn(
    java
      ? join(process.env.SPARK_HOME, 'bin/spark-submit')
      : process.execPath,
    args,
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const done = new Promise((resolve) => {
    child.once('error', (error) => resolve({ error }));
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  const records = [],
    files = [];
  let startupMs;
  for await (const line of createInterface({ input: child.stdout })) {
    if (line === 'READY') {
      startupMs = performance.now() - start;
    } else if (line.startsWith('ORDERS ')) {
      records.push(JSON.parse(line.slice(7)));
    } else if (line.startsWith('FILES ')) {
      files.push(JSON.parse(line.slice(6)));
    } else {
      console.error(line);
    }
  }
  const exit = await done;
  console.log(
    JSON.stringify({
      engine,
      size,
      trials,
      master: java ? master : undefined,
      startupMs,
      exit,
      wallMs: performance.now() - start,
      records,
      files,
    }),
  );
  if (exit.error) {
    throw exit.error;
  }
  assert.equal(exit.code, 0);
  assert.ok(startupMs > 0);
  assert.equal(records.find((r) => r.phase === 'firstQuery').result, 1);
  const runs = records.filter((r) => steps.some((s) => s.phase === r.phase));
  assert.equal(runs.length, trials * steps.length);
  const summary = {};
  for (const [index, step] of steps.entries()) {
    const samples = [];
    for (let trial = 0; trial < trials; trial++) {
      const record = runs[trial * steps.length + index];
      assert.equal(record.phase, step.phase);
      if (!step.mutation) {
        assert.deepEqual(
          record.result,
          step.expected,
          step.phase + ' trial ' + trial,
        );
      }
      samples.push(record.ms);
    }
    samples.sort((a, b) => a - b);
    const middle = Math.floor(trials / 2);
    summary[step.phase] = {
      min: samples[0],
      max: samples.at(-1),
      median: (samples[middle] + samples[trials - 1 - middle]) / 2,
    };
  }
  assert.equal(files.length, trials * steps.filter((s) => s.mutation).length);
  console.log(
    JSON.stringify({ engine, size, trials, verified: true, summary }),
  );
}

if (arg === 'child') {
  await runNode();
} else {
  const work = await mkdtemp(join(tmpdir(), 'orders-bench-'));
  try {
    await compare(work);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
