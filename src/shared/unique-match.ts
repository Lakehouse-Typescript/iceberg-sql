export function uniqueMatch<T>(
  values: Iterable<T, unknown, unknown>,
  matches: (value: T) => boolean,
  ambiguityError: () => Error,
): T | undefined {
  let found = false;
  let match: T | undefined;
  for (const value of values) {
    if (!matches(value)) {
      continue;
    }
    if (found) {
      throw ambiguityError();
    }
    found = true;
    match = value;
  }
  return match;
}
