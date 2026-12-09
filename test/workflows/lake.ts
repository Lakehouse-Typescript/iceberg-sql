import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  SqlSession,
  date,
  icebergSource,
  writableIcebergSource,
} from '../../src/index.ts';
import type {
  IcebergAppendTable,
  IcebergField,
  IcebergSourceOptions,
  QueryExecutionOptions,
  SqlRow,
} from '../../src/index.ts';

import type {
  IcebergRow,
} from '../../src/iceberg/write/writable-table-source.ts';
import type { SqlSchemaEdit } from '../../src/iceberg/write/table-command.ts';
import { isRecord } from '../helpers/fixture-values.ts';

type Row = Record<string, boolean | number | bigint | string | null>;
type SnapshotId = bigint | number;
type LakeField = IcebergField & { id: number; required: boolean };
interface Schema {
  type: 'struct';
  'schema-id': number;
  fields: LakeField[];
}

export interface LakeTable extends IcebergAppendTable {
  readonly metadataLocation: string;
  readonly schema: Schema;
  readonly metadata: {
    'current-snapshot-id'?: SnapshotId;
    snapshots: { 'snapshot-id': SnapshotId; 'timestamp-ms': number }[];
  };
  append(
    rows:
      | Iterable<IcebergRow, unknown, unknown>
      | AsyncIterable<IcebergRow, unknown, unknown>,
    options?: { signal?: AbortSignal | undefined },
  ): Promise<LakeTable>;
  deletePositions(
    positions: { path: string; position: number | bigint }[],
  ): Promise<LakeTable>;
  deleteEqual(
    fields: string[],
    rows: Iterable<Row, unknown, unknown>,
  ): Promise<LakeTable>;
  replacePartitions(
    rows:
      | Iterable<IcebergRow, unknown, unknown>
      | AsyncIterable<IcebergRow, unknown, unknown>,
    options?: { signal?: AbortSignal | undefined },
  ): Promise<LakeTable>;
  setRef(
    name: string,
    snapshotId: SnapshotId,
    type?: 'branch' | 'tag',
  ): Promise<LakeTable>;
  updateSchema(edit: SqlSchemaEdit): Promise<LakeTable>;
  scan(options?: {
    columns?: string[];
    where?: { op: 'eq'; column: string; value: Row[string] };
  }): AsyncIterable<Row, unknown, unknown>;
  scanMetadata(
    type: string,
  ): AsyncIterable<Record<string, unknown>, unknown, unknown>;
  countRows(): Promise<bigint>;
  compact(options?: {
    selection?: { rewriteAll?: boolean };
  }): Promise<LakeTable>;
}

interface CreateOptions {
  formatVersion?: 1 | 2 | 3 | 4;
  partitionSpec?: {
    'spec-id': number;
    fields: {
      'source-id': number;
      'field-id': number;
      name: string;
      transform: string;
    }[];
  };
}

interface LocalTableApi {
  create(
    path: string,
    schema: Schema,
    options?: CreateOptions,
  ): Promise<LakeTable>;
  open(path: string): Promise<LakeTable>;
}

export const tableModule = process.env.ICEBERG_TABLE_MODULE;
function isLocalTableApi(value: unknown): value is LocalTableApi {
  return (
    typeof value === 'function' &&
    'create' in value &&
    typeof value.create === 'function' &&
    'open' in value &&
    typeof value.open === 'function'
  );
}

const tableExports: unknown = await import(
  tableModule
    ? pathToFileURL(resolve(tableModule)).href
    : 'iceberg-typescript/table'
);
assert(isRecord(tableExports) && isLocalTableApi(tableExports.LocalTable));
const { LocalTable } = tableExports;

type Field = readonly [string, string, boolean?];
const orderFields: Field[] = [
  ['id', 'long'],
  ['buyer_id', 'long', false],
  ['sku', 'string'],
  ['day', 'date'],
  ['region', 'string'],
  ['status', 'string'],
  ['amount', 'decimal(20,2)'],
  ['discount', 'decimal(20,2)', false],
];

