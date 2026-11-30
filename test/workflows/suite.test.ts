import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { analytics } from './analytics.ts';
import { delivery } from './delivery.ts';
import { createLake } from './lake.ts';
import type { Lake } from './lake.ts';
import { snapshots } from './snapshots.ts';
import { restCatalogV4 } from './catalog-rest-v4.ts';
import { sqlFeatures } from './sql-features.ts';
import { writeCorrectness } from './write-correctness.ts';

const workflows = [
  ...analytics,
  ...snapshots,
  ...delivery,
  ...sqlFeatures,
  ...writeCorrectness,
  ...restCatalogV4,
].sort((a, b) => a.id - b.id);
assert.deepEqual(
  workflows.map(({ id }) => id),
  Array.from({ length: workflows.length }, (_, index) => index + 1),
);
assert.equal(
  new Set(workflows.map(({ title }) => title)).size,
  workflows.length,
);

let lake: Lake;
before(async () => { lake = await createLake(); });
after(async () => { await lake?.close(); });
for (const { id, title, run } of workflows) {
  test(String(id).padStart(2, '0') + ' ' + title, () => run(lake));
}
