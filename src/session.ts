import { parseSql } from './sql/parse.ts';
import type { From, QName, SelectFromStatement, SelectStatement } from './sql/ast.ts';
import { compileExpression } from './expression.ts';
import type { ScopeColumn } from './expression.ts';
import { conjunctions, impliedConjunctions, joinInnerInputs, joinRelations, localFilters, references } from './join.ts';
import { scanRelation, singleRow } from './plan.ts';
import type { PlanStep, Relation } from './plan.ts';
import { selectRelation } from './select.ts';
import type { AppendResult, Column, TableProvider } from './source.ts';
import { valueType } from './source.ts';
import { prepareSubqueries, referencedColumns } from './subquery.ts';
import type { SqlRow } from './values.ts';

export interface QueryOptions {
  readonly parameters?: SqlRow;
  readonly signal?: AbortSignal;
}

export interface QueryResult {
  readonly columns: readonly Column[];
  readonly rows: readonly SqlRow[];
}

type CommonTables = ReadonlyMap<string, Relation>;

function tableName(name: QName): string {
  return name.schema ? `${name.schema}.${name.name}` : name.name;
}

function projectedColumns(statement: SelectFromStatement, columns: readonly Column[], qualifier: string): Column[] {
  if (statement.columns?.some(({ expr }) => expr.type === 'ref' && expr.name === '*' &&
      (!expr.table || expr.table.name === qualifier))) return [...columns];
  const used = referencedColumns(statement);
  return columns.filter(({ name }) => used.some((ref) => ref.name === name && (!ref.table || ref.table.name === qualifier)));
}

function rename(relation: Relation, qualifier: string, names?: readonly { name: string }[] | null, namespace?: string): Relation {
  if (names && names.length > relation.columns.length) throw new Error(`Too many column aliases for ${qualifier}`);
  return {
    ...relation,
    columns: relation.columns.map((column, index) => ({
      ...column, qualifier, namespace, name: names?.[index]?.name ?? column.name,
    })),
  };
}

function reuse(relation: Relation): Relation {
  let cache: Promise<SqlRow[]> | undefined;
  return {
    ...relation,
    plan: { operator: 'CommonTable', inputs: [relation.plan] },
    async *rows(signal) {
      cache ??= (async () => {
        const result: SqlRow[] = [];
        for await (const row of relation.rows(signal)) result.push(row);
        return result;
      })();
      for (const row of await cache) {
        signal?.throwIfAborted();
        yield row;
      }
    },
  };
}

async function* abortableRows(source: AsyncIterable<SqlRow>, signal: AbortSignal): AsyncGenerator<SqlRow> {
  signal.throwIfAborted();
  for await (const row of source) {
    signal.throwIfAborted();
    yield row;
  }
}

export class SqlSession {
  readonly #tables = new Map<string, TableProvider>();

  register(name: string, table: TableProvider): this {
    if (!name || this.#tables.has(name)) throw new Error(`Table already registered or name is empty: ${name}`);
    if (new Set(table.columns.map(({ name }) => name)).size !== table.columns.length) {
      throw new Error(`Table ${name} contains duplicate column names`);
    }
    this.#tables.set(name, table);
    return this;
  }

  explain(sql: string, options: QueryOptions = {}): PlanStep {
    return this.#queryPlan(sql, options.parameters ?? []).plan;
  }

  stream(sql: string, options: QueryOptions = {}): { columns: readonly Column[]; rows: AsyncIterable<SqlRow> } {
    options.signal?.throwIfAborted();
    const relation = this.#queryPlan(sql, options.parameters ?? []);
    const rows = relation.rows(options.signal);
    return { columns: relation.columns, rows: options.signal ? abortableRows(rows, options.signal) : rows };
  }

  async query(sql: string, options: QueryOptions = {}): Promise<QueryResult> {
    const { columns, rows: stream } = this.stream(sql, options);
    const rows: SqlRow[] = [];
    for await (const row of stream) rows.push(row);
    return { columns, rows };
  }

  async execute(sql: string, options: QueryOptions = {}): Promise<AppendResult> {
    options.signal?.throwIfAborted();
    const statement = parseSql(sql);
    if (statement.type !== 'insert') throw new Error('Expected an INSERT statement');
    const name = tableName(statement.target);
    const target = this.#tables.get(name);
    if (!target?.append) {
      throw new Error(target ? 'Table is read-only: ' + name : 'Unknown table: ' + name);
    }
    const names = statement.columns?.map(({ name }) => name) ?? target.columns.map(({ name }) => name);
    if (new Set(names).size !== names.length) throw new Error('INSERT target columns must be unique');
    const columns = names.map((name) => {
      const column = target.columns.find((candidate) => candidate.name === name);
      if (!column) throw new Error('Unknown INSERT target column: ' + name);
      return column;
    });
    const missing = target.columns.find(({ name, nullable }) => nullable === false && !names.includes(name));
    if (missing) throw new Error('INSERT omits required column: ' + missing.name);
    const source = this.#plan(statement.source, options.parameters ?? [], new Map());
    if (source.columns.length !== columns.length) throw new Error('INSERT source and target have different column counts');
    return target.append({ columns, rows: source.rows(options.signal), signal: options.signal });
  }

  #queryPlan(sql: string, parameters: SqlRow): Relation {
    const statement = parseSql(sql);
    if (statement.type === 'insert') throw new Error('Expected one read-only SQL statement');
    return this.#plan(statement, parameters, new Map());
  }

