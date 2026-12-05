import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { icebergRestCatalog, SqlSession } from '../../src/index.ts';
import type {
  IcebergRestCatalog,
  Listing,
  SqlOperationOptions,
  SqlTableIdentifier,
} from '../../src/iceberg/catalog/catalog.ts';
import type {
  IcebergSchema,
  IcebergSnapshotMetadata,
} from '../../src/iceberg/table-metadata.ts';
import { isList, isRecord } from '../helpers/fixture-values.ts';
import type { Lake, Workflow } from './lake.ts';

interface RestCatalogOptions {
  fetch: typeof fetch;
  metadataLocationGuard(
    expected: string,
    identifier: SqlTableIdentifier,
  ): unknown;
  constraintUpdates(options: {
    constraints: unknown;
    lastConstraintId: unknown;
  }): unknown[];
}

type UpstreamRestCatalog = Omit<IcebergRestCatalog, 'listNamespaces'> & {
  listNamespaces(
    parent: readonly string[],
    pageSize?: number,
    options?: SqlOperationOptions,
  ): Listing<readonly string[]>;
};

interface RestCatalogApi extends UpstreamRestCatalog {
  append: NonNullable<IcebergRestCatalog['append']>;
  updateConstraints: NonNullable<IcebergRestCatalog['updateConstraints']>;
}

interface LocalTableSnapshot {
  schema: IcebergSchema;
  metadata: IcebergSnapshotMetadata;
  metadataLocation: string;
}

interface UpstreamSchema extends IcebergSchema {
  type: 'struct';
  'schema-id': number;
}

interface UpstreamRuntime {
  parseIcebergJson(input: string): unknown;
  stringifyIcebergJson(value: unknown): string;
  RestCatalog: {
    connect(
      url: string,
      options: RestCatalogOptions,
    ): Promise<RestCatalogApi>;
  };
}

interface UpstreamTableRuntime {
  LocalTable: {
    create(
      path: string,
      schema: UpstreamSchema,
      options: { formatVersion: 4 },
    ): Promise<LocalTableSnapshot>;
  };
}

function isUpstreamRuntime(value: unknown): value is UpstreamRuntime {
  if (!isRecord(value)) {
    return false;
  }
  const restCatalog = value.RestCatalog;
  return typeof value.parseIcebergJson === 'function' &&
    typeof value.stringifyIcebergJson === 'function' &&
    typeof restCatalog === 'function' && 'connect' in restCatalog &&
    typeof restCatalog.connect === 'function';
}

function isUpstreamTableRuntime(
  value: unknown,
): value is UpstreamTableRuntime {
  if (!isRecord(value)) {
    return false;
  }
  const localTable = value.LocalTable;
  return typeof localTable === 'function' && 'create' in localTable &&
    typeof localTable.create === 'function';
}

const upstreamModulePath = process.env.ICEBERG_TYPESCRIPT_MODULE;
const upstreamModule: unknown = await import(
  upstreamModulePath
    ? pathToFileURL(resolve(upstreamModulePath)).href
    : 'iceberg-typescript'
);
if (!isUpstreamRuntime(upstreamModule)) {
  throw new Error('Missing Iceberg TypeScript workflow runtime');
}
const upstream = upstreamModule;
const tableModulePath = process.env.ICEBERG_TABLE_MODULE;
const tableModule: unknown = await import(
  tableModulePath
    ? pathToFileURL(resolve(tableModulePath)).href
    : 'iceberg-typescript/table'
);
if (!isUpstreamTableRuntime(tableModule)) {
  throw new Error('Missing Iceberg TypeScript table workflow runtime');
}
const upstreamTable = tableModule;

const schema = {
  type: 'struct',
  'schema-id': 0,
  fields: [{ id: 1, name: 'id', type: 'long', required: true }],
} satisfies UpstreamSchema;

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
}

function jsonResponse(value: unknown): Response {
  return new Response(upstream.stringifyIcebergJson(value), {
    headers: { 'content-type': 'application/json' },
  });
}

export const restCatalogV4: Workflow[] = [{
  id: 63,
  title: 'Forward REST v4 constraint updates through SQL',
  async run(lake: Lake) {
    const table = await upstreamTable.LocalTable.create(
      lake.path('rest-v4-constraints'), schema, { formatVersion: 4 },
    );
    let currentMetadata: Record<string, unknown> = { ...table.metadata };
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
      const body: unknown = upstream.parseIcebergJson(requestBody);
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

    const catalog = await upstream.RestCatalog.connect(
      'http://iceberg.test',
      {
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
      },
    );
    const sqlCatalog = {
      listNamespaces: (parent, options) =>
        catalog.listNamespaces(parent, undefined, options),
      listTables: (namespace, options) =>
        catalog.listTables(namespace, options),
      append: (identifier, rows, options) =>
        catalog.append(identifier, rows, options),
      async loadTable(identifier, options) {
        const loaded = await catalog.loadTable(identifier, options);
        return {
          schema: loaded.schema,
          metadata: loaded.metadata,
          metadataLocation: loaded.metadataLocation,
          async *scanColumns({ columns, signal }) {
            yield* loaded.scanColumns({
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
  },
}];
