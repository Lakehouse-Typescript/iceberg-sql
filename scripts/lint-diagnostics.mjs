export function lintDiagnostics(check) {
  let findings = 0;

  function report(file, line, column, rule, message) {
    const normalized = file.replaceAll('\\', '/');
    const location = [normalized, line, column]
      .filter((part) => part !== undefined)
      .join(':');
    console.warn(`${location}: warning: ${rule}: ${message}`);
    findings++;
  }

  function finish() {
    console.log(`${check}: ${findings} findings`);
  }

  return { report, finish };
}
