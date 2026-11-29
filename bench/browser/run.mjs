import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { resultDigest } from './digest.mjs';
import { createFixtures } from './fixtures.mjs';
import { eventCount, eventRows } from './model.mjs';
import { readerCases } from './reader-cases.mjs';
import { createServers } from './server.mjs';
import { sqlCases } from './sql-cases.mjs';

const { values } = parseArgs({ options: {
  reader: { type: 'string', default: '../iceberg-typescript' },
  'reader-dist': { type: 'string' },
  'sql-entry': { type: 'string' },
  'sql-build': { type: 'string' },
  'save-build': { type: 'string' },
  baseline: { type: 'string' },
  cases: { type: 'string' },
  list: { type: 'boolean' },
  latency: { type: 'string', default: '8' },
  samples: { type: 'string', default: '21' },
  warmups: { type: 'string', default: '3' },
  report: { type: 'string', default: '.benchmark/browser/report.json' },
} });

function integer(value, minimum, name) {
  const number = Number(value);
  assert(Number.isSafeInteger(number) && number >= minimum,
    `--${name} must be an integer >= ${minimum}`);
  return number;
}

const samples = integer(values.samples, 1, 'samples');
const warmups = integer(values.warmups, 0, 'warmups');
const latencyMs = integer(values.latency, 0, 'latency');
const workloads = [...sqlCases, ...readerCases];
assert.equal(new Set(workloads.map(({ id }) => id)).size, 30);
const selected = values.cases?.split(',') ?? workloads.map(({ id }) => id);
assert.equal(new Set(selected).size, selected.length, 'Duplicate workload');
const cases = selected.map((id) => {
  const workload = workloads.find((item) => item.id === id);
  assert(workload, `Unknown workload ${id}`);
  return workload;
});
if (values.list) {
  for (const { id, title } of cases) {
    console.log(`${id.padEnd(27)} ${title}`);
  }
  process.exit(0);
}
assert(!(values['sql-build'] && values['sql-entry']),
  'Choose either --sql-build or --sql-entry');

const require = createRequire(resolve(values.reader, 'package.json'));
const { build } = require('esbuild');
const { chromium } = require('playwright-core');
const dist = resolve(values['reader-dist'] ?? join(values.reader, 'dist'));
const sqlEntry = resolve(values['sql-entry'] ?? fileURLToPath(
  new URL('../../src/index.ts', import.meta.url),
));
const modules = ['sql.js', 'bundle.js', 'arrow.js'];

async function compile(entryPoint, external = []) {
  const result = await build({
    entryPoints: [entryPoint], bundle: true, format: 'esm', platform: 'browser',
    target: 'es2024', minify: true, external, write: false,
  });
  return result.outputFiles[0].contents;
}

async function candidate() {
  const contents = await Promise.all([
    values['sql-build'] ? readFile(values['sql-build']) : compile(sqlEntry),
    readFile(join(dist, 'web', 'bundle.js')),
    compile(join(dist, 'web', 'arrow.js'), ['./bundle.js']),
  ]);
  return new Map(modules.map((name, index) => [name, contents[index]]));
}

async function savedBuild(directory) {
  return new Map(await Promise.all(modules.map(async (name) =>
    [name, await readFile(join(directory, name))])));
}

async function saveBuild(directory, files) {
  await mkdir(dirname(resolve(directory)), { recursive: true });
  await mkdir(directory);
  await Promise.all([...files].map(([file, content]) =>
    writeFile(join(directory, file), content)));
}

function summary(trials) {
  const times = trials.map(({ ms }) => ms).sort((left, right) => left - right);
  const quantile = (fraction) => times[Math.ceil(times.length * fraction) - 1];
  return { medianMs: quantile(0.5), p95Ms: quantile(0.95), trials };
}

async function openPage(browser, origin, arm) {
  const context = await browser.newContext();
  await context.addCookies([{ name: 'build', value: arm, url: origin }]);
  const page = await context.newPage();
  page.on('pageerror', (error) => console.error(`${arm}:`, error));
  await page.goto(origin);
  await page.waitForFunction(() => globalThis.browserBench !== undefined);
  return page;
}