  #plan(statement: SelectStatement, parameters: SqlRow, tables: CommonTables): Relation {
    switch (statement.type) {
      case 'select': {
        const input = this.#from(statement, parameters, tables);
        const { source, computed } = prepareSubqueries(
          statement, input, parameters,
          (query) => this.#sourceSchema(query, parameters, tables),
          (query) => this.#plan(query, parameters, tables),
        );
        return selectRelation(statement, source, parameters, computed);
      }
      case 'with': {
        const scoped = new Map(tables);
        const current = new Set<string>();
        for (const { alias, columns, statement: query } of statement.bind) {
          if (current.has(alias.name)) throw new Error('Duplicate CTE: ' + alias.name);
          current.add(alias.name);
          scoped.set(alias.name, reuse(rename(this.#plan(query, parameters, scoped), alias.name, columns)));
        }
        return this.#plan(statement.in, parameters, scoped);
      }
      case 'values': {
        const context = { columns: [], parameters };
        const rows = statement.values.map((row) => row.map((expression) => compileExpression(expression, context)([])));
        const width = rows[0]?.length ?? 0;
        if (rows.some((row) => row.length !== width)) throw new Error('VALUES rows must have equal width');
        return {
          columns: (rows[0] ?? []).map((value, i) => ({ name: `col${i + 1}`, type: valueType(value) })),
          estimatedRows: rows.length,
          plan: { operator: 'Values' },
          async *rows(signal) { for (const row of rows) { signal?.throwIfAborted(); yield row; } },
        };
      }
    }
  }

  #sourceSchema(statement: SelectFromStatement, parameters: SqlRow, tables: CommonTables): ScopeColumn[] {
    return (statement.from ?? []).flatMap((from) => {
      if (from.type === 'statement') {
        return [...rename(this.#plan(from.statement, parameters, tables), from.alias, from.columnNames).columns];
      }
      const name = tableName(from.name);
      const table = tables.get(name) ?? this.#tables.get(name);
      if (!table) throw new Error(`Unknown table: ${name}`);
      return table.columns.map((column, index) => ({
        ...column, qualifier: from.name.alias ?? from.name.name,
        namespace: from.name.alias === undefined ? from.name.schema : undefined,
        name: from.name.columnNames?.[index]?.name ?? column.name,
      }));
    });
  }

  #from(statement: SelectFromStatement, parameters: SqlRow, tables: CommonTables): Relation {
    const sources = statement.from ?? [];
    if (!sources.length) return singleRow();
    const bind = (from: From): Relation => {
      if (from.type === 'statement') return rename(this.#plan(from.statement, parameters, tables), from.alias, from.columnNames);
      const name = tableName(from.name);
      const qualifier = from.name.alias ?? from.name.name;
      const namespace = from.name.alias === undefined ? from.name.schema : undefined;
      const common = tables.get(name);
      if (common) return rename(common, qualifier, from.name.columnNames);
      const provider = this.#tables.get(name);
      if (!provider) throw new Error(`Unknown table: ${name}`);
      const columns = from.name.columnNames ? provider.columns : projectedColumns(statement, provider.columns, qualifier);
      return rename(scanRelation(provider, name, qualifier, columns), qualifier, from.name.columnNames, namespace);
    };
    const inputs = sources.map(bind);
    if (sources.some((from) => from.join?.using)) throw new Error('JOIN USING is not supported');
    if (sources.some((from) => from.join?.on && !Number.isFinite(references(from.join.on)))) {
      throw new Error('Subqueries in JOIN predicates are not supported');
    }
    if (sources.every((from) => !from.join || from.join.type === 'INNER JOIN' || from.join.type === 'CROSS JOIN')) {
      if (sources.some((from) => from.join?.on)) {
        // Keep ON conditions separate until the reordering rule can prove they were applied.
        return this.#joinInOrder(sources, inputs, parameters);
      }
      const conditions = impliedConjunctions(statement.where);
      const filtered = inputs.map((input) => localFilters(input, conditions, parameters));
      return filtered.length === 1 ? filtered[0] : joinInnerInputs(filtered, conditions, parameters);
    }
    return this.#joinInOrder(sources, inputs, parameters);
  }

  #joinInOrder(sources: readonly From[], inputs: readonly Relation[], parameters: SqlRow): Relation {
    let relation = inputs[0];
    for (let index = 1; index < inputs.length; index++) {
      const join = sources[index].join;
      relation = joinRelations(relation, inputs[index], join?.type ?? 'CROSS JOIN', conjunctions(join?.on), parameters);
    }
    return relation;
  }
}
