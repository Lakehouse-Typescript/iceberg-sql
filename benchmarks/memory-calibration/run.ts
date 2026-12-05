import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { SqlSession } from '../../src/index.ts';
import type {
  Column, ScanRequest, SqlValue, TableProviderWithCapabilities,
} from '../../src/index.ts';

type ScenarioName = 'factorized-join' | 'window' | 'correlated-exists';
type ExecutionMode = 'unbudgeted' | 'budgeted';
type SampleTask = 'query' | 'control';

interface OperatorNode {
  operator: string;
  detail?: string | undefined;
  inputs?: readonly OperatorNode[];
}

interface OperatorSample {
  depth: number;
  operator: string;
  detail?: string;
}

interface Sample {
  scenario: ScenarioName;
  mode: ExecutionMode;
  task: SampleTask;
  rows: number;
  elapsedMs: number;
  outputRows: string;
  expectedOutputRows: number;
  operatorTree: OperatorSample[];
  peakWorkingMemoryBytes: number | null;
  rssBeforeQueryBytes: number;
  rssAfterQueryBytes: number;
  maxRssBeforeQueryBytes: number;
  maxRssAfterQueryBytes: number;
  maxRssGrowthBytes: number;
  heapUsedBeforeQueryBytes: number;
  heapUsedAfterQueryBytes: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isScenarioName(value: unknown): value is ScenarioName {
  return value === 'factorized-join' || value === 'window' ||
    value === 'correlated-exists';
}

function isExecutionMode(value: unknown): value is ExecutionMode {
  return value === 'unbudgeted' || value === 'budgeted';
}

function isSampleTask(value: unknown): value is SampleTask {
  return value === 'query' || value === 'control';
}

function isOperatorSample(value: unknown): value is OperatorSample {
  return isRecord(value) && typeof value.depth === 'number' &&
    typeof value.operator === 'string' &&
    (value.detail === undefined || typeof value.detail === 'string');
}

function isSample(value: unknown): value is Sample {
  return isRecord(value) && isScenarioName(value.scenario) &&
    isExecutionMode(value.mode) && isSampleTask(value.task) &&
    typeof value.rows === 'number' && typeof value.elapsedMs === 'number' &&
    typeof value.outputRows === 'string' &&
    typeof value.expectedOutputRows === 'number' &&
    Array.isArray(value.operatorTree) &&
    value.operatorTree.every((item: unknown) => isOperatorSample(item)) &&
    (value.peakWorkingMemoryBytes === null ||
      typeof value.peakWorkingMemoryBytes === 'number') &&
    typeof value.rssBeforeQueryBytes === 'number' &&
    typeof value.rssAfterQueryBytes === 'number' &&
    typeof value.maxRssBeforeQueryBytes === 'number' &&
    typeof value.maxRssAfterQueryBytes === 'number' &&
    typeof value.maxRssGrowthBytes === 'number' &&
    typeof value.heapUsedBeforeQueryBytes === 'number' &&
    typeof value.heapUsedAfterQueryBytes === 'number';
}

const defaultBudgetBytes = 1_073_741_824;
const batchSize = 2_048;
const payload = 'x'.repeat(128);
const executionModes: readonly ExecutionMode[] = ['unbudgeted', 'budgeted'];
const sampleTasks: readonly SampleTask[] = ['query', 'control'];

function generatedProvider(
  columns: readonly Column[],
  rows: number,
  value: (column: string, row: number) => SqlValue,
): TableProviderWithCapabilities {
  return {
    columns,
    estimatedRows: rows,
    async *scan(request: ScanRequest) {
      for (let offset = 0; offset < rows; offset += batchSize) {
        request.signal?.throwIfAborted();
        const rowCount = Math.min(batchSize, rows - offset);
        const vectors = request.columns.map(({ name }) => ({
          get(index: number) {
            if (index < 0 || index >= rowCount) {
              throw new RangeError(`Column index ${index} is out of range`);
            }
            return value(name, offset + index);
          },
        }));
        yield { rowCount, vectors };
      }
    },
  };
}

function scenario(
  name: ScenarioName,
  rows: number,
  mode: ExecutionMode,
  budgetBytes: number,
) {
  const session = new SqlSession(mode === 'budgeted'
    ? { limits: { maxWorkingMemoryBytes: budgetBytes } }
    : {});
  let sql: string;
  let controlSql: string;
  let expectedOutputRows: number;
  let expectedControlOutputRows = 1;
  switch (name) {
    case 'factorized-join':
      session
        .register('left_rows', generatedProvider([
          { name: 'join_key', type: 'integer' },
          { name: 'bucket', type: 'integer' },
        ], rows, (column, row) =>
          column === 'join_key' ? row : row % 512))
        .register('right_rows', generatedProvider([
          { name: 'join_key', type: 'integer' },
          { name: 'entity', type: 'string' },
        ], rows, (column, row) =>
          column === 'join_key' ? row : `entity-${row % 50_000}`));
      sql =
        'SELECT l.bucket, COUNT(*) AS matched_rows, ' +
        'COUNT(DISTINCT r.entity) AS distinct_entities ' +
        'FROM left_rows l JOIN right_rows r ON l.join_key = r.join_key ' +
        'GROUP BY l.bucket';
      controlSql =
        'SELECT (SELECT SUM(join_key + bucket) FROM left_rows) + ' +
        '(SELECT SUM(join_key + LENGTH(entity)) FROM right_rows)';
      expectedOutputRows = Math.min(rows, 512);
      break;
    case 'window':
      session.register('events', generatedProvider([
        { name: 'bucket', type: 'integer' },
        { name: 'sequence', type: 'integer' },
        { name: 'payload', type: 'string' },
      ], rows, (column, row) => {
        if (column === 'bucket') {
          return row % 512;
        }
        if (column === 'sequence') {
          return row;
        }
        return `${payload}${row.toString(36)}`;
      }));
      sql =
        'SELECT bucket, ROW_NUMBER() OVER (' +
        'PARTITION BY bucket ORDER BY sequence) AS row_number, payload ' +
        'FROM events';
      controlSql =
        'SELECT SUM(bucket + sequence + LENGTH(payload)) FROM events';
      expectedOutputRows = rows;
      break;
    case 'correlated-exists': {
      const innerRows = Math.floor(rows / 2);
      session
        .register('probes', generatedProvider([
          { name: 'join_key', type: 'integer' },
        ], rows, (_column, row) =>
          row))
        .register('matches', generatedProvider([
          { name: 'join_key', type: 'integer' },
        ], innerRows, (_column, row) => row));
      sql =
        'SELECT p.join_key FROM probes p WHERE EXISTS (' +
        'SELECT 1 FROM matches m WHERE m.join_key = p.join_key)';
      controlSql =
        'SELECT p.join_key FROM probes p WHERE p.join_key < ' +
        '(SELECT COUNT(*) FROM matches)';
      expectedOutputRows = innerRows;
      expectedControlOutputRows = innerRows;
      break;
    }
  }
  return {
    session,
    sql,
    controlSql,
    expectedOutputRows,
    expectedControlOutputRows,
  };
}

function rssBytes(): number {
  return process.resourceUsage().maxRSS * 1_024;
}

function operatorTree(
  node: OperatorNode,
  depth = 0,
): OperatorSample[] {
  return [
    {
      depth,
      operator: node.operator,
      ...(node.detail && { detail: node.detail }),
    },
    ...(node.inputs ?? []).flatMap((input) =>
      operatorTree(input, depth + 1)),
  ];
}

async function sample(
  name: ScenarioName,
  rows: number,
  mode: ExecutionMode,
  budgetBytes: number,
  task: SampleTask,
): Promise<Sample> {
  const {
    session,
    sql,
    controlSql,
    expectedOutputRows,
    expectedControlOutputRows,
  } = scenario(name, rows, mode, budgetBytes);
  const statement = task === 'query' ? sql : controlSql;
  const expectedRows = task === 'query'
    ? expectedOutputRows
    : expectedControlOutputRows;
  const memoryBefore = process.memoryUsage();
  const rssBeforeQueryBytes = memoryBefore.rss;
  const maxRssBeforeQueryBytes = rssBytes();
  const started = performance.now();
  const plan = await session.explainAnalyze(statement);
  const elapsedMs = performance.now() - started;
  const memoryAfter = process.memoryUsage();
  const maxRssAfterQueryBytes = rssBytes();
  assert.equal(
    plan.outputRows,
    BigInt(expectedRows),
    `${name} ${task} returned an unexpected row count`,
  );
  return {
    scenario: name,
    mode,
    task,
    rows,
    elapsedMs,
    outputRows: String(plan.outputRows),
    expectedOutputRows: expectedRows,
    operatorTree: operatorTree(plan),
    peakWorkingMemoryBytes: plan.peakWorkingMemoryBytes ?? null,
    rssBeforeQueryBytes,
    rssAfterQueryBytes: memoryAfter.rss,
    maxRssBeforeQueryBytes,
    maxRssAfterQueryBytes,
    maxRssGrowthBytes: Math.max(
      0, maxRssAfterQueryBytes - maxRssBeforeQueryBytes,
    ),
    heapUsedBeforeQueryBytes: memoryBefore.heapUsed,
    heapUsedAfterQueryBytes: memoryAfter.heapUsed,
  };
}

function median(values: readonly number[]): number {
  const sorted = values.toSorted((left, right) => left - right);
  const lower = sorted[Math.floor((sorted.length - 1) / 2)];
  const upper = sorted[Math.floor(sorted.length / 2)];
  assert(lower !== undefined && upper !== undefined);
  return (lower + upper) / 2;
}

function summarize(samples: readonly Sample[]) {
  const querySamples = samples.filter(({ task }) => task === 'query');
  const controlSamples = samples.filter(({ task }) => task === 'control');
  const first = querySamples[0];
  assert(first && querySamples.length === controlSamples.length);
  const estimateValues = querySamples
    .map(({ peakWorkingMemoryBytes }) => peakWorkingMemoryBytes)
    .filter((value): value is number => value !== null);
  const queryMaxRssGrowthBytes = median(
    querySamples.map(({ maxRssGrowthBytes }) => maxRssGrowthBytes),
  );
  const controlMaxRssGrowthBytes = median(
    controlSamples.map(({ maxRssGrowthBytes }) => maxRssGrowthBytes),
  );
  const queryGrowthAboveControlBytes = median(
    querySamples.map((sample, index) => Math.max(
      0,
      sample.maxRssGrowthBytes -
        (controlSamples[index]?.maxRssGrowthBytes ?? 0),
    )),
  );
  const peakWorkingMemoryBytes = estimateValues.length
    ? median(estimateValues)
    : null;
  return {
    scenario: first.scenario,
    mode: first.mode,
    rows: first.rows,
    repeat: querySamples.length,
    medianElapsedMs: median(
      querySamples.map(({ elapsedMs }) => elapsedMs),
    ),
    medianPeakWorkingMemoryBytes: peakWorkingMemoryBytes,
    medianQueryMaxRssGrowthBytes: queryMaxRssGrowthBytes,
    medianControlMaxRssGrowthBytes: controlMaxRssGrowthBytes,
    medianQueryGrowthAboveControlBytes: queryGrowthAboveControlBytes,
    medianAdjustedRssGrowthToEstimateRatio: peakWorkingMemoryBytes === null
      ? null
      : queryGrowthAboveControlBytes / peakWorkingMemoryBytes,
    samples: querySamples.map((query, index) => ({
      query,
      control: controlSamples[index],
    })),
  };
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    child: { type: 'boolean' },
    task: { type: 'string', default: 'query' },
    rows: { type: 'string', default: '100000,300000' },
    repeat: { type: 'string', default: '3' },
    budget: { type: 'string', default: String(defaultBudgetBytes) },
    output: { type: 'string' },
  },
});
const budgetBytes = Number(values.budget);
assert(
  Number.isSafeInteger(budgetBytes) && budgetBytes > 0,
  'Budget must be a positive safe integer',
);

