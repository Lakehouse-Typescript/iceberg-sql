import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import {
  isList,
  isNumber,
  isRecord,
  isString,
  parseJson,
} from '../fixture-data.ts';

interface Report {
  engine: string;
  version: string;
  scale: number;
  cores: number;
  affinity?: string;
  maximumBackgroundCores?: number;
  pairId?: string;
  fixtureSha256: string;
  warmup: number;
  repeat: number;
  queries: {
    name: string;
    samplesMs: number[];
    peakRssKiB?: number;
    error?: string | null;
  }[];
}

const {
  values,
  positionals: [sqlPath, sparkPath, ...extra],
} = parseArgs({
  allowPositionals: true,
  options: {
    baseline: { type: 'string' },
    'require-memory': { type: 'boolean' },
    'paired-speedup': { type: 'boolean' },
  },
});
if (!sqlPath || !sparkPath || extra.length) {
  throw new Error(
    'Usage: compare.ts <iceberg-sql.json> <spark.json> ' +
      '[--baseline <iceberg-sql-baseline.json>] [--require-memory] ' +
      '[--paired-speedup]',
  );
}

function isQueryReport(value: unknown): value is Report['queries'][number] {
  return (
    isRecord(value) &&
    isString(value.name) &&
    isList(value.samplesMs) &&
    value.samplesMs.every(isNumber) &&
    (value.peakRssKiB === undefined ||
      (isNumber(value.peakRssKiB) &&
        Number.isSafeInteger(value.peakRssKiB) &&
        value.peakRssKiB > 0)) &&
    (value.error == null || isString(value.error))
  );
}

function isReport(value: unknown): value is Report {
  return (
    isRecord(value) &&
    isString(value.engine) &&
    isString(value.version) &&
    isString(value.fixtureSha256) &&
    (value.affinity === undefined || isString(value.affinity)) &&
    (value.pairId === undefined || isString(value.pairId)) &&
    (value.maximumBackgroundCores === undefined ||
      isNumber(value.maximumBackgroundCores)) &&
    [value.scale, value.cores, value.warmup, value.repeat].every(isNumber) &&
    isList(value.queries) &&
    value.queries.every(isQueryReport)
  );
}

async function load(path: string): Promise<Report> {
  const report = parseJson(await readFile(path, 'utf8'));
  assert(isReport(report), `Invalid workload report: ${path}`);
  return report;
}
const [sql, spark, baseline] = await Promise.all([
  load(sqlPath),
  load(sparkPath),
  values.baseline ? load(values.baseline) : undefined,
]);
assert.equal(sql.engine, 'iceberg-sql');
assert.equal(spark.engine, 'spark');
if (baseline) {
  assert.equal(baseline.engine, 'iceberg-sql');
}
assert.equal(sql.scale, 1);
assert(sql.cores > 0 && sql.warmup >= 0 && sql.repeat > 0);
assert.match(sql.fixtureSha256, /^[\da-f]{64}$/);
const fields: readonly (keyof Report)[] = [
  'scale',
  'cores',
  'fixtureSha256',
  'warmup',
  'repeat',
];
for (const report of baseline ? [spark, baseline] : [spark]) {
  for (const field of fields) {
    assert.equal(report[field], sql[field], field);
  }
  if (report.affinity && sql.affinity) {
    assert.equal(report.affinity, sql.affinity, 'CPU affinity');
  }
  assert.equal(
    report.maximumBackgroundCores ?? 0,
    sql.maximumBackgroundCores ?? 0,
    'Background CPU limit',
  );
}
assert.equal(sql.pairId || '', spark.pairId || '', 'Paired run');
const pairedSpeedup = values['paired-speedup'];
if (pairedSpeedup) {
  assert(sql.pairId, 'Median paired speedup requires a paired run');
}

function median(sorted: readonly number[]): number {
  const lower = sorted[Math.floor((sorted.length - 1) / 2)];
  const upper = sorted[Math.floor(sorted.length / 2)];
  assert(lower !== undefined && upper !== undefined);
  return (lower + upper) / 2;
}

