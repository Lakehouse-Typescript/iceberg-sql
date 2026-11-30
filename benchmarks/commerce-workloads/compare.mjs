const hasOption = (name) =>
  process.argv.some((argument) =>
    argument === name || argument.startsWith(`${name}=`)
  );

if (!hasOption('--minimum-speedup')) {
  process.argv.push('--minimum-speedup', '2');
}
if (!hasOption('--expected-workloads')) {
  process.argv.push('--expected-workloads', '100');
}

await import('../sql-workloads/compare.ts');
