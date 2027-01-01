import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runReadmeExample } from './run-readme-example.mjs';

const [upstream, candidate, ...extra] = process.argv.slice(2);
if (
  !upstream?.endsWith('.tgz') ||
  (candidate && !candidate.endsWith('.tgz')) ||
  extra.length
) {
  throw new Error(
    'Usage: npm run test:interop -- <iceberg-typescript.tgz> [iceberg-sql.tgz]',
  );
}

const npm = process.env.npm_execpath;
if (!npm) {
  throw new Error('Run this check through npm run test:interop');
}

const root = fileURLToPath(new URL('../', import.meta.url));
const workspace = await mkdtemp(join(tmpdir(), 'iceberg-package-interop-'));
const consumer = join(workspace, 'consumer');

function packSql() {
  const packed = execFileSync(
    process.execPath,
    [npm, 'pack', '--json', '--pack-destination', workspace],
    {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  );
  const [archive] = JSON.parse(packed);
  if (archive?.name !== 'iceberg-sql' || !archive.filename) {
    throw new Error('npm pack did not produce iceberg-sql');
  }
  return join(workspace, archive.filename);
}

function run(args) {
  execFileSync(process.execPath, args, { cwd: consumer, stdio: 'inherit' });
}

try {
  await mkdir(consumer);
  await writeFile(
    join(consumer, 'package.json'),
    '{"private":true,"type":"module"}\n',
  );
  await cp(join(root, 'test', 'interoperability'), consumer, {
    recursive: true,
  });

  const sql = candidate ? resolve(candidate) : packSql();
  run([
    npm, 'install', '--strict-peer-deps', '--ignore-scripts', '--no-audit',
    '--no-fund', '--no-package-lock', '--prefer-offline',
    resolve(upstream), sql, 'pg@8.23.1', '@types/pg@8.23.1',
    ...(process.env.SPARK_TARBALL ? [resolve(process.env.SPARK_TARBALL)] : []),
  ]);

  const { exports } = JSON.parse(await readFile(
    join(consumer, 'node_modules/iceberg-typescript/package.json'), 'utf8',
  ));
  if (!Object.hasOwn(exports, './catalog-sql')) {
    const fixture = join(consumer, 'round-trip.mts');
    const source = await readFile(fixture, 'utf8');
    await writeFile(fixture, source.replace(
      "'iceberg-typescript/catalog-sql'", "'iceberg-typescript/sql'",
    ));
  }

  run([
    join(root, 'node_modules', 'typescript', 'bin', 'tsc'),
    '--noEmit',
    '--strict',
    // Iceberg's optional cloud adapters have type imports absent in this test.
    '--skipLibCheck',
    '--module',
    'NodeNext',
    '--target',
    'ES2024',
    '--lib',
    'ES2024,ESNext.Array,DOM',
    '--typeRoots',
    join(root, 'node_modules', '@types'),
    '--types',
    'node',
    'round-trip.mts',
    'java-round-trip.mts',
  ]);
  const orders = join(workspace, 'orders');
  run(['--input-type=module', '-e', `
    import { LocalTable } from 'iceberg-typescript/table';
    const table = await LocalTable.create(process.argv[1], {
      type: 'struct',
      'schema-id': 0,
      fields: [{ id: 1, name: 'id', type: 'long', required: true }],
    });
    await table.append([{ id: 1n }, { id: 2n }]);
  `, orders]);
  assert.equal(
    await runReadmeExample(
      consumer, 'Connect an Iceberg table', [orders], 'GUIDE.md',
    ),
    '[ [ 2n ] ]',
    'GUIDE.md Iceberg table example output',
  );
  const tests = ['round-trip.mts'];
  if (process.env.ICEBERG_INTEROP_JAVA_CLASSPATH) {
    tests.push('java-round-trip.mts');
  }
  run(['--experimental-strip-types', '--test', ...tests]);
  if (process.env.ICEBERG_INTEROP_WEB === '1') {
    const { testWebRestPackage } = await import('./test-package-web.mjs');
    await testWebRestPackage(consumer);
  }
} finally {
  await rm(workspace, { recursive: true, force: true });
}
