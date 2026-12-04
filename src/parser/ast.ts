import type { SqlIntervalType } from '../values/interval.ts';

export interface Name {
  name: string;
}

export interface QName extends Name {
  schema?: string | undefined;
  path?: readonly string[];
  branchFallback?: {
    target: QName;
    branch: string;
    hasSnapshot?: boolean | undefined;
  } | undefined;
}

export interface DataType extends Name {
  modifiers?: number[];
  fields?: ColumnDefinition[];
  element?: DataType;
  entries?: [DataType, DataType];
}

export type Statement =
  | SelectStatement
  | InsertStatement
  | MutationStatement
  | ShowStatement
  | CreateTableStatement
  | CreateViewStatement
  | CreateNamespaceStatement
  | DropTableStatement
  | AlterTableStatement
  | CallStatement
  | ExplainStatement;

export interface ExplainStatement {
  type: 'explain-analyze';
  query: SelectStatement;
}
export type SelectStatement =
  | SelectFromStatement
  | WithStatement
  | ValuesStatement
  | SetStatement
  | OrderedStatement;

export interface ShowStatement {
  type: 'show';
  objects: 'tables' | 'namespaces';
  namespace?: QName | undefined;
}

export interface CreateTableStatement {
  type: 'create-table';
  target: QName;
  ifNotExists: boolean;
  orReplace?: boolean | undefined;
  columns: ColumnDefinition[];
  constraints?: TableConstraintDefinition[] | undefined;
  partitions?: PartitionTransform[];
  location?: string;
  properties?: Record<string, string>;
  source?: SelectStatement;
}

export interface CreateViewStatement {
  type: 'create-view';
  target: QName;
  ifNotExists: boolean;
  query: SelectStatement;
  querySql: string;
}

export type TableConstraintDefinition = {
  name: string;
  enforced: boolean;
} & (
  | { type: 'check'; expression: Expr }
  | { type: 'unique' | 'primary-key'; columns: string[] }
);

export interface ColumnDefinition {
  name: string;
  dataType: DataType;
  required: boolean;
  comment?: string | undefined;
  defaultExpression?: Expr | undefined;
}

export interface PartitionTransform {
  transform: string;
  source: string;
  argument?: number | undefined;
  name?: string | undefined;
}

export interface AlterTableStatement {
  type: 'alter-table';
  target: QName;
  action:
    | { type: 'add-column'; column: ColumnDefinition }
    | { type: 'update-column-type'; column: string; dataType: DataType }
    | { type: 'set-column-nullability'; column: string; required: boolean }
    | { type: 'update-column-default'; column: string; value: Expr | null }
    | { type: 'rename-column'; column: string; name: string }
    | { type: 'drop-column'; column: string }
    | { type: 'set-identifier-fields'; columns: string[] }
    | { type: 'set-properties'; properties: Record<string, string> }
    | { type: 'add-constraint'; constraint: TableConstraintDefinition }
    | { type: 'drop-constraint'; name: string }
    | { type: 'validate-constraint'; name: string }
    | { type: 'add-partition'; field: PartitionTransform }
    | { type: 'drop-partition'; name: string | PartitionTransform }
    | {
        type: 'replace-partition';
        name: string | PartitionTransform;
        field: PartitionTransform;
      }
    | {
        type: 'create-ref';
        ref: 'branch' | 'tag';
        name: string;
        ifNotExists: boolean;
        version?: Expr | undefined;
      }
    | {
        type: 'drop-ref';
        ref: 'branch' | 'tag';
        name: string;
        ifExists: boolean;
      };
}

export interface CallStatement {
  type: 'call-statement';
  procedure: QName;
  args: { name?: string | undefined; value: Expr }[];
}

export interface CreateNamespaceStatement {
  type: 'create-namespace';
  target: QName;
  ifNotExists: boolean;
}

export interface DropTableStatement {
  type: 'drop-table';
  target: QName;
  ifExists: boolean;
  purge: boolean;
}

