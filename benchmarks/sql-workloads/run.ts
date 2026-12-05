import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout } from 'node:timers/promises';
import {
  isList,
  isNumber,
  isRecord,
  isRegisteredTable,
  isString,
  loadIcebergTable,
  parseJson,
} from '../common/fixture-data.ts';
import type { RegisteredTable } from '../common/fixture-data.ts';
import { cpuProbe } from './pressure.ts';
import { pairedTrials } from './pair.ts';
import {
  isReferenceResult, isSqlEngine, verifyWorkload,
} from './reference.ts';
import type { ReferenceResult } from './reference.ts';

interface Workload extends ReferenceResult {
  sql: string;
}

interface Fixture {
  scale: number;
  tables: (RegisteredTable & { metadataSha256: string })[];
  queries: Workload[];
}

function isWorkload(value: unknown): value is Workload {
  return isRecord(value) && isString(value.sql) && isReferenceResult(value);
}

function isFixture(value: unknown): value is Fixture {
  return (
    isRecord(value) &&
    isNumber(value.scale) &&
    isList(value.tables) &&
    value.tables.every(
      (table) =>
        isRecord(table) &&
        isString(table.metadataSha256) &&
        isRegisteredTable(table),
    ) &&
    isList(value.queries) &&
    value.queries.every(isWorkload)
  );
}

const {
  values,
  positionals: [fixturePath, ...ids],
} = parseArgs({
  allowPositionals: true,
  options: {
    report: { type: 'string' },
    warmup: { type: 'string', default: '2' },
    repeat: { type: 'string', default: '5' },
    engine: { type: 'string' },
    analyze: { type: 'boolean' },
  },
});
const warmup = Number(values.warmup);
const repeat = Number(values.repeat);
if (
  !fixturePath ||
  !values.report ||
  !Number.isSafeInteger(warmup) ||
  warmup < 0 ||
  !Number.isSafeInteger(repeat) ||
  repeat < 1
) {
  throw new Error(
    'Usage: run.ts <bundle.json> --report <report.json> ' +
      '[--warmup 2] [--repeat 5] [ID...]',
  );
}
const bytes = await readFile(fixturePath);
const sha256 = (data: Buffer) =>
  createHash('sha256').update(data).digest('hex');
const fixture = parseJson(bytes.toString());
assert(isFixture(fixture), `Invalid workload bundle: ${fixturePath}`);
const affinity =
  process.platform === 'linux'
    ? /Cpus_allowed_list:\s*(\S+)/.exec(
        await readFile('/proc/self/status', 'utf8'),
      )?.[1]
    : undefined;
const maximumBackgroundCores = Number(
  process.env.BENCH_MAX_BACKGROUND_CORES ?? 0,
);
assert(
  Number.isFinite(maximumBackgroundCores) && maximumBackgroundCores >= 0,
  'Invalid BENCH_MAX_BACKGROUND_CORES',
);
const cpu = cpuProbe(affinity, maximumBackgroundCores);
const pair = pairedTrials(process.env.BENCH_PAIR_DIR);
await pair?.claim();
const queries = ids.length
  ? ids.map((id) => {
      const query = fixture.queries.find(
        ({ name }) => id === name || id === name.split('-', 1)[0],
      );
      if (!query) {
        throw new Error(`Unknown workload ${id}`);
      }
      return query;
    })
  : fixture.queries;
assert.equal(
  new Set(queries).size,
  queries.length,
  'Select each workload once',
);

const engine: unknown = await (values.engine
  ? import(pathToFileURL(resolve(values.engine)).href)
  : import('../../src/index.ts'));
assert(isSqlEngine(engine), 'Invalid SQL benchmark engine');
const { SqlSession, icebergSource } = engine;
const icebergTable = await loadIcebergTable();
const session = new SqlSession();
for (const {
  name,
  metadataLocation,
  metadataSha256,
  fields,
  count,
} of fixture.tables) {
  assert.equal(
    sha256(await readFile(metadataLocation)),
    metadataSha256,
    `Metadata fingerprint for ${name}`,
  );
  const table = await icebergTable.fromMetadata(metadataLocation);
  session.register(
    name,
    icebergSource(table, { fields, estimatedRows: count }),
  );
}

interface Result {
  name: string;
  samplesMs: number[];
  contended: number;
  error?: string;
}

const results = queries.map(({ name }): Result => ({
  name,
  samplesMs: [],
  contended: 0,
}));
for (let round = 0; round < warmup + repeat; round++) {
  for (let step = 0; step < queries.length; step++) {
    const index = (round * 7 + step) % queries.length;
    const query = queries[index],
      result = results[index];
    assert(query && result, `Missing workload at index ${index}`);
    if (result.error) {
      continue;
    }
    try {
      for (let attempt = 0; ; attempt++) {
        if (attempt === 80) {
          throw new Error('CPU contention persisted across 80 attempts');
        }
        const turn = pair?.turn(round * queries.length + step, attempt);
        if (turn && !(await turn.start())) {
          await turn.finish(false);
          result.contended++;
          continue;
        }
        const uncontended = round >= warmup ? cpu?.() : undefined;
        const start = performance.now();
        const answer = await session.query(query.sql);
        const elapsed = performance.now() - start;
        const accepted = uncontended?.(elapsed) ?? true;
        verifyWorkload(answer, query, engine);
        const paired = turn ? await turn.finish(accepted) : accepted;
        if (!paired) {
          result.contended++;
          console.log(`${query.name} contended ${elapsed.toFixed(2)} ms`);
          await setTimeout(150);
          continue;
        }
        if (round >= warmup) {
          result.samplesMs.push(elapsed);
        }
        console.log(
          `${query.name}` +
            ' ' +
            `${round < warmup ? 'warmup' : 'sample'}` +
            ' ' +
            `${elapsed.toFixed(2)}` +
            ' ms',
        );
        break;
      }
    } catch (error) {
      if (pair) {
        await pair.fail();
        throw error;
      }
      result.error = error instanceof Error ? error.message : String(error);
      console.error(`${query.name} FAIL ${result.error}`);
    }
  }
}
await writeFile(
  values.report,
  JSON.stringify(
    {
      engine: 'iceberg-sql',
      version: process.version,
      scale: fixture.scale,
      cores: availableParallelism(),
      affinity,
      maximumBackgroundCores,
      pairId: pair?.id,
      fixtureSha256: sha256(bytes),
      warmup,
      repeat,
      queries: results,
    },
    null,
    2,
  ) + '\n',
);
if (results.some(({ error }) => error)) {
  process.exitCode = 1;
}
if (values.analyze) {
  for (const query of queries) {
    console.log(
      query.name,
      JSON.stringify(
        await session.explainAnalyze(query.sql),
        (_key, value: unknown) =>
          typeof value === 'bigint' ? String(value) : value,
        2,
      ),
    );
  }
}
