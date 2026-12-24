import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { workload } from './orders-fixture.mjs';

const files = process.argv.slice(2);
assert.ok(files.length, 'Pass the JSONL results for one resource profile');
const groups = new Map();
const stats = (values) => {
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return {
    min: sorted[0],
    median: (sorted[mid] + sorted[sorted.length - 1 - mid]) / 2,
    max: sorted.at(-1),
  };
};
for (const path of files) {
  const [run, summary] = readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.ok(
    summary?.verified && run.exit.code === 0,
    'Unverified run ' + path,
  );
  const { size, trials, engine, records, startupMs } = run;
  assert.equal(summary.engine, engine);
  assert.equal(summary.size, size);
  assert.equal(summary.trials, trials);
  const { steps } = workload(size, trials);
  const phases = {};
  for (const { phase, expected } of steps) {
    const samples = records.filter((r) => r.phase === phase);
    assert.equal(samples.length, trials);
    if (expected) {
      for (const sample of samples) {
        assert.deepEqual(sample.result, expected);
      }
    }
    const times = samples.map((r) => r.ms);
    phases[phase] = {
      firstMs: times[0],
      allMs: stats(times),
      warmMs: trials > 1 ? stats(times.slice(1)) : null,
      cpuMs: stats(samples.map((r) => r.cpuMs)),
    };
  }
  const group = groups.get(size) ?? {};
  assert.ok(
    !group[engine],
    'Duplicate engine and size in one resource profile',
  );
  group[engine] = {
    startupMs,
    trials,
    phases,
    peakRssKiB: Math.max(...records.map((r) => r.peakRssKiB)),
    maxSampledHeap: Math.max(...records.map((r) => r.heap)),
    init: records.filter((r) =>
      ['imports', 'session', 'firstQuery'].includes(r.phase),
    ),
  };
  groups.set(size, group);
}
const results = [...groups].sort(([a], [b]) => a - b);
const crossovers = [];
for (const name of ['spark-sql', 'iceberg-sql']) {
  const previous = new Map();
  for (const [size, group] of results) {
    if (!group.java || !group[name]) {
      continue;
    }
    for (const [phase, java] of Object.entries(group.java.phases)) {
      const other = group[name].phases[phase];
      const winner = Math.sign(java.allMs.median - other.allMs.median);
      const prior = previous.get(phase);
      if (prior && winner && prior.winner !== winner) {
        crossovers.push({
          engine: name,
          phase,
          fromRows: prior.size,
          toRows: size,
          fasterAtUpperBound: winner > 0 ? name : 'java',
        });
      }
      if (winner) {
        previous.set(phase, { winner, size });
      }
    }
  }
}
console.log(JSON.stringify({ results, crossovers }, null, 2));
