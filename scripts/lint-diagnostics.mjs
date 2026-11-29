export function lintDiagnostics(check) {
  let findings = 0;

  function report(file, line, column, rule, message) {
    const normalized = file.replaceAll('\\', '/');
    const location = [normalized, line, column]
      .filter((part) => part !== undefined)
      .join(':');
    console.error(`${location}: ${rule}: ${message}`);
    findings++;
  }

  function finish() {
    if (findings > 0) {
      process.exitCode = 1;
    }
    console.log(`${check}: ${findings} findings`);
  }

  return { report, finish };
}