if (values.child) {
  const [scenarioName, rowCount, executionMode] = positionals;
  assert(
    scenarioName === 'factorized-join' || scenarioName === 'window' ||
      scenarioName === 'correlated-exists',
    'Unknown memory calibration scenario',
  );
  assert(executionMode === 'unbudgeted' || executionMode === 'budgeted');
  assert(values.task === 'query' || values.task === 'control');
  const rows = Number(rowCount);
  assert(Number.isSafeInteger(rows) && rows > 0, 'Rows must be positive');
  const result = await sample(
    scenarioName, rows, executionMode, budgetBytes, values.task,
  );
  process.stdout.write(JSON.stringify(result) + '\n');
} else {
  assert.equal(process.platform, 'linux', 'Run RSS calibration on Linux');
  const rows = values.rows.split(',').map(Number);
  const repeat = Number(values.repeat);
  assert(
    rows.length > 0 && rows.every((value) =>
      Number.isSafeInteger(value) && value > 0),
    'Rows must be positive integers separated by commas',
  );
  assert(Number.isSafeInteger(repeat) && repeat > 0, 'Repeat must be positive');
  const scenarios: readonly ScenarioName[] = [
    'factorized-join', 'window', 'correlated-exists',
  ];
  const report: ReturnType<typeof summarize>[] = [];
  const scriptPath = fileURLToPath(import.meta.url);
  for (const rowCount of rows) {
    for (const scenarioName of scenarios) {
      for (const mode of executionModes) {
        const querySamples: Sample[] = [];
        const controlSamples: Sample[] = [];
        for (let index = 0; index < repeat; index++) {
          process.stderr.write(
            `${scenarioName} ${mode} ${rowCount} rows ` +
              `sample ${index + 1}/${repeat}\n`,
          );
          for (const task of sampleTasks) {
            const result = spawnSync(process.execPath, [
              ...process.execArgv,
              scriptPath,
              '--child',
              scenarioName,
              String(rowCount),
              mode,
              '--task',
              task,
              '--budget',
              String(budgetBytes),
            ], { encoding: 'utf8', maxBuffer: 1_000_000 });
            if (result.error) {
              throw result.error;
            }
            assert.equal(
              result.status,
              0,
              result.stderr || `${scenarioName} ${task} sample failed`,
            );
            const sample: unknown = JSON.parse(result.stdout);
            assert(
              isSample(sample),
              'Child process returned an invalid sample',
            );
            (task === 'query' ? querySamples : controlSamples).push(sample);
          }
        }
        report.push(summarize([...querySamples, ...controlSamples]));
      }
    }
  }
  const output = JSON.stringify({
    benchmark: 'working-memory-calibration',
    node: process.version,
    platform: process.platform,
    architecture: process.arch,
    availableParallelism: availableParallelism(),
    budgetBytes,
    rows,
    repeat,
    generatedAt: new Date().toISOString(),
    results: report,
  }, null, 2) + '\n';
  if (values.output) {
    const path = resolve(values.output);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, output);
  } else {
    process.stdout.write(output);
  }
}
