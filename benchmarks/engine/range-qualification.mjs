import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  access, mkdtemp, readFile, rename, rm, writeFile,
} from 'node:fs/promises';
import { availableParallelism, cpus, release, tmpdir, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

function configuration() {
  const size = Number(process.env.ROWS ?? 10_000_000);
  const trials = Number(process.env.TRIALS ?? 1);
  const warmup = Number(process.env.WARMUP ?? 0);
  assert.ok(Number.isSafeInteger(size) &&
    size >= 100 && size <= 1e9 && size % 100 === 0,
    'ROWS must be a multiple of 100 between 100 and 1 billion');
  assert.ok(Number.isSafeInteger(trials) && trials > 0);
  assert.ok(Number.isSafeInteger(warmup) && warmup >= 0);
  const n = BigInt(size);
  const count = n / 100n;
  const groups = Array.from({ length: 25 }, (_, i) => {
    const bucket = BigInt(i * 4);
    return [bucket, count,
      count * bucket + 100n * count * (count - 1n) / 2n].map(String);
  });
  return {
    size, trials, warmup,
    queries: [
      { phase: 'aggregate', sql: `SELECT count(*), sum(id) FROM range(${size})`,
        expected: [[n, n * (n - 1n) / 2n].map(String)] },
      { phase: 'filteredGroups',
        sql:
          `SELECT id % 100 AS bucket, count(*), sum(id) FROM range(${size}) ` +
          'WHERE id % 4 = 0 GROUP BY id % 100 ORDER BY bucket',
        expected: groups },
      { phase: 'topN',
        sql: `SELECT id FROM range(${size}) ORDER BY id DESC LIMIT 3`,
        expected: [[n - 1n], [n - 2n], [n - 3n]].map(row => row.map(String)) },
    ],
  };
}

async function runNode(engine, config, skip = 0) {
  const root = process.env.PROJECTS ??
    fileURLToPath(new URL('../../../', import.meta.url));
  const api =
    await import(pathToFileURL(resolve(root, engine, 'dist/index.js')).href);
  const session = new api.SqlSession();
  let index = 0;
  for (let trial = 0; trial < config.warmup + config.trials; trial++) {
    for (const query of config.queries) {
      if (index++ < skip) {continue;}
      const cpu = process.cpuUsage();
      const start = performance.now();
      const result = await session.query(query.sql);
      const ms = performance.now() - start;
      const used = process.cpuUsage(cpu);
      console.log('RANGE_BENCH ' + JSON.stringify({
        phase: query.phase, trial, ms, cpuMs: (used.user + used.system) / 1000,
        peakRssKiB: process.resourceUsage().maxRSS, runtime: process.version,
        rows: result.rows.map(row => row.map(String)),
      }));
    }
  }
}

async function runEngine(engine, config, path, onRecord, existing = []) {
  const here = fileURLToPath(new URL('.', import.meta.url));
  const args = engine === 'java'
    ? [join(process.env.SPARK_HOME ?? '', 'bin/spark-submit'), '--master',
        process.env.SPARK_MASTER ?? 'local[4]',
          '--conf', 'spark.ui.enabled=false',
        '--conf', 'spark.driver.host=127.0.0.1',
          '--conf', 'spark.driver.bindAddress=127.0.0.1',
        join(here, 'range-qualification.py'), path, String(existing.length)]
    : [process.execPath, fileURLToPath(import.meta.url),
      '--child', engine, path, String(existing.length)];
  const child = spawn(args[0], args.slice(1),
    { stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, SPARK_LOCAL_IP: '127.0.0.1' } });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  const records = [...existing];
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      if (!line.startsWith('RANGE_BENCH ')) {
        process.stderr.write(line + '\n');
        continue;
      }
      const record = JSON.parse(line.slice(12));
      const index = records.length;
      const query = config.queries[index % config.queries.length];
      assert.ok(query, 'Unexpected benchmark record');
      assert.equal(record.phase, query.phase);
      assert.equal(record.trial, Math.floor(index / config.queries.length));
      assert.deepEqual(record.rows, query.expected, `${engine} ${query.phase}`);
      const measurement = { ...record };
      delete measurement.rows;
      records.push(measurement);
      await onRecord(engine, measurement);
      process.stderr.write(
        `Verified ${engine} ${query.phase} trial ${record.trial}\n`,
      );
    }
    const exit = await done;
    assert.equal(exit.code, 0, `${engine} exited with ${JSON.stringify(exit)}`);
    assert.equal(records.length,
      (config.warmup + config.trials) * config.queries.length);
  } catch (error) {
    child.kill();
    await done.catch(() => undefined);
    throw error;
  }
  return { engine, verified: true, records };
}

