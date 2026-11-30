export function identifierKey(name: string): string {
  return name.toLowerCase();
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
