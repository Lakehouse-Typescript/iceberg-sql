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
  const primitive = Object.hasOwn(additionalTypes, type)
    ? additionalTypes[type]
    : Object.hasOwn(primitiveTypes, type)
    ? primitiveTypes[type]
    : undefined;
  if (primitive !== undefined) {
    return primitive;
  }
  if (/^DECIMAL\(\d+,\d+\)$/i.test(type)) {
    return type.toLowerCase();
  }
  throw new Error(`${unsupportedTypeMessage}: ${type}`);
}
