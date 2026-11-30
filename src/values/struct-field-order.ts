interface StructValue {
  readonly fields: Readonly<Record<string, unknown>>;
}

const declaredOrders = new WeakMap<object, readonly string[]>();

export function setStructFieldOrder(
  value: object,
  order: readonly string[],
): void {
  declaredOrders.set(value, order);
}

export function structFieldOrder(value: StructValue): readonly string[] {
  return declaredOrders.get(value) ?? Object.keys(value.fields);
}
