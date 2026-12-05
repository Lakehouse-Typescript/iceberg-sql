import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  icebergDefaultValue,
  icebergTableConstraint,
} from '../../../src/iceberg/catalog/catalog-v4.ts';
import type {
  SqlConstraintEdit,
} from '../../../src/iceberg/catalog/catalog.ts';
import { parseSql } from '../../../src/parser/parse.ts';
import type {
  CallStatement,
  Expr,
  TableConstraintDefinition,
} from '../../../src/parser/ast.ts';
import type {
  IcebergSnapshotMetadata,
} from '../../../src/iceberg/table-metadata.ts';
import type {
  IcebergField,
  IcebergScanTable,
} from '../../../src/table-source/source.ts';
import type {
  IcebergTableAdmin,
  TableAction,
} from '../../../src/iceberg/write/table-command.ts';
import {
  resolveProcedure,
  runTableAction,
} from '../../../src/iceberg/write/table-command.ts';
import {
  runV4TableAction,
} from '../../../src/iceberg/write/table-command-v4.ts';

type AdminTestTable = IcebergTableAdmin<string> &
  Pick<IcebergScanTable, 'metadata' | 'schema' | 'scanColumns'>;

const emptyScan: Pick<IcebergScanTable, 'scanColumns'> = {
  async *scanColumns() {},
};

function requireActionResult(
  result: Promise<unknown> | undefined,
): Promise<unknown> {
  assert(result);
  return result;
}

function expression(sql: string): Expr {
  const statement = parseSql(`SELECT ${sql}`);
  assert.equal(statement.type, 'select');
  const selected = statement.columns[0]?.expr;
  assert(selected);
  return selected;
}

function stringifyBigints(value: unknown): string {
  return JSON.stringify(
    value,
    (_key: string, item: unknown) =>
      typeof item === 'bigint' ? String(item) : item,
  ) ?? '';
}

function alterAction(sql: string): TableAction {
  const statement = parseSql(`ALTER TABLE items ${sql}`);
  assert.equal(statement.type, 'alter-table');
  return statement.action;
}

test('retries frozen v4 constraint metadata with mutable edit copies', async () => {
  const attempts: (readonly SqlConstraintEdit[])[] = [];
  const table: AdminTestTable = {
    ...emptyScan,
      schema: {
        fields: [{ id: 1, name: 'id', type: 'long', required: true }],
      },
      metadata: {
        'format-version': 4,
        constraints: [{
          'constraint-id': 1,
          name: 'existing_key',
          type: 'unique',
          'field-ids': [1],
          enforced: true,
          'timestamp-ms': 1,
        }],
      } satisfies IcebergSnapshotMetadata,
      async updateConstraints(edits) {
        attempts.push(structuredClone(edits));
        if (attempts.length === 1) {
          throw new TypeError(
            "Cannot assign to read only property 'timestamp-ms'",
          );
        }
        return 'updated';
      },
    };
  const action: Extract<TableAction, { type: 'add-constraint' }> = {
    type: 'add-constraint',
    constraint: {
      type: 'unique',
      name: 'new_key',
      columns: ['id'],
      enforced: true,
    },
  };

  const result = runV4TableAction(table, action);
  assert.equal(result.handled, true);
  assert.equal(await result.result, 'updated');
  assert.deepEqual(attempts, [
    [{
      action: 'add',
      constraint: {
        name: 'new_key',
        type: 'unique',
        'field-ids': [1],
        enforced: true,
      },
    }],
    [
      {
        action: 'update',
        name: 'existing_key',
        constraint: {
          name: 'existing_key',
          type: 'unique',
          'field-ids': [1],
          enforced: false,
        },
      },
      {
        action: 'update',
        name: 'existing_key',
        constraint: {
          name: 'existing_key',
          type: 'unique',
          'field-ids': [1],
          enforced: true,
        },
      },
      {
        action: 'add',
        constraint: {
          name: 'new_key',
          type: 'unique',
          'field-ids': [1],
          enforced: true,
        },
      },
    ],
  ]);
});

test('copies existing CHECK constraints when retrying a constraint write', async () => {
  const attempts: (readonly SqlConstraintEdit[])[] = [];
  const expression = { type: 'literal', value: true };
  const table: AdminTestTable = {
    ...emptyScan,
      metadata: {
        'format-version': 4,
        constraints: [{
          'constraint-id': 1,
          name: 'existing_check',
          type: 'check',
          expression,
          enforced: true,
          'timestamp-ms': 1,
        }],
      } satisfies IcebergSnapshotMetadata,
      async updateConstraints(edits) {
        attempts.push(structuredClone(edits));
        if (attempts.length === 1) {
          throw new TypeError(
            "Cannot assign to read only property 'timestamp-ms'",
          );
        }
        return 'updated';
      },
    };

  const result = runV4TableAction(table, {
    type: 'drop-constraint', name: 'other_check',
  });
  assert.equal(await result.result, 'updated');
  assert.deepEqual(attempts[1], [
    {
      action: 'update',
      name: 'existing_check',
      constraint: {
        name: 'existing_check',
        enforced: false,
        type: 'check',
        expression,
      },
    },
    {
      action: 'update',
      name: 'existing_check',
      constraint: {
        name: 'existing_check',
        enforced: true,
        type: 'check',
        expression,
      },
    },
    { action: 'remove', name: 'other_check' },
  ]);
});

test('does not retry constraint writes for unrelated failures', async () => {
  for (const error of [
    new Error('permission denied'),
    new TypeError('unrelated metadata error'),
  ]) {
    let attempts = 0;
    const table: AdminTestTable = {
      ...emptyScan,
        metadata: {
          'format-version': 4,
          constraints: [{
            'constraint-id': 1,
            name: 'existing_key',
            type: 'unique',
            'field-ids': [1],
            enforced: true,
            'timestamp-ms': 1,
          }],
        } satisfies IcebergSnapshotMetadata,
        async updateConstraints() {
          attempts++;
          throw error;
        },
      };
    const result = runV4TableAction(table, {
      type: 'drop-constraint', name: 'other_key',
    });
    assert(result.result);
    await assert.rejects(result.result, (actual) => actual === error);
    assert.equal(attempts, 1);
  }
});

