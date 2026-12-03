import type { QName, Statement } from './ast.ts';
import { StatementParser } from './statement-parser.ts';
import { SqlLimitError } from '../runtime/limits.ts';
import type { SqlLimits } from '../runtime/limits.ts';

export function parseSql(
  sql: string,
  {
    maxSqlLength,
    maxSqlTokens,
    dialect,
  }: Pick<SqlLimits, 'maxSqlLength' | 'maxSqlTokens'> & {
    dialect?: 'trino' | undefined;
  } = {},
): Statement {
  if (maxSqlLength !== undefined && sql.length > maxSqlLength) {
    throw new SqlLimitError(
      'maxSqlLength', maxSqlLength, sql.length,
      `SQL exceeded its length limit of ${maxSqlLength} UTF-16 code units`,
      'Parser',
    );
  }
  return new StatementParser(
    sql, maxSqlTokens, dialect === 'trino',
  ).parse();
}

export function parseTableIdentifier(sql: string): QName {
  return new StatementParser(sql).tableIdentifier();
}