function summarize(report: Report) {
  const queries = report.queries.toSorted((a, b) =>
    a.name.localeCompare(b.name),
  );
  assert.deepEqual(
    queries.map(({ name }) => name.slice(0, 2)),
    Array.from({ length: 20 }, (_, i) => String(i + 1).padStart(2, '0')),
  );
  return queries.map(({ name, samplesMs, peakRssKiB, error }) => {
    assert(error == null, `${report.engine} ${name}: ${error}`);
    assert.equal(
      samplesMs.length,
      report.repeat,
      `${report.engine} ${name} sample count`,
    );
    assert(
      samplesMs.every((sample) => Number.isFinite(sample) && sample > 0),
      `${report.engine} ${name} sample values`,
    );
    const sorted = samplesMs.toSorted((a, b) => a - b);
    const p95 = sorted[Math.ceil(0.95 * sorted.length) - 1];
    assert(p95 !== undefined);
    return { name, median: median(sorted), p95, peakRssKiB, samplesMs };
  });
}

const left = summarize(sql),
  right = summarize(spark),
  control = baseline ? summarize(baseline) : undefined;
const behind: string[] = [];
let fasterMedianCount = 0;
const usesMoreMemory: string[] = [];
const compareMemory = values['require-memory'] ||
  [...left, ...right].some(({ peakRssKiB }) => peakRssKiB !== undefined);
let sumSql = 0,
  sumSpark = 0,
  sumBaseline = 0,
  logSpeedupSum = 0;
console.log(
  'Workload                             SQL ms   Spark ms   ' +
    'SQL p95   Spark p95   ' +
    (pairedSpeedup ? 'Paired x' : 'Speedup') +
    (control ? '   Baseline ms' : '') +
    (compareMemory ? '   SQL MiB   Spark MiB' : ''),
);
const ms = (value: number) => value.toFixed(2).padStart(10);
for (const [index, current] of left.entries()) {
  const competitor = right[index];
  const controlTiming = control?.[index];
  assert(competitor);
  assert.equal(competitor.name, current.name);
  if (control) {
    assert.equal(controlTiming?.name, current.name);
  }
  const medianSpeedup = competitor.median / current.median;
  fasterMedianCount += medianSpeedup > 1 ? 1 : 0;
  const speedup = pairedSpeedup
    ? median(competitor.samplesMs.map((sample, index) => {
        const sqlSample = current.samplesMs[index];
        assert(sqlSample !== undefined);
        return sample / sqlSample;
      }).toSorted((a, b) => a - b))
    : medianSpeedup;
  if (speedup <= 1) {
    behind.push(current.name);
  }
  let memory = '';
  if (compareMemory) {
    const sqlRss = current.peakRssKiB;
    const sparkRss = competitor.peakRssKiB;
    assert(sqlRss && sparkRss, `Missing peak RSS for ${current.name}`);
    if (sqlRss >= sparkRss) {
      usesMoreMemory.push(current.name);
    }
    memory = ms(sqlRss / 1024) + ms(sparkRss / 1024);
  }
  sumSql += current.median;
  sumSpark += competitor.median;
  sumBaseline += controlTiming?.median ?? 0;
  logSpeedupSum += Math.log(speedup);
  console.log(
    current.name.padEnd(35) +
      [current.median, competitor.median, current.p95, competitor.p95]
        .map(ms)
        .join('') +
      `    ${speedup.toFixed(2).padStart(6)}x` +
      (controlTiming ? ms(controlTiming.median) : '') + memory,
  );
}
console.log(
  `Faster median in ${fasterMedianCount}/${left.length} workloads`,
);
if (pairedSpeedup) {
  console.log(
    `Median paired speedup above 1x in ${left.length - behind.length}` +
      `/${left.length} workloads`,
  );
}
console.log(
  'Sum of medians ' +
    `${sumSql.toFixed(2)}` +
    ' ms vs ' +
    `${sumSpark.toFixed(2)}` +
    ' ms (' +
    `${(sumSpark / sumSql).toFixed(2)}` +
    'x)',
);
console.log(
  `Geometric mean speedup ${Math.exp(logSpeedupSum / left.length).toFixed(2)}x`,
);
if (control) {
  console.log(
    'Baseline sum ' +
      `${sumBaseline.toFixed(2)}` +
      ' ms (' +
      `${(sumBaseline / sumSql).toFixed(2)}` +
      'x after optimization)',
  );
}
if (behind.length) {
  console.log(`Workloads to improve: ${behind.join(', ')}`);
  process.exitCode = 1;
}
if (compareMemory) {
  console.log(
    `Lower peak RSS in ${left.length - usesMoreMemory.length}/${left.length}` +
      ' workloads',
  );
  if (usesMoreMemory.length) {
    console.log(`Workloads to reduce memory: ${usesMoreMemory.join(', ')}`);
    process.exitCode = 1;
  }
}
