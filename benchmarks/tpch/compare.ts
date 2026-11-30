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
  scale: number;
  warmup: number;
  repeat: number;
  maximumBackgroundCpus?: number;
  snapshots: Record<string, string>;
  queries: {
    name: string;
    samplesMs: number[];
    medianMs: number | null;
    error?: string;
  }[];
}

const {
  positionals: [icebergPath, sparkPath, ...extra],
  values,
} = parseArgs({
  allowPositionals: true,
  options: { 'per-query': { type: 'boolean' } },
});
if (!icebergPath || !sparkPath || extra.length) {
  throw new Error(
    'Usage: node benchmarks/tpch/compare.ts [--per-query] ' +
      '<iceberg-sql report> <spark report>',
  );
}

function isQueryReport(value: unknown): value is Report['queries'][number] {
  return (
    isRecord(value) &&
    isString(value.name) &&
    isList(value.samplesMs) &&
    value.samplesMs.every(isNumber) &&
    (value.medianMs === null || isNumber(value.medianMs)) &&
    (value.error === undefined || isString(value.error))
  );
}

function isReport(value: unknown): value is Report {
  return (
    isRecord(value) &&
    isString(value.engine) &&
    isNumber(value.scale) &&
    isNumber(value.warmup) &&
    isNumber(value.repeat) &&
    (value.maximumBackgroundCpus === undefined ||
      isNumber(value.maximumBackgroundCpus)) &&
    isRecord(value.snapshots) &&
    Object.values(value.snapshots).every(isString) &&
    isList(value.queries) &&
    value.queries.every(isQueryReport)
  );
}

async function load(path: string): Promise<Report> {
  const value = parseJson(await readFile(path, 'utf8'));
  assert(isReport(value), `Unexpected TPC-H report: ${path}`);
  return value;
}

const [iceberg, spark] = await Promise.all([
  load(icebergPath),
  load(sparkPath),
]);
assert.equal(iceberg.engine, 'iceberg-sql');
assert.equal(spark.engine, 'spark');
assert.equal(iceberg.scale, spark.scale, 'Scale factor');
assert.equal(iceberg.warmup, spark.warmup, 'Warmup rounds');
assert.equal(iceberg.repeat, spark.repeat, 'Measured rounds');
assert.deepEqual(
  iceberg.snapshots,
  spark.snapshots,
  'Iceberg metadata location fingerprints',
);
if (values['per-query']) {
  assert.equal(
    iceberg.maximumBackgroundCpus,
    spark.maximumBackgroundCpus,
    'Background CPU limit',
  );
}

const expected = Array.from(
  { length: 22 },
  (_, index) => `q${String(index + 1).padStart(2, '0')}`,
);
function timings(report: Report) {
  assert.deepEqual(
    report.queries.map(({ name }) => name).sort(),
    expected,
    `${report.engine} queries`,
  );
  return new Map<string, { medianMs: number; slowestMs: number }>(
    report.queries.map(({ name, medianMs, samplesMs, error }) => {
      assert(
        error === undefined &&
          medianMs !== null &&
          Number.isFinite(medianMs) &&
          medianMs > 0 &&
          samplesMs.length > 0 &&
          samplesMs.length === report.repeat &&
          samplesMs.every((time) => Number.isFinite(time) && time > 0),
        `${report.engine} ${name} must pass every round`,
      );
      const slowestMs = samplesMs.reduce(
        (slowest, time) => Math.max(slowest, time),
        0,
      );
      return [name, { medianMs, slowestMs }];
    }),
  );
}

const left = timings(iceberg),
  right = timings(spark);
const seconds = (ms: number) => (ms / 1_000).toFixed(3);
const ratio = (a: number, b: number) => `${(a / b).toFixed(2)}x`;
let totalLeft = 0,
  totalRight = 0;
const behind: string[] = [];
console.log(
  'Query     SQL median    Spark median     SQL slowest    ' +
    'Spark slowest    Median ratio',
);
for (const name of expected) {
  const a = left.get(name),
    b = right.get(name);
  assert(a && b, `Missing timing for ${name}`);
  totalLeft += a.medianMs;
  totalRight += b.medianMs;
  if (a.medianMs >= b.medianMs || a.slowestMs >= b.slowestMs) {
    behind.push(name.toUpperCase());
  }
  const runs = [a.medianMs, b.medianMs, a.slowestMs, b.slowestMs].map(
    (time) => seconds(time).padStart(13),
  );
  console.log(
    `${name.toUpperCase()}    ${runs.join('  ')}    ` +
      ratio(a.medianMs, b.medianMs).padStart(11),
  );
}
console.log(
  `SF${iceberg.scale} total ${seconds(totalLeft)}s vs ` +
    `${seconds(totalRight)}s (${ratio(totalLeft, totalRight)})`,
);
if (values['per-query']) {
  console.log(
    `Faster median and slowest run in ${expected.length - behind.length}/` +
      `${expected.length} queries`,
  );
  if (behind.length) {
    console.log(`Queries with a gap: ${behind.join(', ')}`);
    process.exitCode = 1;
  }
} else if (totalLeft > totalRight) {
  process.exitCode = 1;
}
