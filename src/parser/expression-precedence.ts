/** Binding powers used by SQL expression parsing. Higher levels bind first. */
export const expressionPrecedence: Readonly<Record<
  | 'lowest'
  | 'or'
  | 'and'
  | 'not'
  | 'is'
  | 'comparison'
  | 'predicate'
  | 'additive'
  | 'multiplicative'
  | 'unary'
  | 'windowBound',
  number
>> = {
  lowest: 1,
  or: 1,
  and: 2,
  not: 3,
  is: 4,
  comparison: 5,
  predicate: 6,
  additive: 7,
  multiplicative: 8,
  unary: 9,
  windowBound: 7,
};
