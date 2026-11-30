import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseSql } from '../../../src/parser/parse.ts';
import { tokenize } from '../../../src/parser/tokenize.ts';

const workflowDirectory = new URL('../../workflows/', import.meta.url);
const suite = readFileSync(
  new URL('../../workflows/suite.test.ts', import.meta.url),
  'utf8',
);

function workflowIds(): number[] {
  return readdirSync(workflowDirectory)
    .filter((name) =>
      name.endsWith('.ts') && suite.includes(`from './${name}'`),
    )
    .flatMap((name) => {
      const source = readFileSync(new URL(name, workflowDirectory), 'utf8');
      return Array.from(
        source.matchAll(/^ {2,4}id: (\d+),/gmu),
        ([, id]) => Number(id),
      );
    })
    .sort((left, right) => left - right);
}

test('workflow guide lists every runnable Iceberg scenario', () => {
  const guide = readFileSync(
    new URL('../../../docs/iceberg-workflows.md', import.meta.url),
    'utf8',
  );
  const documentedIds = Array.from(
    guide.matchAll(/^- \*\*(\d{2}) /gmu),
    ([, id]) => Number(id),
  );
  const runnableIds = workflowIds();
  assert.equal(new Set(runnableIds).size, runnableIds.length);
  assert.deepEqual(documentedIds, runnableIds);
});

test('SQL examples in the guides parse as documented statements', () => {
  const guides = [
    new URL('../../../docs/api.md', import.meta.url),
    new URL('../../../docs/compatibility.md', import.meta.url),
    new URL('../../../docs/iceberg-workflows.md', import.meta.url),
  ];
  let statementCount = 0;
  for (const guide of guides) {
    const source = readFileSync(guide, 'utf8');
    for (const match of source.matchAll(
      /^```sql\r?\n([\s\S]*?)^```/gmu,
    )) {
      const block = match[1];
      if (block === undefined) {
        continue;
      }
      const tokens = tokenize(block);
      let start = 0;
      for (const token of tokens) {
        if (token.text !== ';') {
          continue;
        }
        const statement = block.slice(start, token.offset);
        if (tokenize(statement).some(({ kind }) => kind !== 'end')) {
          parseSql(statement);
          statementCount++;
        }
        start = token.end;
      }
      const statement = block.slice(start);
      if (tokenize(statement).some(({ kind }) => kind !== 'end')) {
        parseSql(statement);
        statementCount++;
      }
    }
  }
  assert(statementCount > 0);
});
