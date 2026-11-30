import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  isList,
  isRecord,
  isString,
  parseJson,
} from '../common/fixture-data.ts';
import {
  isReferenceResult, isSqlEngine, verifyWorkload,
} from './reference.ts';

const [entry, ...extra] = process.argv.slice(2);
assert(entry && !extra.length, 'Usage: smoke.ts <iceberg-sql entry point>');
const engine: unknown = await import(pathToFileURL(resolve(entry)).href);
assert(isSqlEngine(engine), 'Invalid SQL workload engine');

const reference = parseJson(await readFile(
  new URL('./smoke-reference.json', import.meta.url), 'utf8',
));
assert(
  isRecord(reference) && isString(reference.referenceVersion) &&
    isList(reference.queries) && reference.queries.every(isReferenceResult),
  'Invalid SQL workload reference',
);

const directory = new URL('./queries/', import.meta.url);
const files = (await readdir(directory)).filter(
  (name) => name.endsWith('.sql'),
).sort();
assert.deepEqual(
  files,
  reference.queries.map(({ name }) => `${name}.sql`),
  'Regenerate the workload reference after adding or removing SQL files',
);
const fixture = (await readFile(
  new URL('./smoke-fixture.sql', import.meta.url), 'utf8',
)).trimEnd();
const session = new engine.SqlSession();
for (const query of reference.queries) {
  const sql = await readFile(new URL(`${query.name}.sql`, directory), 'utf8');
  const withClause = /^\s*WITH\s+/iu.exec(sql);
  const workload = withClause
    ? `${fixture},\n${sql.slice(withClause[0].length)}`
    : `${fixture}\n${sql}`;
  try {
    verifyWorkload(await session.query(workload), query, engine);
  } catch (error) {
    throw new Error(`Workload ${query.name} failed`, { cause: error });
  }
}
console.log(
  `Verified ${files.length} SQL workloads against DuckDB ` +
  reference.referenceVersion,
);
