export interface Name {
  name: string;
}

export interface QName extends Name {
  schema?: string;
}

export interface DataType extends Name {
  modifiers?: number[];
}

export type Statement = SelectStatement | InsertStatement;
export type SelectStatement = SelectFromStatement | WithStatement | ValuesStatement;

export interface InsertStatement {
  type: 'insert';
  target: QName;
  columns?: Name[];
  source: SelectStatement;
}

export interface WithStatement {
  type: 'with';
  bind: { alias: Name; columns?: Name[]; statement: SelectStatement }[];
  in: SelectStatement;
}

export interface ValuesStatement {
  type: 'values';
  values: Expr[][];
}

export interface SelectFromStatement {
  type: 'select';
  columns: SelectedColumn[];
  from?: From[];
  where?: Expr;
  groupBy?: Expr[];
  having?: Expr;
  orderBy?: OrderBy[];
  limit?: { limit?: Expr; offset?: Expr };
  distinct?: 'distinct';
}

export interface SelectedColumn {
  expr: Expr;
  alias?: Name;
}

export interface OrderBy {
  by: Expr;
  order?: 'ASC' | 'DESC';
  nulls?: 'FIRST' | 'LAST';
}

export type JoinType = 'INNER JOIN' | 'CROSS JOIN' | 'LEFT JOIN' | 'RIGHT JOIN' | 'FULL JOIN';

export interface Join {
  type: JoinType;
  on?: Expr;
  using?: Name[];
}

export type From = ({ type: 'table'; name: QName & { alias?: string; columnNames?: Name[] } } |
  { type: 'statement'; statement: SelectStatement; alias: string; columnNames?: Name[] }) & { join?: Join };

export interface ExprRef {
  type: 'ref';
  name: string;
  table?: QName;
}

export interface ExprCall {
  type: 'call';
  function: QName;
  args: Expr[];
  distinct?: 'distinct';
  filter?: Expr;
}

export type BinaryOp = 'OR' | 'AND' | '=' | '!=' | '<' | '<=' | '>' | '>=' | '+' | '-' | '*' | '/' | '%' |
  'LIKE' | 'NOT LIKE' | 'ILIKE' | 'NOT ILIKE' | 'IN' | 'NOT IN';

export type UnaryOp = '+' | '-' | 'NOT' | 'IS NULL' | 'IS NOT NULL' | 'IS TRUE' | 'IS NOT TRUE' | 'IS FALSE' | 'IS NOT FALSE';

export type Expr = SelectStatement | ExprRef | ExprCall |
  { type: 'null' } |
  { type: 'integer' | 'numeric' | 'string'; value: string } |
  { type: 'boolean'; value: boolean } |
  { type: 'parameter'; name: string } |
  { type: 'binary'; op: BinaryOp; left: Expr; right: Expr } |
  { type: 'unary'; op: UnaryOp; operand: Expr } |
  { type: 'cast'; operand: Expr; to: DataType } |
  { type: 'ternary'; op: 'BETWEEN' | 'NOT BETWEEN'; value: Expr; lo: Expr; hi: Expr } |
  { type: 'list'; expressions: Expr[] } |
  { type: 'case'; value?: Expr; whens: { when: Expr; value: Expr }[]; else?: Expr } |
  { type: 'extract'; field: Name; from: Expr } |
  { type: 'substring'; value: Expr; from?: Expr; for?: Expr };
