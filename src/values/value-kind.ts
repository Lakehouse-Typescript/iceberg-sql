export function hasKind<Value, Kind extends string>(
  value: Value,
  kind: Kind,
): value is Extract<Value, { kind: Kind }> {
  return value !== null && typeof value === 'object' &&
    'kind' in value && value.kind === kind;
}