test('binds CHECK, UNIQUE, and PRIMARY KEY constraints to Iceberg field IDs', () => {
  const fields: IcebergField[] = [
    { id: 1, name: 'id', type: 'long', required: true },
    { id: 2, name: 'label', type: 'string' },
    {
      id: 3,
      name: 'details',
      type: {
        type: 'struct',
        fields: [{ id: 4, name: 'region', type: 'string', required: true }],
      },
    },
  ];
  const check: TableConstraintDefinition = {
    type: 'check',
    name: 'valid_id',
    enforced: false,
    expression: expression('id > 0 AND label IS NOT NULL'),
  };
  assert.deepEqual(icebergTableConstraint(check, fields), {
    name: 'valid_id',
    enforced: false,
    type: 'check',
    expression: {
      type: 'and',
      left: {
        type: 'or',
        left: {
          type: 'gt',
          left: { type: 'reference', id: 1 },
          right: { type: 'literal', 'data-type': 'long', value: 0n },
        },
        right: { type: 'is-null', child: { type: 'reference', id: 1 } },
      },
      right: {
        type: 'not-null',
        child: { type: 'reference', id: 2 },
      },
    },
  });
  assert.deepEqual(icebergTableConstraint({
    type: 'check',
    name: 'known_ids',
    enforced: true,
    expression: expression('id IN (1, 2)'),
  }, fields), {
    name: 'known_ids',
    enforced: true,
    type: 'check',
    expression: {
      type: 'or',
      left: {
        type: 'in',
        child: { type: 'reference', id: 1 },
        values: [1n, 2n].map((value) => ({
          type: 'literal', 'data-type': 'long', value,
        })),
      },
      right: { type: 'is-null', child: { type: 'reference', id: 1 } },
    },
  });
  assert.deepEqual(icebergTableConstraint({
    type: 'unique',
    name: 'unique_label',
    columns: ['LABEL'],
    enforced: true,
  }, fields), {
    name: 'unique_label',
    enforced: true,
    type: 'unique',
    'field-ids': [2],
  });
  assert.deepEqual(icebergTableConstraint({
    type: 'primary-key',
    name: 'primary_id',
    columns: ['ID'],
    enforced: true,
  }, fields), {
    name: 'primary_id',
    enforced: true,
    type: 'primary-key',
    'field-ids': [1],
  });

  const comparisons: readonly (readonly [string, string])[] = [
    ['id = 1', 'eq'],
    ['id != 1', 'not-eq'],
    ['id < 1', 'lt'],
    ['id <= 1', 'lt-eq'],
    ['id >= 1', 'gt-eq'],
  ];
  for (const [sql, operation] of comparisons) {
    const result = icebergTableConstraint({
      type: 'check',
      name: 'comparison',
      enforced: true,
      expression: expression(sql),
    }, fields);
    assert(result.type === 'check');
    const encoded = stringifyBigints(result.expression);
    assert(encoded.includes(`"type":"${operation}"`));
  }
  const nullCheck = icebergTableConstraint({
    type: 'check',
    name: 'missing_id',
    enforced: true,
    expression: expression('id IS NULL'),
  }, fields);
  assert(nullCheck.type === 'check');
  assert.match(stringifyBigints(nullCheck.expression), /"type":"is-null"/);
});

test('rejects CHECK and key constraints Iceberg cannot store exactly', () => {
  const fields: IcebergField[] = [
    { id: 1, name: 'id', type: 'long', required: false },
    { name: 'no_id', type: 'string', required: true },
  ];
  const check = (sql: string): TableConstraintDefinition => ({
    type: 'check',
    name: 'invalid_check',
    enforced: true,
    expression: expression(sql),
  });
  assert.throws(
    () => icebergTableConstraint(check('id + 1 > 0'), fields),
    { sqlCode: 'UNSUPPORTED_FEATURE' },
  );
  assert.throws(
    () => icebergTableConstraint({
      type: 'primary-key',
      name: 'nullable_key',
      columns: ['id'],
      enforced: true,
    }, fields),
    /must be NOT NULL/,
  );
  assert.throws(
    () => icebergTableConstraint({
      type: 'unique', name: 'missing', columns: ['absent'], enforced: true,
    }, fields),
    { sqlCode: 'COLUMN_NOT_FOUND' },
  );
  assert.throws(
    () => icebergTableConstraint({
      type: 'unique', name: 'no_id', columns: ['no_id'], enforced: true,
    }, fields),
    /no Iceberg field ID/,
  );
  assert.throws(
    () => icebergTableConstraint(check("no_id > 'a'"), fields),
    /no Iceberg field ID/,
  );
  assert.throws(
    () => icebergTableConstraint({
      type: 'unique', name: 'ambiguous', columns: ['ID'], enforced: true,
    }, [
      ...fields,
      { id: 3, name: 'ID', type: 'long', required: true },
    ]),
    { sqlCode: 'AMBIGUOUS_COLUMN' },
  );
});

test('stores literal and current-timestamp Iceberg defaults by format version', () => {
  assert.deepEqual(icebergDefaultValue(
    'int', expression('42'), true, 3,
  ), { initial: 42, write: 42 });
  assert.deepEqual(icebergDefaultValue(
    'long', expression('CURRENT_TIMESTAMP'), false, 4,
  ), {
    write: {
      type: 'apply',
      function: {
        catalog: 'sql_functions',
        identifier: ['current_timestamp'],
      },
      arguments: [],
    },
  });
  assert.deepEqual(icebergDefaultValue(
    'long', expression('CURRENT_TIMESTAMP()'), false, 4,
  ), icebergDefaultValue('long', expression('CURRENT_TIMESTAMP'), false, 4));
  assert.deepEqual(icebergDefaultValue(
    'long', expression('-42'), false, 3,
  ), { initial: -42n, write: -42n });
  assert.deepEqual(icebergDefaultValue(
    'long', expression('+42'), false, 3,
  ), { initial: 42n, write: 42n });
  assert.deepEqual(icebergDefaultValue(
    'long', expression('CAST(42 AS BIGINT)'), false, 3,
  ), { initial: 42n, write: 42n });
  assert.deepEqual(icebergDefaultValue(
    'int', expression('1 + 2'), false, 3,
  ), { initial: 3, write: 3 });
  assert.throws(
    () => icebergDefaultValue('int', expression('1'), false, 2),
    { sqlCode: 'UNSUPPORTED_FEATURE' },
  );
  assert.throws(
    () => icebergDefaultValue(
      'long', expression('CURRENT_TIMESTAMP'), false, 3,
    ),
    { sqlCode: 'UNSUPPORTED_FEATURE' },
  );
  assert.throws(
    () => icebergDefaultValue(
      'long', expression('CURRENT_TIMESTAMP(1)'), false, 4,
    ),
    { sqlCode: 'UNSUPPORTED_FEATURE' },
  );
  assert.throws(
    () => icebergDefaultValue('int', expression('id'), false, 4),
    { sqlCode: 'UNSUPPORTED_FEATURE' },
  );
  assert.throws(
    () => icebergDefaultValue('int', expression('1 = 1'), false, 4),
    { sqlCode: 'UNSUPPORTED_FEATURE' },
  );
  assert.throws(
    () => icebergDefaultValue('boolean', expression('NOT TRUE'), false, 4),
    { sqlCode: 'UNSUPPORTED_FEATURE' },
  );
  assert.throws(
    () => icebergDefaultValue(
      'long', expression('t.current_timestamp'), false, 4,
    ),
    { sqlCode: 'UNSUPPORTED_FEATURE' },
  );
});

