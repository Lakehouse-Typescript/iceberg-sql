import type {
  Expr,
  From,
  Join,
  JoinType,
  OrderBy,
  QName,
  SelectFromStatement,
  SelectStatement,
  SnapshotClause,
  WithStatement,
  QueryTail,
  SetStatement,
  ValuesStatement,
  SnapshotRangeClause,
  GroupBy,
  GroupingClause,
  GroupingItem,
} from './ast.ts';
import { groupingExpressions, isGroupingClause } from './ast.ts';
import { LiteralParser } from './literal-parser.ts';

export abstract class QueryParser extends LiteralParser {
  protected startsQuery(): boolean {
    let ahead = 0;
    while (this.has('(', ahead)) {
      ahead++;
    }
    if (
      !this.has('select', ahead) &&
      !this.has('with', ahead) &&
      !this.has('values', ahead)
    ) {
      return false;
    }
    if (!ahead) {
      return true;
    }
    let depth = ahead;
    while (this.peek(ahead).kind !== 'end') {
      if (this.has('(', ahead)) {
        depth++;
      }
      if (this.has(')', ahead) && --depth === 0) {
        return [
          ')',
          'union',
          'intersect',
          'except',
          'order',
          'limit',
          'offset',
        ].some((word) => this.has(word, ahead + 1));
      }
      ahead++;
    }
    return false;
  }

