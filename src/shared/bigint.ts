export function floorDivide(value: bigint, divisor: bigint): bigint {
  const quotient = value / divisor;
  const remainder = value % divisor;
  return remainder !== 0n && (value < 0n) !== (divisor < 0n)
    ? quotient - 1n
    : quotient;
}

export function floorRemainder(value: bigint, divisor: bigint): bigint {
  return value - floorDivide(value, divisor) * divisor;
}
