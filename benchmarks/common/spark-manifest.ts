import assert from 'node:assert/strict';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isList, isRecord, isRegisteredFixture } from './fixture-data.ts';

export function sparkIdentifiers(sql: string): string {
  return sql.replace(/'(?:''|[^'])*'|"(?:""|[^"])*"/g, (token) => {
    if (token.startsWith("'")) {
      return token;
    }
    return (
      '`' +
      token.slice(1, -1).replaceAll('""', '"').replaceAll('`', '``') +
      '`'
    );
  });
}

interface Query {
  readonly name: string;
  readonly sql: string;
  readonly originalSql?: string;
  readonly sparkSql?: string;
}

async function directoryManifest(directory: string) {
  const fixture: unknown = JSON.parse(
    await readFile(join(directory, 'iceberg.json'), 'utf8'),
  );
  assert(
    isRegisteredFixture(fixture),
    'Expected a registered Iceberg fixture',
  );
  const files = (await readdir(directory))
    .filter((name) => /^q\d\d\.sql$/.test(name))
    .sort();
  const queries = await Promise.all(
    files.map(async (file): Promise<Query> => {
      const original = await readFile(join(directory, file), 'utf8');
      const name = file.slice(0, -4);
      if (fixture.workload === 'tpcds') {
        const sql = sparkIdentifiers(original);
        return {
          name,
          sql,
          ...(sql !== original && { originalSql: original }),
        };
      }
      if (name === 'q22') {
        const sparkSql = original.replace(
          /\bsubstring\((\w+) FROM (\d+) FOR (\d+)\)/gi,
          'substring($1, $2, $3)',
        );
        return {
          name,
          sql: original,
          ...(sparkSql !== original && { sparkSql }),
        };
      }
      return { name, sql: original };
    }),
  );
  return { tables: fixture.tables, queries };
}

async function workloadManifest(path: string) {
  const bundle: unknown = JSON.parse(await readFile(path, 'utf8'));
  assert(
    isRecord(bundle) && isList(bundle.tables) && isList(bundle.queries),
    'Expected a workload bundle',
  );
  const queries = bundle.queries.map((query): Query => {
    assert(
      isRecord(query) &&
        typeof query.name === 'string' &&
        typeof query.sql === 'string',
    );
    return { name: query.name, sql: query.sql };
  });
  return { tables: bundle.tables, queries };
}

if (fileURLToPath(import.meta.url) === resolve(process.argv[1] ?? '')) {
  const [source, output, ...names] = process.argv.slice(2);
  assert(
    source && output,
    'Usage: node benchmarks/common/spark-manifest.ts <fixture or bundle> ' +
      '<manifest.json> [query names]',
  );
  const manifest = (await stat(source)).isDirectory()
    ? await directoryManifest(source)
    : await workloadManifest(source);
  const queries = names.length
    ? manifest.queries.filter(({ name }) => names.includes(name))
    : manifest.queries;
  assert(
    queries.length &&
      (!names.length || queries.length === new Set(names).size),
    'Missing benchmark queries',
  );
  await writeFile(
    output,
    JSON.stringify({ ...manifest, queries }, null, 2) + '\n',
  );
}