test('normalizes v4 schema edits and applies column defaults', async () => {
  const edits: unknown[] = [];
  const table: AdminTestTable = {
    ...emptyScan,
      schema: {
        fields: [
          { id: 1, name: 'ID', type: 'long', required: true },
          { id: 2, name: 'name', type: 'string' },
        ],
      },
      metadata: { 'format-version': 4 },
      async updateSchema(edit) {
        edit({
          addColumn(name, type, options) {
            edits.push(['add', name, type, options]);
          },
          renameColumn(name, next) {
            edits.push(['rename', name, next]);
          },
          deleteColumn(name) {
            edits.push(['drop', name]);
          },
          setIdentifierFields(names) {
            edits.push(['identifiers', names]);
          },
          updateColumnDefault(name: string, value: unknown) {
            edits.push(['default', name, value]);
          },
        });
        return 'updated';
      },
    };
  for (const sql of [
    'ADD COLUMN count INT',
    "ADD COLUMN source STRING NOT NULL DEFAULT 'batch'",
    'RENAME COLUMN id TO identifier',
    'DROP COLUMN NAME',
    'SET IDENTIFIER FIELDS id',
    'ADD COLUMN created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP',
  ]) {
    const result = runV4TableAction(table, alterAction(sql));
    assert.equal(result.handled, true);
    assert.equal(await result.result, 'updated');
  }
  const defaultAction = runV4TableAction(table, {
    type: 'update-column-default',
    column: 'NAME',
    value: expression("'next'"),
  });
  assert.equal(await defaultAction.result, 'updated');
  const unresolvedIdentifier = runV4TableAction(
    table,
    alterAction('SET IDENTIFIER FIELDS missing'),
  );
  assert.equal(await unresolvedIdentifier.result, 'updated');
  assert.deepEqual(edits, [
    ['add', 'count', 'int', { required: false, doc: undefined }],
    [
      'add', 'source', 'string',
      { required: true, doc: undefined, defaultValue: 'batch' },
    ],
    ['rename', 'ID', 'identifier'],
    ['drop', 'name'],
    ['identifiers', ['ID']],
    ['add', 'created_at', 'timestamptz', { required: false, doc: undefined }],
    ['default', 'created_at', {
      type: 'apply',
      function: {
        catalog: 'sql_functions',
        identifier: ['current_timestamp'],
      },
      arguments: [],
    }],
    ['default', 'name', 'next'],
    ['identifiers', ['missing']],
  ]);
  assert.throws(() => runV4TableAction(table, alterAction('ADD COLUMN id INT')),
    /Duplicate ALTER TABLE column/);
  assert.throws(
    () => runV4TableAction(table, alterAction('RENAME COLUMN name TO ID')),
    /Duplicate ALTER TABLE column/);
  assert.throws(() => runV4TableAction(table, {
    type: 'update-column-default', column: 'missing', value: expression('1'),
  }), { sqlCode: 'COLUMN_NOT_FOUND' });
});

