export function quoteSqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function normalizeDecimalText(value: string): string {
  return value.includes('.')
    ? value.replace(/0+$/, '').replace(/\.$/, '')
    : value;
}
