import { access, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

export function pairedTrials(directory: string | undefined) {
  if (!directory) {
    return;
  }
  const mark = (name: string) => writeFile(join(directory, name), '');
  const exists = (name: string) =>
    access(join(directory, name)).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') {
          return false;
        }
        throw error;
      },
    );
  async function wait(name: string, retry?: string): Promise<boolean> {
    const stop = performance.now() + 180_000;
    while (performance.now() < stop) {
      if (await exists('failed')) {
        throw new Error('The paired benchmark stopped');
      }
      if (await exists(name)) {
        return true;
      }
      if (retry && (await exists(retry))) {
        return false;
      }
      await setTimeout(10);
    }
    throw new Error(`Timed out waiting for the paired benchmark at ${name}`);
  }
  return {
    id: basename(directory),
    claim: () =>
      writeFile(join(directory, 'iceberg-sql.ready'), '', { flag: 'wx' }),
    fail: () => mark('failed'),
    turn(ticket: number, attempt: number) {
      const first = ticket % 2 === 0;
      const prefix = `${ticket}-${attempt}`;
      return {
        async start() {
          if (first) {
            if (ticket > 0 && attempt === 0) {
              await wait(`${ticket - 1}.done`);
            }
            return true;
          }
          return wait(`${prefix}.first.pass`, `${prefix}.first.retry`);
        },
        async finish(pass: boolean) {
          const side = first ? 'first' : 'second';
          await mark(`${prefix}.${side}.${pass ? 'pass' : 'retry'}`);
          if (first) {
            return wait(`${prefix}.second.pass`, `${prefix}.second.retry`);
          }
          if (pass) {
            await mark(`${ticket}.done`);
          }
          return pass;
        },
      };
    },
  };
}
