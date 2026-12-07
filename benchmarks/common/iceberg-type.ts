const primitiveTypes: Readonly<Record<string, string>> = {
  BIGINT: 'long',
  INTEGER: 'int',
  DATE: 'date',
  VARCHAR: 'string',
};

export function icebergType(
  type: string,
  additionalTypes: Readonly<Record<string, string>> = {},
  unsupportedTypeMessage = 'Unsupported fixture type',
): string {
  const types = Object.hasOwn(additionalTypes, type)
    ? additionalTypes : primitiveTypes;
  const primitive = Object.hasOwn(types, type) ? types[type] : undefined;
  if (primitive !== undefined) {
    return primitive;
  }
  if (/^DECIMAL\(\d+,\d+\)$/i.test(type)) {
    return type.toLowerCase();
  }
  throw new Error(`${unsupportedTypeMessage}: ${type}`);
}
