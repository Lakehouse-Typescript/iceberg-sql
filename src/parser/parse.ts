import type {
  CreateNamespaceStatement,
  CreateTableStatement,
  Expr,
  InsertStatement,
  QName,
  ShowStatement,
  Statement,
  AliasedTable,
  AlterTableStatement,
  Assignment,
  CallStatement,
  MergeAction,
  MutationStatement,
} from './ast.ts';
import { QueryParser } from './query-parser.ts';
import { qualified } from './token-parser.ts';
import { SqlLimitError } from '../runtime/limits.ts';
import type { SqlLimits } from '../runtime/limits.ts';

class Parser extends QueryParser {
  parse(): Statement {
    this.skipSemicolons();
    let statement: Statement;
    if (this.take('create')) {
      statement = this.#create();
    } else if (this.take('alter')) {
      statement = this.#alter();
    } else if (this.take('call')) {
      statement = this.#procedure();
    } else if (this.take('explain')) {
      this.expect('analyze');
      statement = { type: 'explain-analyze', query: this.query() };
    } else if (this.take('show')) {
      statement = this.#show();
    } else if (this.take('insert')) {
      statement = this.#insert();
    } else if (this.take('delete')) {
      statement = this.#delete();
    } else if (this.take('update')) {
      statement = this.#update();
    } else if (this.take('merge')) {
      statement = this.#merge();
    } else {
      statement = this.query();
    }
    this.skipSemicolons();
    if (this.peek().kind !== 'end') {
      this.error('Expected the end of the SQL statement');
    }
    return statement;
  }

  tableIdentifier(): QName {
    const name = this.qname();
    if (this.peek().kind !== 'end') {
      this.error('Expected the end of the table identifier');
    }
    return name;
  }

  #alter(): AlterTableStatement {
    this.expect('table');
    const target = this.qname();
    let action: AlterTableStatement['action'];
    if (this.take('add')) {
      if (this.take('column')) {
        action = { type: 'add-column', column: this.columnDefinition() };
      } else {
        this.expect('partition');
        this.expect('field');
        action = { type: 'add-partition', field: this.#partition() };
      }
    } else if (this.take('rename')) {
      this.expect('column');
      const column = this.name().name;
      this.expect('to');
      action = { type: 'rename-column', column, name: this.name().name };
    } else if (this.take('set')) {
      this.expect('identifier');
      this.expect('fields');
      action = {
        type: 'set-identifier-fields',
        columns: this.list(() => this.name().name),
      };
    } else if (this.take('drop')) {
      if (this.take('column')) {
        action = { type: 'drop-column', column: this.name().name };
      } else {
        this.expect('partition');
        this.expect('field');
        action = { type: 'drop-partition', name: this.name().name };
      }
    } else if (this.take('replace')) {
      this.expect('partition');
      this.expect('field');
      const name = this.name().name;
      this.expect('with');
      action = { type: 'replace-partition', name, field: this.#partition() };
    } else {
      this.expect('create');
      const branch = this.take('branch');
      if (!branch && !this.take('tag')) {
        this.error('Expected BRANCH or TAG');
      }
      const referenceKind = branch ? 'branch' : 'tag';
      const ifNotExists = this.ifNotExists();
      const name = this.name().name;
      let version: Expr | undefined;
      if (this.take('as')) {
        this.expect('of');
        this.expect('version');
        version = this.expression();
      }
      action = {
        type: 'create-ref', ref: referenceKind, name, ifNotExists, version,
      };
    }
    return { type: 'alter-table', target, action };
  }

  #procedure(): CallStatement {
    const procedure = this.qname();
    this.expect('(');
    const args = this.has(')')
      ? []
      : this.list(() => {
          const named = this.has('=>', 1);
          const name = named ? this.name().name : undefined;
          if (named) {
            this.expect('=>');
          }
          return { name, value: this.expression() };
        });
    this.expect(')');
    return { type: 'call-statement', procedure, args };
  }