test('covers schema metadata fallbacks and optional v4 edit methods', async () => {
  const edits: unknown[] = [];
  const schemaLess: AdminTestTable = {
    ...emptyScan,
      metadata: { 'format-version': 4 },
      async updateSchema(edit) {
        edit({
          addColumn() {},
          renameColumn(name, next) {
            edits.push(['rename', name, next]);
          },
          deleteColumn(name) {
            edits.push(['drop', name]);
          },
        });
        return 'updated';
      },
    };
  const unchanged = runV4TableAction(
    schemaLess,
    alterAction('RENAME COLUMN missing TO next'),
  );
  assert.equal(await unchanged.result, 'updated');
  const expectedEdits: unknown = [['rename', 'missing', 'next']];
  assert.deepEqual(edits, expectedEdits);

  const fromSchemas: AdminTestTable = {
    ...emptyScan,
      metadata: {
        'format-version': 4,
        'current-schema-id': 2,
        schemas: [
          {
            'schema-id': 1,
            fields: [{ id: 1, name: 'old', type: 'long' }],
          },
          {
            'schema-id': 2,
            fields: [{ id: 2, name: 'canonical', type: 'long' }],
          },
        ],
      } satisfies IcebergSnapshotMetadata,
      async updateSchema(edit) {
        edit({
          addColumn() {},
          renameColumn(name, next) {
            edits.push(['rename', name, next]);
          },
          deleteColumn(name) {
            edits.push(['drop', name]);
          },
          updateColumnDefault(name: string, value: unknown) {
            edits.push(['default', name, value]);
          },
        });
        return 'updated';
      },
    };
  const renamed = runV4TableAction(
    fromSchemas,
    alterAction('RENAME COLUMN CANONICAL TO next'),
  );
  assert.equal(await renamed.result, 'updated');
  const missingDrop = runV4TableAction(
    fromSchemas,
    alterAction('DROP COLUMN missing'),
  );
  assert.equal(await missingDrop.result, 'updated');
  const missingRename = runV4TableAction(
    fromSchemas,
    alterAction('RENAME COLUMN missing TO next'),
  );
  assert.equal(await missingRename.result, 'updated');
  const nullDefault = runV4TableAction(fromSchemas, {
    type: 'update-column-default', column: 'canonical', value: null,
  });
  assert.equal(await nullDefault.result, 'updated');
  assert.deepEqual(edits.slice(1), [
    ['rename', 'canonical', 'next'],
    ['drop', 'missing'],
    ['rename', 'missing', 'next'],
    ['default', 'canonical', null],
  ]);

  const ambiguous: AdminTestTable = {
    ...emptyScan,
      schema: {
        fields: [
          { id: 1, name: 'duplicate', type: 'long' },
          { id: 2, name: 'DUPLICATE', type: 'long' },
        ],
      },
      async updateSchema() {
        return 'updated';
      },
    };
  assert.throws(() => runV4TableAction(
    ambiguous,
    alterAction('DROP COLUMN duplicate'),
  ), { sqlCode: 'AMBIGUOUS_COLUMN' });
  assert.throws(() => runV4TableAction({
    ...emptyScan,
    schema: { fields: [{ id: 1, name: 'canonical', type: 'string' }] },
    metadata: { 'format-version': 2 },
  }, {
    type: 'update-column-default',
    column: 'canonical',
    value: expression("'x'"),
  }), { sqlCode: 'UNSUPPORTED_FEATURE' });

  const noDefaultEditor: AdminTestTable = {
    ...emptyScan,
      schema: {
        fields: [{ id: 1, name: 'canonical', type: 'string' }],
      },
      metadata: { 'format-version': 4 },
      async updateSchema(edit) {
        edit({ addColumn() {}, renameColumn() {}, deleteColumn() {} });
        return 'updated';
      },
    };
  const dynamicDefault = runV4TableAction(
    noDefaultEditor,
    alterAction(
      'ADD COLUMN created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP',
    ),
  );
  const dynamicDefaultResult = dynamicDefault.result;
  assert(dynamicDefaultResult);
  await assert.rejects(dynamicDefaultResult, {
    sqlCode: 'UNSUPPORTED_FEATURE',
  });
  const updatedDefault = runV4TableAction(noDefaultEditor, {
    type: 'update-column-default',
    column: 'canonical',
    value: expression("'next'"),
  });
  assert(updatedDefault.result);
  await assert.rejects(updatedDefault.result, {
    sqlCode: 'UNSUPPORTED_FEATURE',
  });
  assert.equal(runV4TableAction({ ...emptyScan }, {
    type: 'upgrade', formatVersion: 4,
  }).handled, true);
  assert.throws(() => runV4TableAction(schemaLess, {
    type: 'update-column-default', column: 'missing', value: null,
  }), { sqlCode: 'INVALID_OPERATION' });
  const identifierResult = runV4TableAction(
    noDefaultEditor,
    alterAction('SET IDENTIFIER FIELDS canonical'),
  );
  assert(identifierResult.result);
  await assert.rejects(identifierResult.result, {
    sqlCode: 'UNSUPPORTED_FEATURE', message: /identifier fields/,
  });

  let upgraded = false;
  const upgradeTable: AdminTestTable = {
    ...emptyScan,
    async upgrade(version, options) {
      upgraded = version === 4 && options?.signal === undefined;
      return 'updated';
    },
  };
  const upgrade = runV4TableAction(upgradeTable, {
    type: 'upgrade', formatVersion: 4,
  });
  assert.equal(await upgrade.result, 'updated');
  assert.equal(upgraded, true);

  const defaultVersionTable: AdminTestTable = {
    ...emptyScan,
      schema: { fields: [{ id: 1, name: 'value', type: 'long' }] },
      async updateSchema() { return 'updated'; },
    };
  const defaultSchemaAction = runV4TableAction(
    defaultVersionTable,
    alterAction('ADD COLUMN another INT'),
  );
  assert.equal(await defaultSchemaAction.result, 'updated');
  assert.throws(() => runV4TableAction(defaultVersionTable, {
    type: 'update-column-default',
    column: 'value',
    value: expression('1'),
  }), { sqlCode: 'UNSUPPORTED_FEATURE' });

  const legacyMetadata: AdminTestTable = {
    ...emptyScan,
      metadata: {
        'format-version': 4,
        schema: { fields: [{ id: 3, name: 'legacy', type: 'long' }] },
      } satisfies IcebergSnapshotMetadata,
      async updateSchema(edit) {
        edit({
          addColumn() {},
          renameColumn(name, next) {
            edits.push(['legacy-rename', name, next]);
          },
          deleteColumn() {},
        });
        return 'updated';
      },
    };
  const legacyRename = runV4TableAction(
    legacyMetadata,
    alterAction('RENAME COLUMN LEGACY TO current'),
  );
  assert.equal(await legacyRename.result, 'updated');
  assert.deepEqual(edits.at(-1), ['legacy-rename', 'legacy', 'current']);
});

test('retries constraint edits when timestamp metadata is a getter', async () => {
  let attempts = 0;
  const constraint: NonNullable<
    IcebergSnapshotMetadata['constraints']
  >[number] = {
    'constraint-id': 1,
    name: 'existing_key',
    type: 'unique',
    'field-ids': [1],
    enforced: true,
    'timestamp-ms': 1,
  };
  Object.defineProperty(constraint, 'timestamp-ms', {
    enumerable: true,
    get: () => 1,
  });
  const table: AdminTestTable = {
    ...emptyScan,
      metadata: {
        'format-version': 4,
        constraints: [constraint],
      } satisfies IcebergSnapshotMetadata,
      async updateConstraints() {
        attempts++;
        if (attempts === 1) {
          throw new TypeError('immutable metadata field');
        }
        return 'updated';
      },
    };
  const result = runV4TableAction(table, {
    type: 'drop-constraint', name: 'other_key',
  });
  assert.equal(await result.result, 'updated');
  assert.equal(attempts, 2);
});

test('applies v4 constraint changes and reports unsupported schema capabilities', async () => {
  const edits: unknown[] = [];
  const table: AdminTestTable = {
    ...emptyScan,
      schema: {
        fields: [{ id: 1, name: 'id', type: 'long', required: true }],
      },
      metadata: { 'format-version': 4 },
      async updateConstraints(changes) {
        edits.push(structuredClone(changes));
        return 'updated';
      },
      async validateConstraints(options) {
        assert.deepEqual(options?.names, ['valid_id']);
        return 'validated';
      },
    };
  const add = runV4TableAction(table, {
    type: 'add-constraint',
    constraint: {
      type: 'check', name: 'valid_id', enforced: true,
      expression: expression('id > 0'),
    },
  });
  assert.equal(await add.result, 'updated');
  const drop = runV4TableAction(table, {
    type: 'drop-constraint', name: 'valid_id',
  });
  assert.equal(await drop.result, 'updated');
  const validate = runV4TableAction(table, {
    type: 'validate-constraint', name: 'valid_id',
  });
  assert.equal(await validate.result, 'validated');
  assert.deepEqual(edits, [
    [{
      action: 'add',
      constraint: {
        name: 'valid_id',
        enforced: true,
        type: 'check',
        expression: {
          type: 'or',
          left: {
            type: 'gt',
            left: { type: 'reference', id: 1 },
            right: { type: 'literal', 'data-type': 'long', value: 0n },
          },
          right: { type: 'is-null', child: { type: 'reference', id: 1 } },
        },
      },
    }],
    [{ action: 'remove', name: 'valid_id' }],
  ]);

  const absent = runV4TableAction(
    { ...emptyScan },
    { type: 'drop-constraint', name: 'key' },
  );
  assert.equal(absent.handled, true);
  assert.throws(() => runV4TableAction({
    ...emptyScan,
    metadata: { 'format-version': 4 },
  }, {
    type: 'add-constraint', constraint: {
      type: 'unique', name: 'key', columns: ['id'], enforced: true,
    },
  }), { sqlCode: 'INVALID_OPERATION' });
  assert.equal(runV4TableAction({ ...emptyScan }, {
    type: 'set-properties', properties: { owner: 'test' },
  }).handled, false);
});