  protected query(): SelectStatement {
    return this.nested(() => {
      if (this.take('with')) {
        return this.#with();
      }
      let statement = this.#intersections();
      while (this.has('union') || this.has('except')) {
        const operation = this.has('union') ? 'union' : 'except';
        this.position++;
        statement = this.#setOperation(operation, statement, () =>
          this.#intersections(),
        );
      }
      const tail = this.#queryTail();
      if (!tail.orderBy && !tail.limit) {
        return statement;
      }
      if (
        statement.type === 'select' &&
        !statement.orderBy &&
        !statement.limit
      ) {
        return { ...statement, ...tail };
      }
      return { type: 'ordered', source: statement, ...tail };
    });
  }

  #setOperation(
    operation: SetStatement['operation'],
    left: SelectStatement,
    right: () => SelectStatement,
  ): SetStatement {
    const all = this.take('all');
    if (!all) {
      this.take('distinct');
    }
    return { type: 'set', operation, all, left, right: right() };
  }

  #intersections(): SelectStatement {
    let statement = this.#queryTerm();
    while (this.take('intersect')) {
      statement = this.#setOperation('intersect', statement, () =>
        this.#queryTerm(),
      );
    }
    return statement;
  }

  #queryTerm(): SelectStatement {
    if (this.take('select')) {
      return this.#select();
    }
    if (this.take('values')) {
      return this.#values();
    }
    if (this.take('(')) {
      const statement = this.query();
      this.expect(')');
      return statement;
    }
    return this.error('Expected SELECT, WITH, or VALUES');
  }

  #values(inFrom = false): ValuesStatement {
    const values: Expr[][] = [];
    do {
      this.expect('(');
      values.push(this.list(() => this.expression()));
      this.expect(')');
    } while ((!inFrom || this.has('(', 1)) && this.take(','));
    return { type: 'values', values };
  }

  #with(): WithStatement {
    const recursive = this.take('recursive');
    const bind = this.list(() => {
      const alias = this.name();
      const columns = this.columnNames();
      let maxRecursionLevel: number | undefined;
      if (recursive && this.take('max')) {
        this.expect('recursion');
        this.expect('level');
        const token = this.peek();
        if (
          token.kind !== 'number' ||
          !/^\d+$/.test(token.text) ||
          !Number.isSafeInteger(Number(token.text))
        ) {
          this.error('Expected a nonnegative integer recursion level');
        }
        maxRecursionLevel = Number(token.text);
        this.position++;
      }
      this.expect('as');
      this.expect('(');
      const statement = this.query();
      this.expect(')');
      return { alias, columns, maxRecursionLevel, statement };
    });
    return { type: 'with', recursive, bind, in: this.query() };
  }

  #select(): SelectFromStatement {
    const distinct = this.take('distinct') ? 'distinct' : undefined;
    if (!distinct) {
      this.take('all');
    }
    const columns = this.list(() => ({
      expr: this.expression(),
      alias: this.alias(),
    }));
    const from = this.take('from') ? this.#from() : undefined;
    const where = this.take('where') ? this.expression() : undefined;
    let groupBy: GroupBy | undefined;
    if (this.take('group')) {
      this.expect('by');
      groupBy = this.#groupBy();
    }
    const having = this.take('having') ? this.expression() : undefined;
    const windows = this.take('window')
      ? this.list(() => {
          const { name } = this.name();
          this.expect('as');
          return { name, specification: this.window() };
        })
      : undefined;
    return {
      type: 'select',
      columns,
      from,
      where,
      groupBy,
      having,
      windows,
      distinct,
    };
  }

  #groupBy(): GroupBy {
    const items = this.list(() => this.#groupingItem());
    if (this.has('with') && (this.has('rollup', 1) || this.has('cube', 1))) {
      const type = this.has('rollup', 1) ? 'rollup' : 'cube';
      this.position += 2;
      return { items: [{ type, items }] };
    }
    if (this.has('grouping') && this.has('sets', 1)) {
      if (
        items.some(
          (item) => isGroupingClause(item) && item.type !== 'grouping-tuple',
        )
      ) {
        this.error('Expected grouping columns before GROUPING SETS');
      }
      return {
        columns: groupingExpressions({ items }),
        items: [this.#groupingItem()],
      };
    }
    return { items };
  }

  #groupingItem(): GroupingItem {
    let type: GroupingClause['type'] | undefined;
    if (this.has('grouping') && this.has('sets', 1)) {
      this.position += 2;
      type = 'grouping-sets';
    } else if (this.has('(', 1) && (this.has('cube') || this.has('rollup'))) {
      type = this.has('cube') ? 'cube' : 'rollup';
      this.position++;
    } else if (this.#groupingTuple()) {
      type = 'grouping-tuple';
    }
    if (!type) {
      return this.expression();
    }
    const clause = type;
    return this.nested(() => {
      this.expect('(');
      const items =
        clause === 'grouping-tuple' && this.has(')')
          ? []
          : this.list(() => this.#groupingItem());
      this.expect(')');
      return { type: clause, items };
    });
  }

  #groupingTuple(): boolean {
    if (
      !this.has('(') ||
      ['select', 'with', 'values'].some((word) => this.has(word, 1))
    ) {
      return false;
    }
    if (this.has(')', 1)) {
      return true;
    }
    let depth = 0;
    for (let offset = 1; this.peek(offset).kind !== 'end'; offset++) {
      if (this.has('(', offset) || this.has('[', offset)) {
        depth++;
      } else if (this.has(')', offset) || this.has(']', offset)) {
        if (!depth) {
          return false;
        }
        depth--;
      } else if (!depth && this.has(',', offset)) {
        return true;
      }
    }
    return false;
  }

  #queryTail(): QueryTail {
    let orderBy: OrderBy[] | undefined;
    if (this.take('order')) {
      this.expect('by');
      orderBy = this.list(() => this.orderBy());
    }
    let limit: Expr | undefined;
    let offset: Expr | undefined;
    let hasLimit = this.take('limit');
    if (hasLimit && !this.take('all')) {
      limit = this.expression();
    }
    if (this.take('offset')) {
      offset = this.expression();
      if (!this.take('rows')) {
        this.take('row');
      }
      if (!hasLimit && this.take('limit')) {
        hasLimit = true;
        if (!this.take('all')) {
          limit = this.expression();
        }
      }
    }
    if (this.take('fetch')) {
      if (hasLimit) {
        this.error('Use either FETCH or LIMIT');
      }
      if (!this.take('first')) {
        this.expect('next');
      }
      limit =
        this.has('row') || this.has('rows')
          ? { type: 'integer', value: '1' }
          : this.expression();
      if (!this.take('row')) {
        this.expect('rows');
      }
      this.expect('only');
    }
    return {
      orderBy,
      limit: limit || offset ? { limit, offset } : undefined,
    };
  }

  protected orderBy(): OrderBy {
    const by = this.expression();
    let order: OrderBy['order'];
    if (this.take('desc')) {
      order = 'DESC';
    } else if (this.take('asc')) {
      order = 'ASC';
    }
    let nulls: OrderBy['nulls'];
    if (this.take('nulls')) {
      if (this.take('first')) {
        nulls = 'FIRST';
      } else {
        this.expect('last');
        nulls = 'LAST';
      }
    }
    return { by, order, nulls };
  }

  #from(): From[] {
    const sources = [this.source()];
    for (;;) {
      if (this.take(',')) {
        sources.push(this.source());
        continue;
      }
      const natural = this.take('natural');
      const type = this.#joinType();
      if (natural && (!type || type === 'CROSS JOIN')) {
        this.error('Expected INNER, LEFT, RIGHT or FULL JOIN after NATURAL');
      }
      if (!type) {
        return sources;
      }
      const source = this.source();
      const join: Join = { type };
      if (natural) {
        join.natural = true;
      } else if (this.take('using')) {
        join.using =
          this.columnNames() ?? this.error('Expected JOIN column list');
      } else if (type !== 'CROSS JOIN' || this.has('on')) {
        this.expect('on');
        join.on = this.expression();
      }
      sources.push({ ...source, join });
    }
  }

  protected source(): From {
    if (this.take('values')) {
      const statement = this.#values(true);
      return this.#derivedSource(statement, statement.values[0]?.length);
    }
    if (this.take('(')) {
      const statement = this.query();
      this.expect(')');
      return this.#derivedSource(statement);
    }
    const lateral = this.take('lateral');
    if (this.has('unnest') && this.has('(', 1)) {
      this.position += 2;
      const value = this.expression();
      this.expect(')');
      const ordinality = this.take('with');
      if (ordinality) {
        this.expect('ordinality');
      }
      const alias = this.alias()?.name;
      return {
        type: 'unnest',
        value,
        alias: alias ?? 'unnest',
        columnNames: alias ? this.columnNames() : undefined,
        ordinality,
      };
    }
    if (lateral) {
      this.error('Expected UNNEST after LATERAL');
    }
    const wrapped = this.has('table') && this.has('(', 1);
    if (wrapped) {
      this.position += 2;
    }
    let range: SnapshotRangeClause | undefined;
    let name: QName;
    if (
      (this.has('table_changes') || this.has('table_appends')) &&
      this.has('(', 1)
    ) {
      const kind = this.has('table_changes') ? 'changes' : 'appends';
      this.position += 2;
      name = this.qname();
      this.expect(',');
      const start = this.expression();
      this.expect(',');
      const end = this.expression();
      const computeUpdates =
        kind === 'changes' && this.take(',') ? this.expression() : undefined;
      range = { kind, start, end, computeUpdates };
      this.expect(')');
    } else {
      if (wrapped) {
        this.error('Expected TABLE_CHANGES or TABLE_APPENDS');
      }
      name = this.qname();
    }
    if (wrapped) {
      this.expect(')');
    }
    const snapshot = range ? undefined : this.#snapshot();
    const alias = this.alias()?.name;
    const columnNames = alias === undefined ? undefined : this.columnNames();
    return {
      type: 'table',
      name: { ...name, alias, columnNames },
      snapshot,
      range,
    };
  }

  #derivedSource(statement: SelectStatement, width?: number): From {
    const alias = this.alias()?.name;
    if (alias === undefined && statement.type !== 'values') {
      this.error('Expected an alias for the derived table');
    }
    const columnNames = alias === undefined ? undefined : this.columnNames();
    if (width !== undefined && columnNames && columnNames.length !== width) {
      this.error(`VALUES column aliases must match the row width of ${width}`);
    }
    return { type: 'statement', statement, alias, columnNames };
  }

  #snapshot(): SnapshotClause | undefined {
    let kind: SnapshotClause['kind'];
    if (
      this.has('as', 1) &&
      this.has('of', 2) &&
      (this.has('version') || this.has('timestamp'))
    ) {
      kind = this.has('version') ? 'version' : 'timestamp';
      this.position++;
    } else if (this.take('for')) {
      if (this.take('system_version') || this.take('version')) {
        kind = 'version';
      } else if (this.take('system_time') || this.take('timestamp')) {
        kind = 'timestamp';
      } else {
        return this.error('Expected SYSTEM_VERSION or SYSTEM_TIME');
      }
    } else {
      return;
    }
    this.expect('as');
    this.expect('of');
    return { kind, value: this.expression() };
  }

  #joinType(): JoinType | undefined {
    if (this.take('join')) {
      return 'INNER JOIN';
    }
    const types: readonly (readonly [string, JoinType])[] = [
      ['inner', 'INNER JOIN'],
      ['cross', 'CROSS JOIN'],
      ['left', 'LEFT JOIN'],
      ['right', 'RIGHT JOIN'],
      ['full', 'FULL JOIN'],
    ];
    for (const [first, type] of types) {
      if (!this.take(first)) {
        continue;
      }
      if (first === 'left' || first === 'right' || first === 'full') {
        this.take('outer');
      }
      this.expect('join');
      return type;
    }
  }
}
