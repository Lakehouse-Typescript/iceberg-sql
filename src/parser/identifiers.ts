export function identifierKey(name: string): string {
  return name.toLowerCase();
}

export function addUniqueIdentifier(
  seen: Set<string>,
  name: string,
): boolean {
  const key = identifierKey(name);
  if (seen.has(key)) {
    return false;
  }
  seen.add(key);
  return true;
}

export function hasDuplicateIdentifiers(names: readonly string[]): boolean {
  const seen = new Set<string>();
  return names.some((name) => !addUniqueIdentifier(seen, name));
}

export function sameIdentifier(
  leftName: string | undefined,
  rightName: string | undefined,
): boolean {
  return (
    leftName === rightName ||
    (leftName !== undefined &&
      rightName !== undefined &&
      identifierKey(leftName) === identifierKey(rightName))
  );
}