function call(sql: string): CallStatement {
  const statement = parseSql(sql);
  assert.equal(statement.type, 'call-statement');
  return statement;
}

const schema = {
  fields: [
    { id: 1, name: 'id', type: 'long', required: true },
    { id: 2, name: 'event_time', type: 'timestamp' },
  ],
};

function admin(
  metadata: IcebergSnapshotMetadata = {
    'format-version': 2,
    'current-snapshot-id': 10n,
    snapshots: [{ 'snapshot-id': 10n }],
    refs: { release: { type: 'tag', 'snapshot-id': 8n } },
    'partition-specs': [{
      'spec-id': 0,
      fields: [
        {
          'field-id': 1000,
          'source-id': 2,
          name: 'event_day',
          transform: 'day',
        },
        { 'field-id': 1001, 'source-id': 1, name: 'id', transform: 'identity' },
      ],
    }],
  },
) {
  const calls: unknown[] = [];
  const table: IcebergTableAdmin<string> &
    Pick<IcebergScanTable, 'metadata' | 'schema' | 'scanColumns'> = {
      schema,
      metadata,
      async *scanColumns() {},
      async updatePartitionSpec(fields, options) {
        calls.push(['partition', fields, options]);
        return 'updated';
      },
      async upgrade(version, options) {
        calls.push(['upgrade', version, options]);
        return 'updated';
      },
      async createRef(name, id, type, ifNotExists, options) {
        calls.push(['ref', name, id, type, ifNotExists, options]);
        return 'updated';
      },
      async removeRef(name, options) {
        calls.push(['remove-ref', name, options]);
        return 'updated';
      },
      async updateProperties(properties, removals, options) {
        calls.push(['properties', properties, removals, options]);
        return 'updated';
      },
      async fastForwardBranch(from, to, options) {
        calls.push(['fast-forward', from, to, options]);
        return 'updated';
      },
      async rollback(id, options) {
        calls.push(['rollback', id, options]);
        return 'updated';
      },
      async rollbackToTime(at, options) {
        calls.push(['rollback-to-time', at, options]);
        return 'updated';
      },
      async compact(options) {
        calls.push(['compact', options]);
        return 'updated';
      },
      async rewriteManifests(options) {
        calls.push(['rewrite-manifests', options]);
        return 'updated';
      },
      async expireSnapshots(options) {
        calls.push(['expire', options]);
        return 'updated';
      },
      async removeOrphanFiles(options) {
        calls.push(['remove-orphans', options]);
        return {
          metadataLocation: 'file:///items/metadata/v1.json',
          candidates: [],
          deleted: [],
          skipped: [],
        };
      },
    };
  return { table, calls };
}

test('resolves named and positional Iceberg system procedure calls', () => {
  const named = resolveProcedure(call(
    "CALL lake.system.upgrade_table(table => 'reporting.orders', " +
      'format_version => 4)',
  ), []);
  assert.deepEqual(named, {
    target: {
      name: 'orders',
      schema: 'lake.reporting',
      path: ['lake', 'reporting'],
    },
    catalog: 'lake',
    action: { type: 'upgrade', formatVersion: 4 },
  });
  assert.deepEqual(resolveProcedure(call(
    "CALL system.fast_forward('events', 'main', 'candidate')",
  ), []), {
    target: { name: 'events' },
    action: { type: 'fast-forward', branch: 'main', to: 'candidate' },
    catalog: undefined,
  });
  assert.deepEqual(resolveProcedure(call(
    "CALL system.rollback_to_snapshot(table => 'events', snapshot_id => '42')",
  ), []), {
    target: { name: 'events' },
    action: { type: 'rollback', id: 42n },
    catalog: undefined,
  });
  assert.deepEqual(resolveProcedure(call(
    "CALL system.rollback_to_timestamp(table => 'events', " +
      "timestamp => '2024-01-02T00:00:00Z')",
  ), []), {
    target: { name: 'events' },
    action: { type: 'rollback-to-time', at: 1704153600000n },
    catalog: undefined,
  });
  assert.deepEqual(resolveProcedure(call(
    "CALL system.rewrite_data_files(table => 'events', rewrite_all => TRUE)",
  ), []), {
    target: { name: 'events' },
    action: { type: 'compact', rewriteAll: true },
    catalog: undefined,
  });
  assert.deepEqual(resolveProcedure(call(
    "CALL system.expire_snapshots(table => 'events', retain_last => 3)",
  ), []), {
    target: { name: 'events' },
    action: {
      type: 'expire',
      options: {
        olderThan: undefined, retainLast: 3, cleanupLevel: 'all',
      },
    },
    catalog: undefined,
  });
  assert.deepEqual(resolveProcedure(call(
    "CALL system.expire_snapshots(table => 'events')",
  ), []), {
    target: { name: 'events' },
    action: {
      type: 'expire',
      options: {
        olderThan: undefined, retainLast: undefined, cleanupLevel: 'all',
      },
    },
    catalog: undefined,
  });
  assert.deepEqual(resolveProcedure(call(
    "CALL system.expire_snapshots(table => 'events', cleanup_level => 'none')",
  ), []), {
    target: { name: 'events' },
    action: {
      type: 'expire',
      options: {
        olderThan: undefined, retainLast: undefined, cleanupLevel: 'none',
      },
    },
    catalog: undefined,
  });
  assert.deepEqual(resolveProcedure(call(
    "CALL system.expire_snapshots(" +
      "table => 'events', clean_expired_metadata => TRUE)",
  ), []), {
    target: { name: 'events' },
    action: {
      type: 'expire',
      options: {
        olderThan: undefined,
        retainLast: undefined,
        cleanupLevel: 'all',
        cleanExpiredMetadata: true,
      },
    },
    catalog: undefined,
  });
  assert.deepEqual(resolveProcedure(call(
    "CALL system.rewrite_manifests(table => 'events')",
  ), []), {
    target: { name: 'events' },
    action: { type: 'rewrite-manifests' },
    catalog: undefined,
  });
  assert.deepEqual(resolveProcedure(call(
    "CALL system.remove_orphan_files(table => 'events', " +
      "location => 'warehouse', dry_run => TRUE)",
  ), []), {
    target: { name: 'events' },
    action: {
      type: 'remove-orphan-files',
      options: {
        olderThan: undefined,
        location: 'warehouse',
        dryRun: true,
      },
    },
    catalog: undefined,
  });
  assert.deepEqual(resolveProcedure(call(
    "CALL system.remove_orphan_files(table => 'events')",
  ), []), {
    target: { name: 'events' },
    action: {
      type: 'remove-orphan-files',
      options: {
        olderThan: undefined,
        location: undefined,
        dryRun: false,
      },
    },
    catalog: undefined,
  });
  assert.deepEqual(resolveProcedure(call(
    "CALL system.remove_orphan_files(table => 'events', " +
      "older_than => '2024-01-02T00:00:00Z')",
  ), []), {
    target: { name: 'events' },
    action: {
      type: 'remove-orphan-files',
      options: {
        olderThan: new Date('2024-01-02T00:00:00Z'),
        location: undefined,
        dryRun: false,
      },
    },
    catalog: undefined,
  });
});

