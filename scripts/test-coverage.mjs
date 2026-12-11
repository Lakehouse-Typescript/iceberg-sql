import { spawnSync } from 'node:child_process';

const result = spawnSync(process.execPath, [
  '--experimental-strip-types',
  '--experimental-test-coverage',
  '--test',
  'test/unit/*/*.test.ts',
], { stdio: 'inherit' });

if (result.error) {
  throw result.error;
}
process.exitCode = result.status ?? 1;