if (process.argv[2] === '--child') {
  await runNode(process.argv[3], JSON.parse(await readFile(process.argv[4],
    'utf8')), Number(process.argv[5] ?? 0));
} else {
  const config = configuration();
  const engines = (process.env.ENGINES ??
    'java,iceberg-sql,spark-sql').split(',');
  assert.ok(engines.length && new Set(engines).size === engines.length &&
    engines.every(engine => ['java', 'iceberg-sql',
      'spark-sql'].includes(engine)));
  const output = process.argv[2];
  const partial = output && output + '.partial.json';
  const fingerprint = createHash('sha256').update(
    JSON.stringify({ config, engines })).digest('hex'
  );
  const resume = process.env.RESUME === '1';
  let progress = { size: config.size,
    trials: config.trials, warmup: config.warmup,
    fingerprint, complete: false, runs: [] };
  if (resume) {
    assert.ok(partial, 'Resume requires a report path');
    const saved = JSON.parse(await readFile(partial, 'utf8'));
    assert.equal(saved.size, config.size);
    assert.equal(saved.trials, config.trials);
    assert.equal(saved.warmup, config.warmup);
    assert.equal(saved.complete, false);
    if (saved.fingerprint) {assert.equal(saved.fingerprint, fingerprint);}
    else {process.stderr.write(
      'Resuming a legacy checkpoint without a configuration fingerprint\n');}
    assert.ok(Array.isArray(saved.runs) && saved.runs.length <= engines.length);
    const count = (config.warmup + config.trials) * config.queries.length;
    for (const [i, run] of saved.runs.entries()) {
      assert.equal(run.engine, engines[i]);
      assert.ok(Array.isArray(run.records) && run.records.length <= count);
      assert.equal(typeof run.verified, 'boolean');
      if (run.verified) {assert.equal(run.records.length, count);}
      else {assert.equal(i, saved.runs.length - 1);}
      for (const [index, record] of run.records.entries()) {
        assert.equal(record.phase,
          config.queries[index % config.queries.length].phase);
        assert.equal(record.trial, Math.floor(index / config.queries.length));
        assert.ok(Number.isFinite(record.ms) && record.ms >= 0);
        assert.ok(Number.isFinite(record.cpuMs) &&
          Number.isFinite(record.peakRssKiB));
      }
      // Require a clean exit even after the last record.
      if (!run.verified && run.records.length === count) {run.records.pop();}
    }
    progress = { ...saved, fingerprint };
  }
  if (partial) {
    try {
      await access(output);
      throw new Error('Report already exists: ' + output);
    } catch (error) {
      if (error.code !== 'ENOENT') {throw error;}
    }
    if (!resume) {await writeFile(partial,
      JSON.stringify(progress, null, 2) + '\n', { flag: 'wx' });}
  }
  const checkpoint = async (engine, record) => {
    if (!partial) {return;}
    let run = progress.runs.find(item => item.engine === engine);
    if (!run) {
      run = { engine, verified: false, records: [] };
      progress.runs.push(run);
    }
    run.records.push(record);
    const temporary = partial + '.' + process.pid + '.tmp';
    await writeFile(temporary, JSON.stringify(progress, null, 2) + '\n');
    await rename(temporary, partial);
  };
  const directory = await mkdtemp(join(tmpdir(), 'range-qualification-'));
  try {
    const path = join(directory, 'config.json');
    await writeFile(path, JSON.stringify(config));
    const runs = [];
    for (const engine of engines) {
      const saved = progress.runs.find(item => item.engine === engine);
      if (saved?.verified) {
        runs.push({ engine, verified: true, records: saved.records });
        continue;
      }
      process.stderr.write(`Running ${engine} at ${config.size} rows\n`);
      runs.push(await runEngine(engine, config,
        path, checkpoint, saved?.records));
      if (partial) {
        progress.runs.find(item => item.engine === engine).verified = true;
        const temporary = partial + '.' + process.pid + '.tmp';
        await writeFile(temporary, JSON.stringify(progress, null, 2) + '\n');
        await rename(temporary, partial);
      }
    }
    const summaries = Object.fromEntries(runs.map(({ engine, records }) => [
      engine, Object.fromEntries(config.queries.map(({ phase }) => {
        const samples = records.filter(record => record.phase === phase &&
          record.trial >= config.warmup);
        const times = samples.map(record => record.ms).sort((a, b) => a - b);
        const middle = Math.floor(times.length / 2);
        return [phase, { minMs: times[0], maxMs: times.at(-1),
          medianMs: (times[middle] + times[times.length - 1 - middle]) / 2,
          peakRssKiB: Math.max(...samples.map(record => record.peakRssKiB)) }];
      })),
    ]));
    const report = { size: config.size,
      trials: config.trials, warmup: config.warmup,
      ...(resume && { resumed: true }),
      master: process.env.SPARK_MASTER ?? 'local[4]',
      machine: { platform: process.platform,
        kernel: release(), cpu: cpus()[0]?.model,
        availableParallelism: availableParallelism(),
          totalMemoryBytes: totalmem() },
      queries: config.queries.map(({ phase, sql }) => ({ phase, sql })),
        runs, summaries };
    const json = JSON.stringify(report, null, 2) + '\n';
    if (output) {
      await writeFile(output, json, { flag: 'wx' });
      await rm(partial);
    } else {process.stdout.write(json);}
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