export interface InsertStatement {
  type: 'insert';
  target: QName;
  branch?: string | undefined;
  columns?: Name[] | undefined;
  source: SelectStatement;
  overwrite?: 'partitions' | 'table' | undefined;
  staticPartitions?: { column: Name; value: Expr }[] | undefined;
  partitionColumns?: Name[] | undefined;
}

export type AliasedTable = QName & {
  alias?: string | undefined;
  branch?: string | undefined;
};
export type Assignment = { column: ExprRef; value: Expr };
export type MutatingAction =
  | { type: 'delete' }
  | { type: 'update'; assignments: Assignment[] | '*' };
export type MergeAction =
  | MutatingAction
  | { type: 'insert'; columns?: Name[] | undefined; values: Expr[] | '*' };
export type MutationStatement =
  | { type: 'delete'; target: AliasedTable; where?: Expr | undefined }
  | {
      type: 'update';
      target: AliasedTable;
      where?: Expr | undefined;
      assignments: Assignment[];
    }
  | {
      type: 'merge';
      target: AliasedTable;
      source: From;
      on: Expr;
      actions: {
        match: 'matched' | 'by-target' | 'by-source';
        when?: Expr | undefined;
        action: MergeAction;
      }[];
    };

export interface WithStatement {
  type: 'with';
  recursive: boolean;
  bind: {
    alias: Name;
    columns?: Name[] | undefined;
    maxRecursionLevel?: number | undefined;
    statement: SelectStatement;
  }[];
  in: SelectStatement;
}

export interface ValuesStatement {
  type: 'values';
  values: Expr[][];
}

export interface SetStatement {
  type: 'set';
  operation: 'union' | 'intersect' | 'except';
  all: boolean;
  left: SelectStatement;
  right: SelectStatement;
}

export interface QueryTail {
  orderBy?: OrderBy[] | undefined;
  limit?: { limit?: Expr | undefined; offset?: Expr | undefined } | undefined;
}

export interface OrderedStatement extends QueryTail {
  type: 'ordered';
  source: SelectStatement;
}

export interface SelectFromStatement extends QueryTail {
  type: 'select';
  columns: SelectedColumn[];
  from?: From[] | undefined;
  where?: Expr | undefined;
  groupBy?: GroupBy | undefined;
  having?: Expr | undefined;
  windows?:
    | { name: string; specification: WindowSpecification }[]
    | undefined;
  distinct?: 'distinct' | undefined;
}

export interface GroupBy {
  items: GroupingItem[];
  columns?: Expr[] | undefined;
  correlationKeys?: Expr[] | undefined;
}

export type GroupingItem = Expr | GroupingClause;

export interface GroupingClause {
  type: 'grouping-tuple' | 'grouping-sets' | 'rollup' | 'cube';
  items: GroupingItem[];
}

export function isGroupingClause(item: GroupingItem): item is GroupingClause {
  return (
    item.type === 'grouping-tuple' ||
    item.type === 'grouping-sets' ||
    item.type === 'rollup' ||
    item.type === 'cube'
  );
}

export function groupingExpressions(groupBy?: GroupBy): Expr[] {
  if (!groupBy) {
    return [];
  }
  const expressions = (items: readonly GroupingItem[]): Expr[] =>
    items.flatMap((item) =>
      isGroupingClause(item) ? expressions(item.items) : [item],
    );
  return [...(groupBy.columns ?? []), ...expressions(groupBy.items)];
}

export interface SelectedColumn {
  expr: Expr;
  alias?: Name | undefined;
  aliases?: Name[] | undefined;
}

export interface OrderBy {
  by: Expr;
  order?: 'ASC' | 'DESC' | undefined;
  nulls?: 'FIRST' | 'LAST' | undefined;
}

export type JoinType =
  | 'INNER JOIN'
  | 'CROSS JOIN'
  | 'SEMI JOIN'
  | 'ANTI JOIN'
  | 'LEFT JOIN'
  | 'RIGHT JOIN'
  | 'FULL JOIN';

export interface Join {
  type: JoinType;
  on?: Expr;
  using?: Name[];
  natural?: boolean;
}

