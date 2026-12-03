import type {
  CreateNamespaceStatement, CreateTableStatement, CreateViewStatement, Expr,
  InsertStatement, Name, QName, ShowStatement, Statement, AliasedTable,
  AlterTableStatement, Assignment, CallStatement, MergeAction,
  MutationStatement,
} from './ast.ts';
import { StatementCreateParser } from './statement-create-parser.ts';
import { qualified } from './token-parser.ts';
import { writeTarget } from './statement-write-target.ts';
import { maximumSigned32 } from '../values/constants.ts';

export class StatementParser extends StatementCreateParser {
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
      } else if (this.take('constraint')) {
        action = {
          type: 'add-constraint',
          constraint: this.constraintDefinition(),
        };
      } else {
        this.expect('partition');
        this.expect('field');
        action = { type: 'add-partition', field: this.#partition() };
      }
    } else if (this.take('alter')) {
      this.expect('column');
      const column = this.name().name;
      if (this.take('set')) {
        if (this.take('not')) {
          this.expect('null');
          action = { type: 'set-column-nullability', column, required: true };
        } else if (this.take('data')) {
          this.expect('type');
          action = {
            type: 'update-column-type', column, dataType: this.type(),
          };
        } else {
          this.expect('default');
          action = {
            type: 'update-column-default',
            column,
            value: this.expression(),
          };
        }
      } else if (this.take('type')) {
        action = { type: 'update-column-type', column, dataType: this.type() };
      } else {
        this.expect('drop');
        if (this.take('not')) {
          this.expect('null');
          action = {
            type: 'set-column-nullability', column, required: false,
          };
        } else {
          this.expect('default');
          action = { type: 'update-column-default', column, value: null };
        }
      }
    } else if (this.take('rename')) {
      this.expect('column');
      const column = this.name().name;
      this.expect('to');
      action = { type: 'rename-column', column, name: this.name().name };
    } else if (this.take('set')) {
      if (this.take('identifier')) {
        this.expect('fields');
        action = {
          type: 'set-identifier-fields',
          columns: this.list(() => this.name().name),
        };
      } else {
        this.expect('tblproperties');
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
        const properties = Object.fromEntries(entries);
        action = { type: 'set-properties', properties };
      }
    } else if (this.take('drop')) {
      if (this.take('column')) {
        action = { type: 'drop-column', column: this.name().name };
      } else if (this.take('constraint')) {
        action = { type: 'drop-constraint', name: this.name().name };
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
    } else if (this.take('validate')) {
      this.expect('constraint');
      action = { type: 'validate-constraint', name: this.name().name };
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

  #create():
    | CreateTableStatement
    | CreateViewStatement
    | CreateNamespaceStatement {
    const orReplace = this.take('or');
    if (orReplace) {
      this.expect('replace');
    }
    if (this.take('view')) {
      return this.createViewStatement(orReplace);
    }
    if (
      this.take('namespace') ||
      this.take('schema') ||
      this.take('database')
    ) {
      if (orReplace) {
        this.error('CREATE OR REPLACE only supports TABLE');
      }
      const ifNotExists = this.ifNotExists();
      return { type: 'create-namespace', ifNotExists, target: this.qname() };
    }
    this.expect('table');
    const ifNotExists = this.ifNotExists();
    if (orReplace && ifNotExists) {
      this.error('CREATE OR REPLACE cannot use IF NOT EXISTS');
    }
    const target = this.qname();
    let columns: CreateTableStatement['columns'] = [];
    let constraints: CreateTableStatement['constraints'] = [];
    if (this.take('(')) {
      type TableElement =
        | {
            type: 'constraint';
            value: NonNullable<CreateTableStatement['constraints']>[number];
          }
        | { type: 'column'; value: CreateTableStatement['columns'][number] };
      const readElement = (): TableElement => {
        if (this.take('constraint')) {
          return { type: 'constraint', value: this.constraintDefinition() };
        }
        return { type: 'column', value: this.columnDefinition() };
      };
      const elements = this.list(readElement);
      this.expect(')');
      columns = elements.flatMap((element) =>
        element.type === 'column' ? [element.value] : []
      );
      constraints = elements.flatMap((element) =>
        element.type === 'constraint' ? [element.value] : []
      );
    }
    if (this.take('using')) {
      this.expect('iceberg');
    }
    const statement: CreateTableStatement = {
      type: 'create-table',
      ifNotExists,
      ...(orReplace && { orReplace: true }),
      target,
      columns,
      ...(constraints.length && { constraints }),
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
        if (orReplace && !statement.source) {
          this.error('CREATE OR REPLACE TABLE requires AS SELECT');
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
    let required = false;
    let comment: string | undefined;
    let defaultExpression: Expr | undefined;
    for (;;) {
      if (this.take('not')) {
        this.expect('null');
        required = true;
      } else if (this.take('comment')) {
        comment = this.string();
      } else if (this.take('default')) {
        if (defaultExpression !== undefined) {
          this.error('A column can have only one DEFAULT expression');
        }
        defaultExpression = this.expression();
      } else {
        break;
      }
    }
    return {
      name,
      dataType,
      required,
      comment,
      ...(defaultExpression === undefined ? {} : { defaultExpression }),
    };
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
        argument > maximumSigned32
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
    const { target, branch } = writeTarget(this.qname());
    let columns = this.columnNames();
    let staticPartitions: { column: Name; value: Expr }[] | undefined;
    let partitionColumns: Name[] | undefined;
    if (overwrite) {
      if (this.take('partition')) {
        this.expect('(');
        staticPartitions = [];
        partitionColumns = this.list(() => {
          const column = this.name();
          if (this.take('=')) {
            staticPartitions?.push({ column, value: this.expression() });
          }
          return column;
        });
        this.expect(')');
        if (!columns) {
          columns = this.columnNames();
        }
      } else {
        this.expect('partitions');
      }
    }
    return {
      type: 'insert',
      target,
      ...(branch !== undefined && { branch }),
      columns,
      source: this.query(),
      overwrite,
      ...(staticPartitions?.length ? { staticPartitions } : {}),
      ...(partitionColumns && { partitionColumns }),
    };
  }

  #target(): AliasedTable {
    const { target: table, branch } = writeTarget(this.qname());
    const alias =
      this.take('as') || (!this.has('set') && this.canName())
        ? this.name().name
        : undefined;
    return { ...table, ...(branch !== undefined && { branch }), alias };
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
      type: 'delete', target,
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
