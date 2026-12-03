import type {
  AlterTableStatement, CreateTableStatement, Expr, PartitionTransform,
} from './ast.ts';
import { StatementCreateParser } from './statement-create-parser.ts';
import { maximumSigned32 } from '../values/constants.ts';

export class StatementAlterParser extends StatementCreateParser {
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

  protected alterTable(): AlterTableStatement {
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
        action = { type: 'add-partition', field: this.partition() };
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
      action = this.dropAction();
    } else if (this.take('replace')) {
      this.expect('partition');
      this.expect('field');
      const name = this.partitionSelection();
      this.expect('with');
      action = { type: 'replace-partition', name, field: this.partition() };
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

  private dropAction(): AlterTableStatement['action'] {
    const branch = this.take('branch');
    if (branch || this.take('tag')) {
      const ifExists = this.ifExists();
      return {
        type: 'drop-ref', ref: branch ? 'branch' : 'tag',
        name: this.name().name, ifExists,
      };
    }
    if (this.take('column')) {
      return { type: 'drop-column', column: this.name().name };
    }
    if (this.take('constraint')) {
      return { type: 'drop-constraint', name: this.name().name };
    }
    this.expect('partition');
    this.expect('field');
    return { type: 'drop-partition', name: this.partitionSelection() };
  }

  private ifExists(): boolean {
    if (!this.take('if')) {
      return false;
    }
    this.expect('exists');
    return true;
  }

  private partitionSelection(): string | PartitionTransform {
    if (this.has('(', 1)) {
      return this.partition();
    }
    return this.name().name;
  }

  protected partition():
    NonNullable<CreateTableStatement['partitions']>[number] {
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
}