test('rejects malformed procedure paths and arguments', () => {
  for (const sql of [
    "CALL system.unknown(table => 'events')",
    "CALL wrong.fast_forward(table => 'events')",
    "CALL lake.reporting.system.rewrite_manifests(table => 'events')",
  ]) {
    assert.throws(() => resolveProcedure(call(sql), []), {
      sqlCode: 'UNSUPPORTED_FEATURE',
    });
  }
  assert.throws(() => resolveProcedure(call(
    "CALL system.rewrite_data_files('events', rewrite_all => TRUE)",
  ), []), /either positional or named/);
  assert.throws(() => resolveProcedure(call(
    "CALL system.rewrite_data_files(table => 'events', unknown => TRUE)",
  ), []), /Unexpected or repeated procedure argument/);
  assert.throws(() => resolveProcedure(call(
    "CALL system.rewrite_data_files(table => 'events', table => 'other')",
  ), []), /Unexpected or repeated procedure argument/);
  assert.throws(() => resolveProcedure(call(
    "CALL system.upgrade_table(table => 'events', format_version => 5)",
  ), []), /Unsupported format_version/);
  assert.throws(() => resolveProcedure(call(
    "CALL system.rewrite_data_files(table => 'events', rewrite_all => 1)",
  ), []), /Expected a boolean/);
  assert.throws(() => resolveProcedure(call(
    "CALL system.expire_snapshots(table => 'events', retain_last => 0)",
  ), []), /retain_last must be a positive/);
  assert.throws(() => resolveProcedure(call(
    "CALL system.expire_snapshots(" +
      "table => 'events', cleanup_level => 'unsupported')",
  ), []), /cleanup_level must be none, metadata-only, or all/);
  assert.throws(() => resolveProcedure(call(
    "CALL system.expire_snapshots(" +
      "table => 'events', clean_expired_metadata => 1)",
  ), []), /Expected a boolean for clean_expired_metadata/);
  assert.throws(() => resolveProcedure(call(
    "CALL system.fast_forward('events', '', 'candidate')",
  ), []), /Expected a string for branch/);
  assert.throws(() => resolveProcedure(call(
    "CALL system.upgrade_table(table => 'events', format_version => 4.5)",
  ), []), /Expected an integer for format_version/);
  assert.throws(() => resolveProcedure(call(
    "CALL system.upgrade_table(table => 'events')",
  ), []), /Expected an integer for format_version/);
  assert.throws(() => resolveProcedure(call(
    "CALL system.rewrite_manifests('events', 'unexpected')",
  ), []), /Unexpected or repeated procedure argument: 2/);
  assert.throws(() => resolveProcedure(call(
    "CALL system.rollback_to_timestamp('events')",
  ), []), /Expected timestamp for rollback_to_timestamp/);
  for (const sql of [
    "CALL system.remove_orphan_files(table => 'events', location => 1)",
    "CALL system.remove_orphan_files(table => 'events', location => '')",
    "CALL system.remove_orphan_files(table => 'events', dry_run => 1)",
  ]) {
    assert.throws(() => resolveProcedure(call(sql), []), /Expected|non-empty/);
  }
});

