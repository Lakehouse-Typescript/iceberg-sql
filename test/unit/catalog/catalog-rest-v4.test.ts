import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  parseIcebergJson,
  RestCatalog,
  stringifyIcebergJson,
} from 'iceberg-typescript';
import type { Schema } from 'iceberg-typescript';
import { LocalTable } from 'iceberg-typescript/table';
import {
  icebergRestCatalog,
  SqlSession,
} from '../../../src/index.ts';
import type {
  IcebergRestCatalog,
} from '../../../src/iceberg/catalog/catalog.ts';
import { isList, isRecord } from '../../helpers/fixture-values.ts';

const schema = {
  type: 'struct',
  'schema-id': 0,
  fields: [{ id: 1, name: 'id', type: 'long', required: true }],
} satisfies Schema;

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
}

function jsonResponse(value: unknown): Response {
  return new Response(stringifyIcebergJson(value), {
    headers: { 'content-type': 'application/json' },
  });
}

test('SQL adapter forwards REST v4 constraint actions and metadata guards',
  async (t) => {
    const location = await mkdtemp(join(tmpdir(), 'iceberg-sql-rest-v4-'));
    t.after(() => rm(location, { force: true, recursive: true }));
    const table = await LocalTable.create(location, schema, {
      formatVersion: 4,
    });
    let currentMetadata: Record<string, unknown> =
      structuredClone(table.metadata);
    let metadataLocation = table.metadataLocation;
    let committedRequirements: unknown[] = [];
    let committedUpdates: unknown[] = [];
    const guardCalls: { base: string; table: string }[] = [];

    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(requestUrl(input));
      if (url.pathname === '/v1/config') {
        return jsonResponse({ defaults: {}, overrides: {} });
      }
      if (init?.method === 'GET') {
        return jsonResponse({
          metadata: currentMetadata,
          'metadata-location': metadataLocation,
        });
      }
      const requestBody = init?.body;
      if (typeof requestBody !== 'string') {
        throw new Error('Expected a JSON REST commit body');
      }
      const body: unknown = parseIcebergJson(requestBody);
      assert(isRecord(body));
      committedRequirements = isList(body.requirements)
        ? body.requirements
        : [];
      committedUpdates = isList(body.updates) ? body.updates : [];

      const constraintUpdate = committedUpdates.find(
        (value) => isRecord(value) &&
          value.action === 'test-set-constraints',
      );
      if (!isRecord(constraintUpdate)) {
        throw new Error('Expected the configured constraint update action');
      }
      currentMetadata = {
        ...currentMetadata,
        constraints: constraintUpdate.constraints,
        'last-constraint-id': constraintUpdate['last-constraint-id'],
      };
      metadataLocation = `${metadataLocation}.committed`;
      return jsonResponse({
        metadata: currentMetadata,
        'metadata-location': metadataLocation,
      });
    };

    const catalog = await RestCatalog.connect('http://iceberg.test', {
      fetch: fetcher,
      metadataLocationGuard(expected, identifier) {
        guardCalls.push({ base: expected, table: identifier.name });
        return {
          type: 'test-metadata-pointer',
          base: expected,
          table: identifier.name,
        };
      },
      constraintUpdates({ constraints, lastConstraintId }) {
        return [{
          action: 'test-set-constraints',
          constraints,
          'last-constraint-id': lastConstraintId,
        }];
      },
    });
    const sqlCatalog = {
      listNamespaces: (parent, pageSize, options) =>
        catalog.listNamespaces(parent, pageSize, options),
      listTables: (namespace, options) =>
        catalog.listTables(namespace, options),
      append: (identifier, rows, options) =>
        catalog.append(identifier, rows, options),
      async loadTable(identifier, options) {
        const table = await catalog.loadTable(identifier, options);
        return {
          schema: table.schema,
          metadata: table.metadata,
          metadataLocation: table.metadataLocation,
          async *scanColumns({ columns, signal }) {
            yield* table.scanColumns({
              columns,
              ...(signal === undefined ? {} : { signal }),
            });
          },
        };
      },
      updateConstraints: (identifier, edits) =>
        catalog.updateConstraints(identifier, edits),
    } satisfies IcebergRestCatalog;
    const sql = new SqlSession().attachCatalog(
      'lake', icebergRestCatalog(sqlCatalog), ['app'],
    );

    await sql.execute(
      'ALTER TABLE lake.app.guarded ADD CONSTRAINT positive_id ' +
        'CHECK (id > 0)',
    );

    assert.deepEqual(guardCalls, [{
      base: table.metadataLocation,
      table: 'guarded',
    }]);
    assert.ok(committedRequirements.some((requirement) =>
      isRecord(requirement) &&
      requirement.type === 'test-metadata-pointer' &&
      requirement.base === table.metadataLocation,
    ));
    assert.equal(committedUpdates.length, 1);
    const [update] = committedUpdates;
    assert.ok(isRecord(update));
    assert.equal(update.action, 'test-set-constraints');
    assert.ok(isList(update.constraints));
    assert.equal(update.constraints.length, 1);
    const [constraint] = update.constraints;
    assert.ok(isRecord(constraint));
    assert.equal(constraint.name, 'positive_id');
    assert.equal(constraint.type, 'check');
    assert.equal(currentMetadata['last-constraint-id'], 1);
  });