async function measure(page, workload, run, draft, expected) {
  const { server, fixtures } = run;
  const config = {
    remote: server.remote, warehouse: server.warehouse,
    historicalSnapshot: fixtures.historicalSnapshot,
  };
  if (draft) {
    fixtures.draft(draft);
  }
  try {
    await page.evaluate(({ id, config, draft }) =>
      globalThis.browserBench.prepare(id, config, draft),
    { id: workload.id, config, draft });
    const counts = server.startSample();
    const times = await page.evaluate(() => globalThis.browserBench.measure());
    const trial = { ...times, ...counts };
    const { digest, preview } = await page.evaluate(() =>
      globalThis.browserBench.verify());
    if (digest !== expected) {
      console.error(`${workload.id} result preview`, preview);
      assert.equal(digest, expected, 'Unexpected workload result');
    }
    return trial;
  } finally {
    if (draft) {
      server.clearDraft(draft);
    }
  }
}

async function runCase(workload, run, pages, index, expected) {
  const trials = new Map([...pages.keys()].map((arm) => [arm, []]));
  const mutable = workload.mode === 'append' || workload.mode === 'write';
  for (let round = 0; round < warmups + samples; round++) {
    const arms = [...pages.keys()];
    if ((index + round) % 2) {
      arms.reverse();
    }
    for (const arm of arms) {
      const draft = mutable ? `draft_${index}_${round}_${arm}` : undefined;
      const sample = await measure(
        pages.get(arm), workload, run, draft, expected,
      );
      if (round >= warmups) {
        trials.get(arm).push(sample);
      }
    }
  }
  const byBuild = Object.fromEntries([...trials].map(([arm, values]) =>
    [arm, summary(values)]));
  const current = byBuild.candidate.p95Ms.toFixed(1);
  const previous = byBuild.baseline?.p95Ms.toFixed(1);
  console.log(`${workload.id.padEnd(27)} ${current} ms` +
    (previous ? ` (baseline ${previous} ms)` : ''));
  return {
    id: workload.id, title: workload.title, mode: workload.mode ?? 'sql',
    expected, ...byBuild,
  };
}

const builds = new Map([['candidate', await candidate()]]);
if (values.baseline) {
  builds.set('baseline', await savedBuild(values.baseline));
}
if (values['save-build']) {
  await saveBuild(values['save-build'], builds.get('candidate'));
}
const source = eventRows(0, eventCount);
const directory = await mkdtemp(join(tmpdir(), 'iceberg-browser-'));
let server;
let browser;
try {
  console.log('Preparing Iceberg v2 fixtures');
  const fixtures = await createFixtures(dist, directory);
  server = await createServers(builds, fixtures, directory, latencyMs);
  browser = await chromium.launch({
    executablePath: process.env.ICEBERG_CHROMIUM,
  });
  const pages = new Map();
  for (const arm of builds.keys()) {
    pages.set(arm, await openPage(browser, server.origin, arm));
  }
  const results = [];
  for (const [index, workload] of cases.entries()) {
    const expected = await resultDigest(workload.expected(source));
    try {
      results.push(await runCase(workload, { fixtures, server }, pages, index,
        expected));
    } catch (error) {
      console.error(workload.id, error);
      results.push({ id: workload.id, error: String(error) });
      process.exitCode = 1;
    }
  }
  results.sort((left, right) =>
    (right.candidate?.p95Ms ?? Infinity) - (left.candidate?.p95Ms ?? Infinity),
  );
  const fingerprints = Object.fromEntries([...builds].map(([arm, files]) =>
    [arm, Object.fromEntries([...files].map(([name, contents]) =>
      [name, createHash('sha256').update(contents).digest('hex')]))]));
  const report = { engine: browser.version(), formatVersion: 2, latencyMs,
    warmups, samples, fingerprints, results };
  await mkdir(dirname(resolve(values.report)), { recursive: true });
  await writeFile(values.report, JSON.stringify(report, null, 2) + '\n');
  console.log(`Report ${resolve(values.report)}`);
} finally {
  await browser?.close();
  server?.close();
  await rm(directory, { recursive: true, force: true });
}
