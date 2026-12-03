import type {
  CreateTableStatement,
  CreateViewStatement,
} from './ast.ts';
import { QueryParser } from './query-parser.ts';

export abstract class StatementCreateParser extends QueryParser {
  protected createViewStatement(orReplace: boolean): CreateViewStatement {
    if (orReplace) {
      this.error('CREATE OR REPLACE VIEW is not supported');
    }
    const ifNotExists = this.ifNotExists();
    const target = this.qname();
    this.expect('as');
    const queryStart = this.peek().offset;
    const query = this.query();
    const queryEnd = this.peek().offset;
    return {
      type: 'create-view',
      target,
      ifNotExists,
      query,
      querySql: this.sql.slice(queryStart, queryEnd).trim(),
    };
  }

  protected constraintDefinition(): NonNullable<
    CreateTableStatement['constraints']
  >[number] {
    const name = this.name().name;
    let constraint: NonNullable<CreateTableStatement['constraints']>[number];
    if (this.take('check')) {
      this.expect('(');
      const expression = this.expression();
      this.expect(')');
      constraint = { name, type: 'check', expression, enforced: true };
    } else if (this.take('unique')) {
      this.expect('(');
      const columns = this.list(() => this.name().name);
      this.expect(')');
      constraint = { name, type: 'unique', columns, enforced: true };
    } else {
      this.expect('primary');
      this.expect('key');
      this.expect('(');
      const columns = this.list(() => this.name().name);
      this.expect(')');
      constraint = { name, type: 'primary-key', columns, enforced: true };
    }
    if (this.take('not')) {
      this.expect('enforced');
      return { ...constraint, enforced: false };
    }
    this.take('enforced');
    return constraint;
  }
}
