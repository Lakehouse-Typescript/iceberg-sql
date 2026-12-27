import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { runReadmeExample } from './run-readme-example.mjs';

const npm = process.env.npm_execpath;
if (!npm) {
  throw new Error('Run this check through npm run test:package');
}

const root = fileURLToPath(new URL('../', import.meta.url));
const {
  positionals: [candidate, ...extra],
  values: { web, browsers },
} = parseArgs({
  options: {
    web: { type: 'boolean' },
    browsers: { type: 'string' },
  },
  allowPositionals: true,
});
assert(!extra.length && (candidate === undefined || candidate.endsWith('.tgz')),
  'Usage: npm run test:package or test:runtime -- [iceberg-sql.tgz]');
assert(!browsers || web, 'Browser selection requires the --web option');
const consumer = await mkdtemp(join(tmpdir(), 'iceberg-sql-package-'));

async function checkDocumentation(directory, paths) {
  const links = /\]\(([^)\s]+)\)|^\[[^\]\n]+\]:\s*(\S+)/gmu;
  for (const path of paths) {
    if (!path.endsWith('.md')) {
      continue;
    }
    const content = await readFile(join(directory, path), 'utf8');
    for (const [, inline, reference] of content.matchAll(links)) {
      const href = inline ?? reference;
      const [target] = href.split('#');
      if (!target || /^(?:[a-z][a-z0-9+.-]*:|\/)/iu.test(target)) {
        continue;
      }
      const resolved = posix.join(posix.dirname(path), target);
      assert.ok(paths.has(resolved), `${path} links to missing ${resolved}`);
    }
  }
}

try {
  const packArgs = candidate
    ? [npm, 'pack', '--dry-run', '--json', resolve(candidate)]
    : [npm, 'pack', '--json', '--pack-destination', consumer];
  const packed = execFileSync(process.execPath, packArgs, {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
  });
  const [archive] = JSON.parse(packed);
  assert.equal(archive.name, 'iceberg-sql');
  const paths = new Set(archive.files.map(({ path }) => path));
  const required = [
    'LICENSE', 'README.md', 'dist/index.js', 'dist/index.d.ts',
    'docs/compatibility.md', 'docs/iceberg-workflows.md',
    'docs/package-interop.md',
  ];
  for (const path of required) {
    assert.ok(paths.has(path), `Missing ${path} from ${archive.filename}`);
  }
  assert.ok(paths.has('dist/index.js.map'), 'Missing source maps');

  await writeFile(join(consumer, 'package.json'), '{"private":true}\n');
  await writeFile(join(consumer, 'query.mts'), `
    import { SqlSession, memorySource } from 'iceberg-sql';
    import type { QueryResult } from 'iceberg-sql';

    const table = memorySource([{ name: 'id', type: 'integer' }], [[1], [2]]);
    const db = new SqlSession({ access: 'restricted' });
    db.register('events', table);
    const result: QueryResult = await db.query('SELECT COUNT(*) FROM events');
    if (result.rows[0]?.[0] !== 2n) {
      throw new Error('Unexpected packed query result');
    }
  `);

  const options = { cwd: consumer, stdio: 'inherit' };
  const installArgs = [
    npm, 'install', '--prefer-offline', '--ignore-scripts', '--engine-strict',
    '--no-audit', '--no-fund', '--no-package-lock',
    candidate ? resolve(candidate) : join(consumer, archive.filename),
    ...(process.env.SPARK_TARBALL ? [resolve(process.env.SPARK_TARBALL)] : []),
  ];
  execFileSync(process.execPath, installArgs, options);
  const modules = join(consumer, 'node_modules');
  const entries = await readdir(modules);
  const installed = entries.filter((name) => !name.startsWith('.'));
  assert.deepEqual(installed.sort(), [
    '@noble', 'iceberg-sql', 'spark-typescript',
  ]);
  const directory = join(modules, 'iceberg-sql');
  await checkDocumentation(directory, paths);
  assert.equal(
    await runReadmeExample(consumer, 'Quickstart'),
    "[ [ 'purchase', 1n ], [ 'view', 1n ] ]",
    'README quickstart output',
  );
  const manifestPath = join(directory, 'package.json');
  const metadata = await readFile(manifestPath, 'utf8');
  const manifest = JSON.parse(metadata);
  assert.deepEqual(manifest.dependencies ?? {}, {
    'spark-typescript': '>=0.1.1',
    '@noble/hashes': '>=2.4.0',
  });
  assert.deepEqual(manifest.optionalDependencies ?? {}, {});

  const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
  const typeArgs = [
    tsc, '--strict', '--module', 'NodeNext', '--target', 'ES2022',
    'query.mts',
  ];
  execFileSync(process.execPath, typeArgs, options);
  execFileSync(process.execPath, ['query.mjs'], options);
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { SqlSession, SqlError, memorySource } from 'iceberg-sql';
    import { SqlError as PublicError } from 'iceberg-sql/errors';
    assert.equal(SqlError, PublicError);
    const jobs = [];
    const db = new SqlSession({ limits: { maxWorkingMemoryBytes: null } });
    db.register('items', {
      ...memorySource(
        [{
          name: 'id', type: 'integer', icebergType: 'int', distinctValues: 2,
        }],
        [[1], [1], [2]],
      ),
      exposesDecimalCoefficients: true,
      async runColumnPartitions(request, url, input) {
        jobs.push(url.pathname.split('/').pop());
        const { run } = await import(url);
        async function* batches() {
          yield { rowCount: 3, columns: { id: [1, 1, 2] } };
        }
        return [await run(batches(), input)];
      },
    });
    const top = await db.query(
      'SELECT id + 1 FROM items ORDER BY id DESC LIMIT 1',
    );
    assert.deepEqual(top.rows, [[3]]);
    const counts = await db.query('SELECT id, COUNT(*) FROM items GROUP BY id');
    assert.deepEqual(counts.rows, [[1, 2n], [2, 1n]]);
    assert.deepEqual(jobs, ['top-n-partition.js', 'column-partition.js']);
  `], options);
  await writeFile(join(consumer, 'stack.mjs'), `
    import { SqlSession } from 'iceberg-sql';
    try {
      await new SqlSession().query('SELECT * FROM missing_table');
    } catch (error) {
      console.log(error.stack);
    }
  `);
  const stack = execFileSync(process.execPath, [
    '--enable-source-maps', 'stack.mjs',
  ], { cwd: consumer, encoding: 'utf8' });
  assert.match(stack, /iceberg-sql[\\/]src[\\/].*\.ts:\d+:\d+/u);
  console.log(
    `Verified ${archive.filename} and its guides with declared dependencies.`,
  );
  execFileSync(process.execPath, [
    '--experimental-strip-types',
    join(root, 'benchmarks', 'sql-workloads', 'smoke.ts'),
    join(directory, 'dist', 'index.js'),
  ], options);
  if (web) {
    const { testWebPackage } = await import('./test-package-web.mjs');
    await testWebPackage(consumer, {
      browsers: browsers?.split(',').map((name) => name.trim()),
    });
  }
} finally {
  await rm(consumer, { recursive: true, force: true });
}
