function message(error) {
  return error instanceof Error ? error.message : String(error);
}

class RuntimeChecksError extends Error {
  constructor(failures) {
    super(`Runtime checks failed:\n- ${failures.join('\n- ')}`);
    this.name = 'RuntimeChecksError';
    this.failures = failures;
  }
}

function collectFailures(failures, name, error) {
  if (error instanceof RuntimeChecksError) {
    for (const nested of error.failures) {
      failures.push(`${name}: ${nested}`);
    }
    return;
  }
  if (error instanceof AggregateError) {
    for (const nested of error.errors) {
      collectFailures(failures, name, nested);
    }
    return;
  }
  failures.push(`${name}: ${message(error)}`);
}

export async function runRuntimeChecks(checks) {
  const failures = [];
  for (const check of checks) {
    try {
      await check.run();
    } catch (error) {
      collectFailures(failures, check.name, error);
    }
  }
  if (failures.length) {
    throw new RuntimeChecksError(failures);
  }
}