export interface SnapshotClause {
  readonly kind: 'version' | 'timestamp';
  readonly value: Expr;
}

export interface SnapshotRangeClause {
  readonly kind: 'changes' | 'appends';
  readonly start: Expr;
  readonly end: Expr;
  readonly computeUpdates?: Expr | undefined;
}

export type From = (
  | {
      type: 'table';
      name: QName & {
        alias?: string | undefined;
        columnNames?: Name[] | undefined;
      };
      snapshot?: SnapshotClause | undefined;
      range?: SnapshotRangeClause | undefined;
    }
  | {
      type: 'statement';
      statement: SelectStatement;
      alias?: string | undefined;
      columnNames?: Name[] | undefined;
    }
  | {
      type: 'unnest';
      value: Expr;
      alias: string;
      columnNames?: Name[] | undefined;
      ordinality: boolean;
    }
) & { join?: Join };

export interface ExprRef {
  type: 'ref';
  name: string;
  table?: QName | undefined;
  dateFallback?: string | undefined;
}

export interface ExprCall {
  type: 'call';
  function: QName;
  args: Expr[];
  timestampFallback?: string | undefined;
  distinct?: 'distinct' | undefined;
  filter?: Expr | undefined;
  over?: WindowSpecification;
  ignoreNulls?: boolean | undefined;
}

export interface WindowSpecification {
  base?: string | undefined;
  partitionBy?: Expr[] | undefined;
  orderBy?: OrderBy[] | undefined;
  frame?:
    | {
        unit: 'rows' | 'range';
        start: WindowBound;
        end: WindowBound;
      }
    | undefined;
}

export type WindowBound =
  | { type: 'unbounded-preceding' | 'current' | 'unbounded-following' }
  | { type: 'preceding' | 'following'; offset: Expr };

export type ComparisonOp = '=' | '!=' | '<' | '<=' | '>' | '>=';

export type BinaryOp =
  | 'OR'
  | 'AND'
  | ComparisonOp
  | '+'
  | '-'
  | '*'
  | '/'
  | 'DIV'
  | '%'
  | 'LIKE'
  | 'NOT LIKE'
  | 'ILIKE'
  | 'NOT ILIKE'
  | 'RLIKE'
  | 'IN'
  | 'NOT IN'
  | '||'
  | 'IS DISTINCT FROM'
  | 'IS NOT DISTINCT FROM';

export type UnaryOp =
  | '+'
  | '-'
  | 'NOT'
  | 'IS NULL'
  | 'IS NOT NULL'
  | 'IS TRUE'
  | 'IS NOT TRUE'
  | 'IS FALSE'
  | 'IS NOT FALSE';

export type Expr =
  | SelectStatement
  | ExprRef
  | ExprCall
  | { type: 'null' }
  | { type: 'integer'; value: string; bigint?: true }
  | { type: 'double'; value: string; float?: true }
  | { type: 'numeric' | 'string'; value: string }
  | { type: 'interval'; intervalType: SqlIntervalType; value: string }
  | { type: 'boolean'; value: boolean }
  | { type: 'parameter'; name: string }
  | { type: 'subscript'; value: Expr; index: Expr }
  | { type: 'field'; value: Expr; name: string }
  | {
      type: 'binary';
      op: BinaryOp;
      left: Expr;
      right: Expr;
      escape?: Expr;
      quantifier?: 'ALL' | 'ANY';
    }
  | { type: 'unary'; op: UnaryOp; operand: Expr }
  | { type: 'cast'; operand: Expr; to: DataType; onError?: 'null' }
  | {
      type: 'ternary';
      op: 'BETWEEN' | 'NOT BETWEEN';
      value: Expr;
      lo: Expr;
      hi: Expr;
    }
  | { type: 'list'; expressions: Expr[] }
  | {
      type: 'case';
      value?: Expr | undefined;
      whens: { when: Expr; value: Expr }[];
      else?: Expr | undefined;
    }
  | { type: 'extract'; field: Name; from: Expr }
  | {
      type: 'substring';
      value: Expr;
      from?: Expr | undefined;
      for?: Expr | undefined;
    };
