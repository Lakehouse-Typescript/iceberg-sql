import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  SqlConstraintEdit,
} from '../../../src/iceberg/catalog/catalog.ts';
import type {
  IcebergSnapshotMetadata,
} from '../../../src/iceberg/table-metadata.ts';
import type {
  IcebergScanTable,
} from '../../../src/table-source/source.ts';
import type {
  IcebergTableAdmin,
  TableAction,
} from '../../../src/iceberg/write/table-command.ts';
import {
  runV4TableAction,
} from '../../../src/iceberg/write/table-command-v4.ts';

test('retries frozen v4 constraint metadata with mutable edit copies', async () => {
  const attempts: (readonly SqlConstraintEdit[])[] = [];
  const table: IcebergTableAdmin<string> &
    Pick<IcebergScanTable, 'metadata' | 'schema'> = {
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
