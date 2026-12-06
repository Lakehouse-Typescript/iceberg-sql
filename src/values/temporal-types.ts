export function isTimestampType(
  type: string,
): type is 'timestamp' | 'timestamptz' {
  return type === 'timestamp' || type === 'timestamptz';
}
