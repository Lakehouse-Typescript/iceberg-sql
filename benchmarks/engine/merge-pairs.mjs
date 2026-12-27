import assert from 'node:assert/strict';
import { watch } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length / 2;
  return (sorted[middle - 1] + sorted[middle]) / 2;
}

export async function compareMerge({
  baseline, current, create, seed, merge, verify, workload, LocalTable, engine,
}) {
  const size = Number(process.env.ROWS ?? 200000);
  const pairs = Number(process.env.PAIRS ?? 4);
  assert.ok(Number.isSafeInteger(size) && size >= 100000 && size % 100 === 0);
  assert.ok(Number.isSafeInteger(pairs) && pairs >= 2 && pairs % 2 === 0);
  assert.notEqual(baseline, current, 'Use two separate SQL builds');
  const dir = await mkdtemp(join(tmpdir(), 'merge-comparison-'));
  const previous = process.env.TMPDIR;
  try {
    const seedTable = await seed(join(dir, 'seed'), size, 10);
    const files = [];
    for (const {file} of await seedTable.planFiles()) {
      files.push(await seedTable.describeDataFile(file.path));
    }
    assert.ok(files.length >= 10);
    const {source, expected, changes, deletes, inserts} = workload('C', size);
    const samples = [];
    for (let round = 0; round <= pairs; round++) {
      const order = round % 2 ? ['current',
        'baseline'] : ['baseline', 'current'];
      const sample = {order};
      for (const name of order) {
        const path = join(dir, round + '-' + name);
        const table = await (await create(path)).appendFiles(files,
          {trustFileMetadata: true});
        const scratch = await mkdtemp(join(dir, 'spill-'));
        process.env.TMPDIR = scratch;
        let spilled = false;
        const watcher = watch(scratch, (_, file) => {
          if (file?.startsWith('iceberg-sql-merge-')) {spilled = true;}
        });
        let ms, usage;
        try {
          const cpu = process.cpuUsage();
          ms = await merge(table, source, 's.rev',
            name === 'baseline' ? baseline : current);
          usage = process.cpuUsage(cpu);
          await new Promise(resolve => setImmediate(resolve));
        } finally {
          watcher.close();
        }
        assert.ok(spilled,
          'Expected a spilled MERGE source, raise ROWS if needed');
        const committed = await LocalTable.open(path);
        const checked = await verify(committed,
          expected.length, id => expected[id]);
        assert.equal(checked.rows, size + inserts - deletes);
        const summary = committed.currentSnapshot().summary;
        sample[name] = {ms, cpuMs: (usage.user + usage.system) / 1000,
          filesRemoved: summary['deleted-data-files'],
            filesAdded: summary['added-data-files'],
          spilled, ...checked};
      }
      assert.equal(sample.current.filesRemoved, sample.baseline.filesRemoved);
      assert.equal(sample.current.filesAdded, sample.baseline.filesAdded);
      if (round) {samples.push(sample);}
      console.error(JSON.stringify({round, ...sample}));
    }
    const ratio = key =>
      median(samples.map(s => s.current[key] / s.baseline[key]));
    console.log(JSON.stringify({engine, size,
      changes, pairs, files: files.length,
      wallRatio: ratio('ms'), cpuRatio: ratio('cpuMs'), samples}));
  } finally {
    if (previous === undefined) {delete process.env.TMPDIR;}
    else {process.env.TMPDIR = previous;}
    await rm(dir, {recursive: true, force: true});
  }
}
