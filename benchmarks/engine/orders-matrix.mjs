import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  openSync,
  closeSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { workload } from './orders-fixture.mjs';

const dir = fileURLToPath(new URL('.', import.meta.url));
const output = resolve(process.argv[2] ?? 'orders-' + Date.now());
const sizes = (process.env.SIZES ?? '100000,1000000').split(',').map(Number);
const trials = Number(process.env.TRIALS ?? 5);
const profile = process.env.PROFILE ?? 'default';
assert.ok(['default', 'matched'].includes(profile));
const matched = profile === 'matched';
const cpus = process.env.CPUS;
if (matched) {
  assert.match(
    cpus ?? '',
    /^\d+,\d+,\d+,\d+$/,
    'Set CPUS to four available CPUs',
  );
}
if (matched) {
  assert.equal(new Set(cpus.split(',')).size, 4);
}
for (const size of sizes) {
  workload(size, trials);
}
assert.equal(new Set(sizes).size, sizes.length);
mkdirSync(output);
const engines = ['java', 'iceberg-sql', 'spark-sql'];
const runs = [];
const manifest = {
  profile,
  cpus: matched ? cpus : undefined,
  sizes,
  trials,
  runs,
};
const save = () =>
  writeFileSync(
    join(output, 'matrix.json'),
    JSON.stringify(manifest, null, 2),
  );
save();
for (const size of sizes) {
  for (const engine of engines) {
    const stem = join(output, engine + '-' + size);
    const env = {
      ...process.env,
      ROWS: String(size),
      TRIALS: String(trials),
      SPARK_MASTER: 'local[4]',
    };
    if (matched) {
      env.NODE_OPTIONS = (
        (env.NODE_OPTIONS ?? '') + ' --max-old-space-size=4096'
      ).trim();
      env.SPARK_DRIVER_MEMORY = '4g';
    }
    const args =
      engine === 'java'
        ? ['bash', join(dir, 'run-java-orders.sh')]
        : [process.execPath, join(dir, 'orders.mjs'), engine];
    if (matched) {
      args.unshift('taskset', '-c', cpus);
    }
    const log = openSync(stem + '.jsonl', 'wx');
    const err = openSync(stem + '.log', 'wx');
    const run = { size, engine };
    runs.push(run);
    try {
      console.log('Starting', size, engine);
      const result = spawnSync(args[0], args.slice(1), {
        env,
        stdio: ['ignore', log, err],
      });
      run.status = result.status;
      run.signal = result.signal;
      if (result.error) {
        throw result.error;
      }
      if (result.status !== 0) {
        throw new Error('See ' + stem + '.log');
      }
      const lines = readFileSync(stem + '.jsonl', 'utf8')
        .trim()
        .split('\n');
      const verified = JSON.parse(lines.at(-1));
      assert.ok(
        verified.verified &&
          verified.size === size &&
          verified.engine === engine,
      );
      run.summary = verified.summary;
    } catch (error) {
      run.failure = String(error);
      process.exitCode = 1;
    } finally {
      closeSync(log);
      closeSync(err);
      save();
    }
  }
}
