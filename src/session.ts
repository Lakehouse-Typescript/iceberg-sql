import { parse } from 'pgsql-ast-parser';
import type { From, QName, SelectFromStatement, SelectStatement, Statement } from 'pgsql-ast-parser';
import { compileExpression } from './expression.ts';
import type { ScopeColumn } from './expression.ts';
import { conjunctions, impliedConjunctions, joinInnerInputs, joinRelations, localFilters, references } from './join.ts';
import { scanRelation, singleRow } from './plan.ts';
import type { PlanStep, Relation } from './plan.ts';
import { selectRelation } from './select.ts';
import type { Column, TableProvider } from './source.ts';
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

function isSelect(statement: Statement): statement is SelectStatement {
  return statement.type === 'select' || statement.type === 'with' || statement.type === 'with recursive' ||
    statement.type === 'union' || statement.type === 'union all' || statement.type === 'values';
}

function tableName(name: QName): string {
  return name.schema ? `${name.schema}.${name.name}` : name.name;
}

function projectedColumns(statement: SelectFromStatement, columns: readonly Column[], qualifier: string): Column[] {
  if (statement.columns?.some(({ expr }) => expr.type === 'ref' && expr.name === '*' &&
      (!expr.table || expr.table.name === qualifier))) return [...columns];
  const used = referencedColumns(statement);
  return columns.filter(({ name }) => used.some((ref) => ref.name === name && (!ref.table || ref.table.name === qualifier)));
}

function rename(relation: Relation, qualifier: string, names?: readonly { name: string }[] | null): Relation {
  if (names && names.length > relation.columns.length) throw new Error(`Too many column aliases for ${qualifier}`);
  return {
    ...relation,
    columns: relation.columns.map((column, index) => ({
      ...column, qualifier, name: names?.[index]?.name ?? column.name,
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
    return { columns: relation.columns, rows: relation.rows(options.signal) };
  }

  async query(sql: string, options: QueryOptions = {}): Promise<QueryResult> {
    const { columns, rows: stream } = this.stream(sql, options);
    const rows: SqlRow[] = [];
    for await (const row of stream) rows.push(row);
    return { columns, rows };
  }

  #queryPlan(sql: string, parameters: SqlRow): Relation {
    const statements = parse(sql);
    if (statements.length !== 1 || !isSelect(statements[0])) throw new Error('Expected one read-only SQL statement');
    return this.#plan(statements[0], parameters, new Map());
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
        for (const { alias, statement: query } of statement.bind) {
          if (!isSelect(query)) throw new Error(`CTE ${alias.name} must be read-only`);
          scoped.set(alias.name, reuse(this.#plan(query, parameters, scoped)));
        }
        if (!isSelect(statement.in)) throw new Error('Expected a read-only CTE query');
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
      default: throw new Error(`Unsupported SELECT form: ${statement.type}`);
    }
  }

  #sourceSchema(statement: SelectFromStatement, parameters: SqlRow, tables: CommonTables): ScopeColumn[] {
    return (statement.from ?? []).flatMap((from) => {
      if (from.type === 'statement') {
        return [...rename(this.#plan(from.statement, parameters, tables), from.alias, from.columnNames).columns];
      }
      if (from.type !== 'table') throw new Error('Unsupported FROM source');
      const name = tableName(from.name);
      const table = tables.get(name) ?? this.#tables.get(name);
      if (!table) throw new Error(`Unknown table: ${name}`);
      return table.columns.map((column, index) => ({
        ...column, qualifier: from.name.alias ?? from.name.name,
        name: from.name.columnNames?.[index]?.name ?? column.name,
      }));
    });
  }

  #from(statement: SelectFromStatement, parameters: SqlRow, tables: CommonTables): Relation {
    const sources = statement.from ?? [];
    if (!sources.length) return singleRow();
    const bind = (from: From): Relation => {
      if (from.lateral) throw new Error('LATERAL sources are not supported');
      if (from.type === 'statement') return rename(this.#plan(from.statement, parameters, tables), from.alias, from.columnNames);
      if (from.type !== 'table') throw new Error('Unsupported FROM source');
      const name = tableName(from.name);
      const qualifier = from.name.alias ?? from.name.name;
      const common = tables.get(name);
      if (common) return rename(common, qualifier, from.name.columnNames);
      const provider = this.#tables.get(name);
      if (!provider) throw new Error(`Unknown table: ${name}`);
      const columns = from.name.columnNames ? provider.columns : projectedColumns(statement, provider.columns, qualifier);
      return rename(scanRelation(provider, name, qualifier, columns), qualifier, from.name.columnNames);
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
