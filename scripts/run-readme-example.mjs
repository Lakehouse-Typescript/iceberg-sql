import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function runReadmeExample(
  consumer, heading, args = [], filename = 'README.md',
) {
  const markdown = await readFile(
    join(consumer, 'node_modules', 'iceberg-sql', filename),
    'utf8',
  );
  const section = markdown.split(/^## /mu)
    .find((part) => part.split(/\r?\n/u, 1)[0] === heading);
  const example = section?.match(/^```js\r?\n([\s\S]+?)^```\r?$/mu)?.[1];
  assert.ok(
    example, `Missing JavaScript example under "${heading}" in ${filename}`,
  );

  const file = join(consumer, 'readme-example.mjs');
  await writeFile(file, example);
  return execFileSync(process.execPath, [file, ...args], {
    cwd: consumer,
    encoding: 'utf8',
  }).trim();
}
