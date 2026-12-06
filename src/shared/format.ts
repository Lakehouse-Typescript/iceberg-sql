export function zeroPad(
  value: string | number | bigint,
  width: number,
): string {
  return String(value).padStart(width, '0');
}

export function quoteSqlIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}