test('evolves partition specs and resolves references for table actions', async () => {
  const { table, calls } = admin();
  const signal = new AbortController().signal;
  const tableWithoutSchema = { ...table };
  delete tableWithoutSchema.schema;
  assert.throws(() => runTableAction({
    ...tableWithoutSchema,
    metadata: undefined,
  }, {
    type: 'add-partition',
    field: { transform: 'identity', source: 'id' },
  }, []), { sqlCode: 'INVALID_OPERATION' });
  const ambiguous = admin({
    'format-version': 2,
    'partition-specs': [{
      'spec-id': 0,
      fields: [
        {
          'field-id': 1000,
          'source-id': 2,
          name: 'event_day',
          transform: 'day',
        },
        {
          'field-id': 1001,
          'source-id': 2,
          name: 'EVENT_DAY',
          transform: 'identity',
        },
      ],
    }],
  });
  assert.throws(() => runTableAction(ambiguous.table, {
    type: 'drop-partition', name: 'event_day',
  }, []), { sqlCode: 'AMBIGUOUS_COLUMN' });

  await runTableAction(table, {
    type: 'add-partition',
    field: { transform: 'days', source: 'event_time' },
  }, [], signal);
  const added = calls[0];
  assert.deepEqual(added, ['partition', [
    { 'field-id': 1000, 'source-id': 2, name: 'event_day', transform: 'day' },
    { 'field-id': 1001, 'source-id': 1, name: 'id', transform: 'identity' },
    { 'source-id': 2, name: 'event_time_day', transform: 'day' },
  ], { signal }]);

  await runTableAction(
    table,
    { type: 'drop-partition', name: 'EVENT_DAY' },
    [],
  );
  assert.deepEqual(calls[1], ['partition', [
    { 'field-id': 1001, 'source-id': 1, name: 'id', transform: 'identity' },
  ], { signal: undefined }]);
  await runTableAction(table, {
    type: 'replace-partition',
    name: 'id',
    field: {
      transform: 'bucket',
      source: 'id',
      argument: 16,
      name: 'id_bucket',
    },
  }, []);
  assert.deepEqual(calls[2], ['partition', [
    { 'field-id': 1000, 'source-id': 2, name: 'event_day', transform: 'day' },
    { 'source-id': 1, name: 'id_bucket', transform: 'bucket[16]' },
  ], { signal: undefined }]);

  await runTableAction(table, {
    type: 'create-ref', name: 'new_ref', ref: 'branch', ifNotExists: false,
    version: expression("'release'"),
  }, []);
  assert.deepEqual(calls[3], [
    'ref', 'new_ref', 8n, 'branch', false, { signal: undefined },
  ]);
  await runTableAction(
    table,
    { type: 'create-ref', name: 'current_ref', ref: 'tag', ifNotExists: true },
    [],
  );
  assert.deepEqual(calls[4], [
    'ref', 'current_ref', 10n, 'tag', true, { signal: undefined },
  ]);
  await runTableAction(table, {
    type: 'create-ref', name: 'pinned_ref', ref: 'tag', ifNotExists: false,
    version: expression('8'),
  }, []);
  assert.deepEqual(calls[5], [
    'ref', 'pinned_ref', 8n, 'tag', false, { signal: undefined },
  ]);
  assert.throws(() => runTableAction(table, {
    type: 'create-ref', name: 'missing_ref', ref: 'tag', ifNotExists: false,
    version: expression("'missing'"),
  }, []), /existing snapshot/);

  const sourceIds = admin({
    'format-version': 2,
    'partition-specs': [{
      'spec-id': 0,
      fields: [{
        'field-id': 1000,
        'source-ids': [2],
        name: 'event_day',
        transform: 'day',
      }],
    }],
  });
  await runTableAction(sourceIds.table, {
    type: 'drop-partition',
    name: { transform: 'days', source: 'event_time' },
  }, []);
  assert.deepEqual(sourceIds.calls[0], [
    'partition', [], { signal: undefined },
  ]);
  const multipleSourceIds = admin({
    'format-version': 2,
    'partition-specs': [{
      'spec-id': 0,
      fields: [{
        'field-id': 1000,
        'source-ids': [2, 1],
        name: 'event_day',
        transform: 'day',
      }],
    }],
  });
  assert.throws(() => runTableAction(multipleSourceIds.table, {
    type: 'drop-partition',
    name: { transform: 'days', source: 'event_time' },
  }, []), { sqlCode: 'COLUMN_NOT_FOUND' });
});

test('dispatches maintenance, property, rollback, and branch actions', async () => {
  const { table, calls } = admin();
  const orphanAction: Extract<
    TableAction,
    { type: 'remove-orphan-files' }
  > = {
    type: 'remove-orphan-files',
    options: { olderThan: new Date(3000), dryRun: true },
  };
  const actions: readonly TableAction[] = [
    { type: 'upgrade', formatVersion: 4 },
    { type: 'set-properties', properties: { owner: 'analytics' } },
    { type: 'drop-ref', name: 'release', ref: 'tag', ifExists: false },
    { type: 'fast-forward', branch: 'main', to: 'candidate' },
    { type: 'rollback', id: 7n },
    { type: 'rollback-to-time', at: 1234n },
    { type: 'compact', rewriteAll: false },
    { type: 'rewrite-manifests' },
    { type: 'expire', options: { olderThan: 2000n, retainLast: 2 } },
    orphanAction,
  ];
  for (const action of actions.slice(0, -1)) {
    assert.equal(await runTableAction(table, action, []), 'updated');
  }
  assert.deepEqual(
    await runTableAction(table, orphanAction, []),
    {
      metadataLocation: 'file:///items/metadata/v1.json',
      candidates: [],
      deleted: [],
      skipped: [],
    },
  );
  assert.deepEqual(calls, [
    ['upgrade', 4, { signal: undefined }],
    ['properties', { owner: 'analytics' }, [], { signal: undefined }],
    ['remove-ref', 'release', { signal: undefined }],
    ['fast-forward', 'main', 'candidate', { signal: undefined }],
    ['rollback', 7n, { signal: undefined }],
    ['rollback-to-time', 1234n, { signal: undefined }],
    ['compact', { signal: undefined, selection: { rewriteAll: false } }],
    ['rewrite-manifests', { signal: undefined }],
    ['expire', { olderThan: 2000n, retainLast: 2, signal: undefined }],
    ['remove-orphans', {
      olderThan: new Date(3000), dryRun: true, signal: undefined,
    }],
  ]);
});

test('uses format-one void partition fields and rejects unavailable actions', async () => {
  const old = admin({
    'format-version': 1,
    'partition-spec': [
      { 'field-id': 1000, 'source-id': 2, name: 'event_day', transform: 'day' },
      { 'field-id': 1001, 'source-id': 1, name: 'id', transform: 'identity' },
    ],
  });
  await runTableAction(
    old.table,
    { type: 'drop-partition', name: 'event_day' },
    [],
  );
  assert.deepEqual(old.calls[0], ['partition', [
    { 'field-id': 1000, 'source-id': 2, name: 'event_day', transform: 'void' },
    { 'field-id': 1001, 'source-id': 1, name: 'id', transform: 'identity' },
  ], { signal: undefined }]);

  assert.throws(() => runTableAction(old.table, {
    type: 'drop-partition', name: 'missing',
  }, []), { sqlCode: 'COLUMN_NOT_FOUND' });
  const noUpdates = admin();
  delete noUpdates.table.updatePartitionSpec;
  assert.throws(() => runTableAction(noUpdates.table, {
    type: 'add-partition', field: { transform: 'identity', source: 'id' },
  }, []), { sqlCode: 'UNSUPPORTED_FEATURE' });
  const noSnapshot = admin({ 'current-snapshot-id': -1n });
  assert.throws(() => runTableAction(noSnapshot.table, {
    type: 'create-ref', name: 'bad', ref: 'tag', ifNotExists: false,
  }, []), /existing snapshot/);
  const wrongReferenceType = admin();
  assert.throws(() => runTableAction(wrongReferenceType.table, {
    type: 'drop-ref', name: 'release', ref: 'branch', ifExists: false,
  }, []), { sqlCode: 'INVALID_ARGUMENT' });
  const absentReference = admin();
  assert.equal(await runTableAction(absentReference.table, {
    type: 'drop-ref', name: 'missing', ref: 'tag', ifExists: true,
  }, []), absentReference.table);
  assert.deepEqual(absentReference.calls, []);
});

