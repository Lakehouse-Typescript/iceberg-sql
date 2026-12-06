export function sliceCodePoints(
  input: string,
  position: number,
  count?: number,
): string {
  const characters = Array.from(input);
  const offset = position < 0
    ? characters.length + position
    : Math.max(0, position - 1);
  const first = Math.max(0, offset);
  const end = count === undefined
    ? undefined
    : Math.max(first, offset + count);
  return characters.slice(first, end).join('');
}
