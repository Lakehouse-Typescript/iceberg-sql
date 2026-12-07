const codes = {
  ACCESS_DENIED: true,
  AMBIGUOUS_COLUMN: true,
  CARDINALITY_VIOLATION: true,
  CATALOG_NOT_FOUND: true,
  COLUMN_NOT_FOUND: true,
  COMMIT_STATE_UNKNOWN: true,
  DIVISION_BY_ZERO: true,
  INTERNAL_ERROR: true,
  INVALID_ARGUMENT: true,
  INVALID_ARRAY_INDEX: true,
  INVALID_OPERATION: true,
  INVALID_RESPONSE: true,
  LIMIT_EXCEEDED: true,
  MISSING_PARAMETER: true,
  NUMERIC_OUT_OF_RANGE: true,
  SNAPSHOT_NOT_FOUND: true,
  SYNTAX_ERROR: true,
  TABLE_NOT_FOUND: true,
  UNSUPPORTED_FEATURE: true,
};

export type SqlErrorCode = keyof typeof codes;

function isSqlErrorCode(value: unknown): value is SqlErrorCode {
  return typeof value === 'string' && Object.hasOwn(codes, value);
}

export class SqlError<Code extends SqlErrorCode = SqlErrorCode> extends Error {
  readonly sqlCode: Code;

  constructor(code: Code, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SqlError';
    this.sqlCode = code;
  }
}

export function invalidArgument(
  message: string,
  options?: ErrorOptions,
): SqlError<'INVALID_ARGUMENT'> {
  return new SqlError('INVALID_ARGUMENT', message, options);
}

export class SqlSyntaxError extends SyntaxError {
  readonly sqlCode = 'SYNTAX_ERROR';
  readonly offset: number;
  readonly line: number;
  readonly column: number;
  readonly endOffset: number;
  readonly endLine: number;
  readonly endColumn: number;

  constructor(sql: string, offset: number, message: string, end = offset) {
    const [line, column] = sourcePosition(sql, offset);
    super(`${message} at line ${line}, column ${column}`);
    this.name = 'SqlSyntaxError';
    this.offset = offset;
    this.line = line;
    this.column = column;
    this.endOffset = end;
    [this.endLine, this.endColumn] = end === offset
      ? [line, column]
      : sourcePosition(sql, end);
  }
}

function sourcePosition(sql: string, offset: number): [number, number] {
  let line = 1;
  let lineStart = 0;
  for (const match of sql.matchAll(/\r\n?|\n/g)) {
    const end = match.index + match[0].length;
    if (end > offset) {
      break;
    }
    line++;
    lineStart = end;
  }
  return [line, offset - lineStart + 1];
}

/** Reads the outer SQL code or Iceberg's unknown commit classification. */
export function getSqlErrorCode(error: unknown): SqlErrorCode | undefined {
  if (typeof error !== 'object' || error === null) {
    return;
  }
  try {
    const code: unknown = Object.getOwnPropertyDescriptor(error, 'sqlCode')
      ?.value;
    if (isSqlErrorCode(code)) {
      return code;
    }
    const icebergCode: unknown = Object.getOwnPropertyDescriptor(
      error, 'icebergCode',
    )?.value;
    if (icebergCode === 'COMMIT_STATE_UNKNOWN') {
      return icebergCode;
    }
  } catch {
    // An arbitrary thrown value can be a proxy with a throwing trap.
  }
}

export function isInvalidValueError(error: unknown): boolean {
  const code = getSqlErrorCode(error);
  return code === 'INVALID_ARGUMENT' || code === 'NUMERIC_OUT_OF_RANGE';
}