test('updates v4 column types and validates required-column changes', async () => {
  const edits: unknown[] = [];
  const table: IcebergTableAdmin<string> &
    Pick<IcebergScanTable, 'metadata' | 'schema' | 'scanColumns'> = {
      metadata: { 'format-version': 4 },
      schema: {
        fields: [
          { id: 1, name: 'id', type: 'long', required: true },
          { id: 2, name: 'label', type: 'string', required: false },
        ],
      },
      async *scanColumns({ columns }) {
        const name = columns[0] ?? 'label';
        yield { rowCount: 2, columns: { [name]: [1, 2] } };
      },
      async updateSchema(edit) {
        edit({
          addColumn() {},
          renameColumn() {},
          deleteColumn() {},
          updateColumn(name, type) {
            edits.push(['type', name, type]);
          },
          makeColumnOptional(name) {
            edits.push(['optional', name]);
          },
          allowIncompatibleChanges() {
            edits.push(['allow-incompatible']);
          },
          requireColumn(name) {
            edits.push(['required', name]);
          },
        });
        return 'updated';
      },
    };

  const typeUpdate = runV4TableAction(table, {
    type: 'update-column-type', column: 'id', dataType: { name: 'string' },
  });
  assert.equal(await typeUpdate.result, 'updated');
  const optional = runV4TableAction(table, {
    type: 'set-column-nullability', column: 'id', required: false,
  });
  assert.equal(await optional.result, 'updated');
  const required = runV4TableAction(table, {
    type: 'set-column-nullability', column: 'label', required: true,
  });
  assert.equal(await required.result, 'updated');
  const alreadyRequired = runV4TableAction(table, {
    type: 'set-column-nullability', column: 'id', required: true,
  });
  assert.equal(await alreadyRequired.result, 'updated');
  assert.deepEqual(edits, [
    ['type', 'id', 'string'],
    ['optional', 'id'],
    ['allow-incompatible'],
    ['required', 'label'],
    ['allow-incompatible'],
    ['required', 'id'],
  ]);

  assert.throws(() => runV4TableAction({
    metadata: { 'format-version': 4 },
    async *scanColumns() {},
  }, {
    type: 'update-column-type', column: 'id', dataType: { name: 'string' },
  }), { sqlCode: 'INVALID_OPERATION' });
  assert.throws(() => runV4TableAction(table, {
    type: 'update-column-type', column: 'missing', dataType: { name: 'string' },
  }), { sqlCode: 'COLUMN_NOT_FOUND' });
  assert.throws(() => runV4TableAction({
    metadata: { 'format-version': 4 },
    schema: { fields: [{ id: 1, name: 'id', type: 'long' }] },
    async *scanColumns() {},
  }, {
    type: 'update-column-type', column: 'id', dataType: { name: 'string' },
  }), { sqlCode: 'UNSUPPORTED_FEATURE' });

  const noSchemaEditor: IcebergTableAdmin<string> &
    Pick<IcebergScanTable, 'metadata' | 'schema' | 'scanColumns'> = {
      ...table,
      async updateSchema(edit) {
        edit({ addColumn() {}, renameColumn() {}, deleteColumn() {} });
        return 'updated';
      },
    };
  await assert.rejects(
    requireActionResult(runV4TableAction(noSchemaEditor, {
      type: 'update-column-type', column: 'id', dataType: { name: 'string' },
    }).result),
    { sqlCode: 'UNSUPPORTED_FEATURE', message: /type promotion/ },
  );
  await assert.rejects(
    requireActionResult(runV4TableAction(noSchemaEditor, {
      type: 'set-column-nullability', column: 'id', required: false,
    }).result),
    { sqlCode: 'UNSUPPORTED_FEATURE', message: /optional columns/ },
  );
  await assert.rejects(
    requireActionResult(runV4TableAction(noSchemaEditor, {
      type: 'set-column-nullability', column: 'id', required: true,
    }).result),
    { sqlCode: 'UNSUPPORTED_FEATURE', message: /required columns/ },
  );
  await assert.rejects(
    requireActionResult(runV4TableAction(noSchemaEditor, {
      type: 'set-column-nullability', column: 'label', required: true,
    }).result),
    { sqlCode: 'UNSUPPORTED_FEATURE', message: /required columns/ },
  );
  assert.throws(() => runV4TableAction(table, {
    type: 'update-column-type',
    column: 'id',
    dataType: { name: 'struct', fields: [] },
  }), { sqlCode: 'UNSUPPORTED_FEATURE' });

  const nullRows = {
    ...table,
    async *scanColumns({ columns }: { columns: readonly string[] }) {
      const name = columns[0] ?? 'label';
      yield { rowCount: 1, columns: { [name]: [null] } };
    },
  };
  await assert.rejects(
    requireActionResult(runV4TableAction(nullRows, {
      type: 'set-column-nullability', column: 'label', required: true,
    }).result),
    { sqlCode: 'INVALID_ARGUMENT', message: /contains NULL values/ },
  );
  const shortRows = {
    ...table,
    async *scanColumns({ columns }: { columns: readonly string[] }) {
      const name = columns[0] ?? 'label';
      yield { rowCount: 2, columns: { [name]: [1] } };
    },
  };
  await assert.rejects(
    requireActionResult(runV4TableAction(shortRows, {
      type: 'set-column-nullability', column: 'label', required: true,
    }).result),
    { sqlCode: 'INVALID_RESPONSE', message: /Missing values/ },
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    requireActionResult(runV4TableAction(table, {
      type: 'set-column-nullability', column: 'label', required: true,
    }, controller.signal).result),
    { name: 'AbortError' },
  );
  const afterScanController = new AbortController();
  const afterScanReason = new Error('Cancelled after column validation');
  const cancelledScan = {
    ...table,
    async *scanColumns({ columns }: { columns: readonly string[] }) {
      const name = columns[0] ?? 'label';
      yield { rowCount: 1, columns: { [name]: [1] } };
      afterScanController.abort(afterScanReason);
    },
  };
  await assert.rejects(
    requireActionResult(runV4TableAction(cancelledScan, {
      type: 'set-column-nullability', column: 'label', required: true,
    }, afterScanController.signal).result),
    (error: unknown) => error === afterScanReason,
  );
});
