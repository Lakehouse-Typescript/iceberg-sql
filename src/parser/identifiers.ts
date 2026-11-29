export function identifierKey(name: string): string {
  return name.toLowerCase();
}

export function sameIdentifier(
  a: string | undefined,
  b: string | undefined,
): boolean {
  return (
    a === b ||
    (a !== undefined &&
      b !== undefined &&
      identifierKey(a) === identifierKey(b))
  );
}
