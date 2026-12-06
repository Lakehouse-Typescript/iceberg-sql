export async function runWithAbortSignal<Result>(
  signal: AbortSignal | undefined,
  operation: () => Result | PromiseLike<Result>,
): Promise<Result> {
  signal?.throwIfAborted();
  const result = await operation();
  signal?.throwIfAborted();
  return result;
}
