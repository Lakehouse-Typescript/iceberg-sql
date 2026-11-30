import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export function cpuProbe(
  affinity: string | undefined,
  maximumBackgroundCores: number,
) {
  if (!maximumBackgroundCores) {
    return;
  }
  if (!affinity) {
    throw new Error('Background CPU checks require Linux CPU affinity');
  }
  const cores = new Set<number>();
  for (const range of affinity.split(',')) {
    const [first, last = first] = range.split('-').map(Number);
    if (first === undefined || last === undefined) {
      throw new Error(`Invalid CPU range: ${range}`);
    }
    for (let core = first; core <= last; core++) {
      cores.add(core);
    }
  }
  const tickMs =
    1000 /
    Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }));
  const busyMs = () => {
    let busy = 0;
    for (const line of readFileSync('/proc/stat', 'utf8').split('\n')) {
      const match = /^cpu(\d+)\s+(.*)/.exec(line);
      const [, core, fields] = match ?? [];
      if (fields === undefined || !cores.has(Number(core))) {
        continue;
      }
      const time = fields.trim().split(/\s+/).map(Number);
      for (const field of [0, 1, 2, 5, 6, 7]) {
        const ticks = time[field];
        if (ticks === undefined) {
          throw new Error(`Missing CPU timing field ${field}`);
        }
        busy += ticks;
      }
    }
    return busy * tickMs;
  };
  return () => {
    const start = busyMs();
    const cpu = process.cpuUsage();
    return (elapsedMs: number) => {
      const { user, system } = process.cpuUsage(cpu);
      const backgroundMs = busyMs() - start - (user + system) / 1000;
      return (
        backgroundMs <= Math.max(60, maximumBackgroundCores * elapsedMs)
      );
    };
  };
}
