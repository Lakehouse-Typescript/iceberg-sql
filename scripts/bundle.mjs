import { build } from 'esbuild';
import { readdir, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

// Workers resolve sibling entry points relative to the shared ESM chunks.
const entries = [
  'index',
  'error-catalog',
  'query/join/grouped-count',
  'query/select/top-n-partition',
  'query/aggregate/column-partition',
  'iceberg/scan/column-partition-collect',
];
const { outputFiles } = await build({
  entryPoints: entries.map(name => 'src/' + name + '.ts'),
  entryNames: '[name]',
  outdir: 'dist',
  bundle: true,
  splitting: true,
  packages: 'external',
  platform: 'neutral',
  format: 'esm',
  target: 'es2022',
  sourcemap: true,
  write: false,
});

const generated = new Set(outputFiles.map(file => file.path));
for (const path of await readdir('dist', { recursive: true })) {
  const file = resolve('dist', path);
  if (/\.js(?:\.map)?$/.test(path) && !generated.has(file)) {
    await rm(file);
  }
}
await Promise.all(outputFiles.map(file => writeFile(file.path, file.contents)));