function order(
  id: number,
  buyer: number | null,
  sku: string,
  day: string,
  region: string,
  status: string,
  amount: string,
  discount: string | null = null,
): Row {
  return {
    id: BigInt(id),
    buyer_id: buyer === null ? null : BigInt(buyer),
    sku,
    day: date(day).day,
    region,
    status,
    amount,
    discount,
  };
}

export async function createLake() {
  const directory = await mkdtemp(join(tmpdir(), 'iceberg-sql-workflows-'));
  const path = (name: string) => join(directory, name);
  const open = (name: string) => LocalTable.open(path(name));
  const create = async (
    name: string,
    fields: readonly Field[],
    options: CreateOptions = {},
  ) => {
    const schema: Schema = {
      type: 'struct',
      'schema-id': 0,
      fields: fields.map(([name, type, required = true], i) => ({
        id: i + 1,
        name,
        type,
        required,
      })),
    };
    return LocalTable.create(path(name), schema, {
      formatVersion: 2,
      ...options,
    });
  };
  const close = () => rm(directory, { recursive: true, force: true });
  try {
    const orders = await (
      await create('orders', orderFields)
    ).append([
      order(101, 1, 'A', '2026-01-02', 'us', 'paid', '100.00', '10.00'),
      order(102, 2, 'B', '2026-01-02', 'eu', 'paid', '200.00'),
      order(103, 1, 'A', '2026-01-03', 'us', 'refunded', '100.00'),
      order(104, 3, 'X', '2026-01-04', 'us', 'paid', '50.00', '5.00'),
      order(105, null, 'C', '2026-01-05', 'eu', 'pending', '30.00'),
      order(106, 2, 'B', '2026-02-01', 'eu', 'paid', '80.00', '0.00'),
    ]);
    const latest = await orders.append([
      order(107, 1, 'A', '2026-02-02', 'us', 'paid', '170.00', '5.00'),
      order(108, 4, 'C', '2026-02-03', 'apac', 'paid', '300.00', '15.00'),
      order(109, 2, 'B', '2026-02-03', 'eu', 'cancelled', '10.00'),
    ]);
    const customers = await (
      await create('customers', [
        ['id', 'long'],
        ['display_name', 'string'],
        ['tier', 'string'],
        ['marketing', 'boolean'],
      ])
    ).append([
      { id: 1n, display_name: 'Alice', tier: 'pro', marketing: true },
      { id: 2n, display_name: 'Bob', tier: 'standard', marketing: false },
      { id: 3n, display_name: 'Chloé', tier: 'pro', marketing: true },
      { id: 4n, display_name: 'Davi', tier: 'standard', marketing: true },
      { id: 5n, display_name: 'Esta', tier: 'pro', marketing: false },
    ]);
    const products = await (
      await create('products', [
        ['sku', 'string'],
        ['category', 'string'],
      ])
    ).append([
      { sku: 'A', category: 'devices' },
      { sku: 'B', category: 'accessories' },
      { sku: 'C', category: 'devices' },
      { sku: 'D', category: 'accessories' },
    ]);
    const session = () =>
      register(
        register(
          register(new SqlSession(), 'orders', latest),
          'customers',
          customers,
        ),
        'products',
        products,
      );
    return {
      directory,
      path,
      open,
      create,
      close,
      baseline: orders,
      latest,
      customers,
      products,
      session,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export type Lake = Awaited<ReturnType<typeof createLake>>;

export interface Workflow {
  id: number;
  title: string;
  run(lake: Lake): Promise<void>;
}

export function snapshot(table: LakeTable): SnapshotId {
  const id = table.metadata['current-snapshot-id'];
  assert(
    id !== undefined && id !== -1 && id !== -1n,
    'Expected a committed snapshot',
  );
  return id;
}

export function register(
  db: SqlSession,
  name: string,
  table: LakeTable,
  options: IcebergSourceOptions = {},
): SqlSession {
  return db.register(name, icebergSource(table, options));
}

export function registerWritable(
  db: SqlSession,
  name: string,
  table: LakeTable,
): SqlSession {
  return db.register(name, writableIcebergSource(table));
}

export async function rows(
  db: SqlSession,
  sql: string,
  expected: readonly SqlRow[],
  options?: QueryExecutionOptions,
): Promise<void> {
  assert.deepEqual((await db.query(sql, options)).rows, expected);
}
