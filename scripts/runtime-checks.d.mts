export interface RuntimeCheck {
  name: string;
  run(): Promise<void>;
}

export function runRuntimeChecks(
  checks: readonly RuntimeCheck[],
): Promise<void>;
