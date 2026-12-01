import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import {
  isList,
  isNumber,
  isRecord,
  isString,
  parseJson,
} from '../common/fixture-data.ts';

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
    'allow-subset': { type: 'boolean' },
    'report-only': { type: 'boolean' },
    'minimum-speedup': { type: 'string', default: '1' },
    'minimum-baseline-speedup': { type: 'string' },
    'expected-workloads': { type: 'string', default: '0' },
  },
});
if (!sqlPath || !sparkPath || extra.length) {
  throw new Error(
    'Usage: compare.ts <iceberg-sql.json> <spark.json> ' +
      '[--baseline <iceberg-sql-baseline.json>] [--require-memory] ' +
      '[--paired-speedup] [--allow-subset] [--report-only] ' +
      '[--minimum-speedup 2] [--minimum-baseline-speedup 0.95] ' +
      '[--expected-workloads 100]',
  );
}
const minimumSpeedup = Number(values['minimum-speedup']);
const expectedWorkloads = Number(values['expected-workloads']);
const minimumBaselineSpeedup = values['minimum-baseline-speedup'] === undefined
  ? undefined
  : Number(values['minimum-baseline-speedup']);
const reportOnly = values['report-only'];
assert(
  Number.isFinite(minimumSpeedup) && minimumSpeedup > 0,
  'Minimum speedup must be a positive finite number',
);
assert(
  Number.isSafeInteger(expectedWorkloads) && expectedWorkloads >= 0,
  'Expected workload count must be a nonnegative safe integer',
);
assert(
  minimumBaselineSpeedup === undefined ||
    (Number.isFinite(minimumBaselineSpeedup) && minimumBaselineSpeedup > 0),
  'Minimum baseline speedup must be a positive finite number',
);
assert(
  minimumBaselineSpeedup === undefined || values.baseline,
  'Minimum baseline speedup requires --baseline',
);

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
assert.equal(sql.queries.length, spark.queries.length, 'Workload count');
if (baseline) {
  assert.equal(baseline.engine, 'iceberg-sql');
  assert.equal(
    sql.queries.length, baseline.queries.length, 'Baseline workload count',
  );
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
  assert(queries.length > 0, `${report.engine} has no workloads`);
  const ids = queries.map(({ name }) => name.split('-', 1)[0]);
  if (values['allow-subset']) {
    assert(
      ids.every((id) => id !== undefined && /^\d+$/.test(id)),
      'Numeric workload IDs',
    );
    assert.equal(new Set(ids).size, ids.length, 'Unique workload IDs');
  } else {
    assert.deepEqual(
      ids,
      Array.from({ length: queries.length }, (_, i) =>
        String(i + 1).padStart(
          Math.max(2, String(queries.length).length),
          '0',
        ),
      ),
    );
  }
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
if (expectedWorkloads) {
  assert.equal(left.length, expectedWorkloads, 'Expected workload count');
}
const behind: string[] = [];
const baselineBehind: string[] = [];
let fasterMedianCount = 0;
let targetCount = 0;
let pairedAboveOneCount = 0;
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
  if (
    controlTiming && minimumBaselineSpeedup !== undefined &&
    controlTiming.median / current.median < minimumBaselineSpeedup
  ) {
    baselineBehind.push(current.name);
  }
  if (pairedSpeedup && speedup > 1) {
    pairedAboveOneCount++;
  }
  const meetsTarget =
    minimumSpeedup === 1 ? speedup > 1 : speedup >= minimumSpeedup;
  if (meetsTarget) {
    targetCount++;
  } else {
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
console.log(
  `At least ${minimumSpeedup.toFixed(2)}x speedup in ` +
    `${targetCount}/${left.length} workloads`,
);
if (pairedSpeedup) {
  console.log(
    `Median paired speedup above 1x in ${pairedAboveOneCount}` +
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
if (minimumBaselineSpeedup !== undefined) {
  console.log(
    `At least ${minimumBaselineSpeedup.toFixed(2)}x baseline speedup in ` +
      `${left.length - baselineBehind.length}/${left.length} workloads`,
  );
  if (baselineBehind.length) {
    console.log(`Baseline regressions: ${baselineBehind.join(', ')}`);
    process.exitCode = 1;
  }
}
if (reportOnly) {
  console.log(
    'Report-only mode: Spark-relative speed and RSS thresholds ' +
      'are informational',
  );
  if (minimumBaselineSpeedup !== undefined) {
    console.log('The configured baseline threshold remains enforced');
  }
}
if (behind.length) {
  console.log(`Workloads to improve: ${behind.join(', ')}`);
  if (!reportOnly) {
    process.exitCode = 1;
  }
}
if (compareMemory) {
  console.log(
    `Lower peak RSS in ${left.length - usesMoreMemory.length}/${left.length}` +
      ' workloads',
  );
  if (usesMoreMemory.length) {
    console.log(`Workloads to reduce memory: ${usesMoreMemory.join(', ')}`);
    if (!reportOnly) {
      process.exitCode = 1;
    }
  }
}