  #show(): ShowStatement {
    let objects: ShowStatement['objects'];
    if (this.take('tables')) {
      objects = 'tables';
    } else if (
      this.take('namespaces') ||
      this.take('schemas') ||
      this.take('databases')
    ) {
      objects = 'namespaces';
    } else {
      return this.error('Expected TABLES or NAMESPACES');
    }
    const namespace =
      this.take('in') || this.take('from') ? this.qname() : undefined;
    return { type: 'show', objects, namespace };
  }

  #create(): CreateTableStatement | CreateNamespaceStatement {
    if (
      this.take('namespace') ||
      this.take('schema') ||
      this.take('database')
    ) {
      const ifNotExists = this.ifNotExists();
      return { type: 'create-namespace', ifNotExists, target: this.qname() };
    }
    this.expect('table');
    const ifNotExists = this.ifNotExists();
    const target = this.qname();
    let columns: CreateTableStatement['columns'] = [];
    if (this.take('(')) {
      columns = this.list(() => this.columnDefinition());
      this.expect(')');
    }
    if (this.take('using')) {
      this.expect('iceberg');
    }
    const statement: CreateTableStatement = {
      type: 'create-table',
      ifNotExists,
      target,
      columns,
    };
    for (;;) {
      if (!statement.partitions && this.take('partitioned')) {
        this.expect('by');
        this.expect('(');
        statement.partitions = this.list(() => this.#partition());
        this.expect(')');
      } else if (statement.location === undefined && this.take('location')) {
        statement.location = this.string();
      } else if (!statement.properties && this.take('tblproperties')) {
        this.expect('(');
        const entries = this.list<[string, string]>(() => {
          const key = this.string();
          this.expect('=');
          return [key, this.string()];
        });
        this.expect(')');
        if (new Set(entries.map(([key]) => key)).size !== entries.length) {
          this.error('Duplicate table property');
        }
        statement.properties = Object.fromEntries(entries);
      } else {
        if (this.take('as')) {
          statement.source = this.query();
        } else if (!columns.length) {
          this.error('Expected a column definition or AS SELECT');
        }
        return statement;
      }
    }
  }

  protected columnDefinition(
    struct = false,
  ): CreateTableStatement['columns'][number] {
    const { name } = this.name();
    if (struct) {
      this.expect(':');
    }
    const dataType = this.type();
    const required = this.take('not');
    if (required) {
      this.expect('null');
    }
    const comment = this.take('comment') ? this.string() : undefined;
    return { name, dataType, required, comment };
  }

  #partition(): NonNullable<CreateTableStatement['partitions']>[number] {
    const { name } = this.name();
    if (!this.take('(')) {
      return {
        transform: 'identity',
        source: name,
        name: this.take('as') ? this.name().name : undefined,
      };
    }
    let argument: number | undefined;
    if (name === 'bucket' || name === 'truncate') {
      const token = this.peek();
      if (token.kind !== 'number' || !/^\d+$/.test(token.text)) {
        this.error('Expected a positive partition transform width');
      }
      argument = Number(token.text);
      if (
        !Number.isSafeInteger(argument) ||
        argument < 1 ||
        argument > 2147483647
      ) {
        this.error('Invalid partition transform width');
      }
      this.position++;
      this.expect(',');
    }
    const source = this.name().name;
    this.expect(')');
    return {
      transform: name,
      source,
      argument,
      name: this.take('as') ? this.name().name : undefined,
    };
  }

  #insert(): InsertStatement {
    const overwrite = this.take('overwrite') ? 'partitions' : undefined;
    if (overwrite) {
      this.take('table');
    } else {
      this.expect('into');
    }
    const target = this.qname();
    const columns = this.columnNames();
    if (overwrite) {
      this.expect('partitions');
    }
    return {
      type: 'insert',
      target,
      columns,
      source: this.query(),
      overwrite,
    };
  }

  #target(): AliasedTable {
    const table = this.qname();
    const alias =
      this.take('as') || (!this.has('set') && this.canName())
        ? this.name().name
        : undefined;
    return { ...table, alias };
  }

  #assignments(): Assignment[] {
    return this.list(() => {
      const name = this.qname();
      let table: QName | undefined;
      if (name.schema !== undefined) {
        table = qualified([...(name.path ?? [name.schema])]);
      }
      this.expect('=');
      return {
        column: { type: 'ref', name: name.name, table },
        value: this.expression(),
      };
    });
  }

  #delete(): MutationStatement {
    this.expect('from');
    const target = this.#target();
    return {
      type: 'delete',
      target,
      where: this.take('where') ? this.expression() : undefined,
    };
  }

  #update(): MutationStatement {
    const target = this.#target();
    this.expect('set');
    const assignments = this.#assignments();
    return {
      type: 'update',
      target,
      assignments,
      where: this.take('where') ? this.expression() : undefined,
    };
  }

  #merge(): MutationStatement {
    this.expect('into');
    const target = this.#target();
    this.expect('using');
    const source = this.source();
    this.expect('on');
    const on = this.expression();
    const actions: Extract<MutationStatement, { type: 'merge' }>['actions'] =
      [];
    do {
      this.expect('when');
      const absent = this.take('not');
      this.expect('matched');
      let match: (typeof actions)[number]['match'] = absent
        ? 'by-target'
        : 'matched';
      if (absent && this.take('by')) {
        if (this.take('source')) {
          match = 'by-source';
        } else {
          this.expect('target');
        }
      }
      const when = this.take('and') ? this.expression() : undefined;
      this.expect('then');
      let action: MergeAction;
      if (match === 'by-target') {
        this.expect('insert');
        if (this.take('*')) {
          action = { type: 'insert', values: '*' };
        } else {
          const columns = this.columnNames();
          this.expect('values');
          this.expect('(');
          const values = this.list(() => this.expression());
          this.expect(')');
          action = { type: 'insert', columns, values };
        }
      } else if (this.take('delete')) {
        action = { type: 'delete' };
      } else {
        this.expect('update');
        this.expect('set');
        action = {
          type: 'update',
          assignments: this.take('*') ? '*' : this.#assignments(),
        };
      }
      actions.push({ match, when, action });
    } while (this.has('when'));
    return { type: 'merge', target, source, on, actions };
  }
}

export function parseSql(
  sql: string,
  { maxSqlLength, maxSqlTokens }: Pick<
    SqlLimits, 'maxSqlLength' | 'maxSqlTokens'
  > = {},
): Statement {
  if (maxSqlLength !== undefined && sql.length > maxSqlLength) {
    throw new SqlLimitError(
      'maxSqlLength', maxSqlLength, sql.length,
      `SQL exceeded its length limit of ${maxSqlLength} UTF-16 code units`,
      'Parser',
    );
  }
  return new Parser(sql, maxSqlTokens).parse();
}

export function parseTableIdentifier(sql: string): QName {
  return new Parser(sql).tableIdentifier();
}
