/** Maximum nesting used to bound recursive SQL parsing. */
export const maximumSqlNestingDepth = 256;

/** Maximum number of wrappers or infix operators in one expression. */
export const maximumSqlExpressionChainLength = maximumSqlNestingDepth;
