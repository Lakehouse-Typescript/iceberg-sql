import { decimalTypeMetadata } from 'spark-typescript/execution';
import { metadataScanTable } from './metadata-table-source.ts';
import type { IcebergMetadataTable } from './metadata-table-source.ts';
import {
  fieldsAtSnapshot,
  puffinDistinctValues,
  snapshotRowEstimate,
} from '../table-metadata.ts';
import {
  requireIcebergPredicate,
} from '../../table-source/scan-predicate.ts';
import {
  convertIcebergField,
  convertIcebergValue,
  icebergColumn,
  icebergDecimalVector,
} from './read-values.ts';
import { snapshotRangeTable } from './snapshot-range.ts';
import { icebergScanMetadataFields } from './scan-metadata-columns.ts';
import { SqlError } from '../../shared/errors.ts';
import { requireValue } from '../../shared/require-value.ts';
import {
  workingMemory,
} from '../../runtime/working-memory.ts';
import { memoryEstimateBytes } from '../../runtime/memory-estimates.ts';
import { scanEstimate } from './scan-policy.ts';
import type {
  SqlColumnBatch,
  CountRequest,
  EngineColumn,
  IcebergColumnBatch,
  IcebergColumn,
  IcebergField,
  IcebergFieldType,
  IcebergScanOptions,
  IcebergScanTable,
  IcebergSnapshotSelection,
  IcebergSourceOptions,
  ScanRequest,
  IcebergTableProvider,
  TableProviderOptimizationCapabilities,
  TableProviderWithCapabilities,
} from '../../table-source/source.ts';

export function partitionColumnSource(
  columns: readonly EngineColumn[],
  batches: ReturnType<IcebergScanTable['scanColumns']>,
): TableProviderWithCapabilities {
  const fields = columns.map(({ name, icebergFieldType, icebergType }) => {
    const type = icebergFieldType ?? icebergType;
    if (!type) {
      throw new SqlError('INTERNAL_ERROR', `Missing Iceberg type for ${name}`);
    }
    return { name, type };
  });
  const source = icebergSource({
    schema: { fields },
    scanColumns: () => batches,
  });
  return { ...source, columns };
}

export function icebergSourceFields(
  table: IcebergScanTable,
  fields?: readonly IcebergField[],
): readonly IcebergField[] {
  return requireValue(
    fields ?? table.schema?.fields,
    'Provide fields for an Iceberg table without a schema',
    'INVALID_ARGUMENT',
  );
}

function collectorProgram(): URL | undefined {
  const url = import.meta.url;
  if (typeof url !== 'string' || !url.startsWith('file:')) {
    return;
  }
  const name = url.endsWith('.ts')
    ? './column-partition-collect.ts'
    : './column-partition-collect.js';
  return new URL(name, url);
}

const partitionCollector = collectorProgram();

function estimatedFraction(
  predicate: ReturnType<typeof requireIcebergPredicate>,
  distinct: ReadonlyMap<string, number>,
): number {
  if ('predicates' in predicate) {
    const estimates = predicate.predicates.map((child) =>
      estimatedFraction(child, distinct),
    );
    return predicate.op === 'and'
      ? estimates.reduce((left, right) => left * right, 1)
      : Math.min(
          scanEstimate.maxSelectivity,
          estimates.reduce((left, right) => left + right, 0),
        );
  }
  const [column] = predicate.column;
  const ndv = column === undefined ? undefined : distinct.get(column);
  switch (predicate.op) {
    case 'eq':
      if (ndv === 0) {
        return 0;
      }
      return ndv === undefined
        ? scanEstimate.unknownEqualitySelectivity
        : 1 / ndv;
    case 'in':
      if (ndv === 0) {
        return 0;
      }
      return Math.min(
        scanEstimate.maxSelectivity,
        predicate.values.length /
          (ndv ?? scanEstimate.unknownInListDistinctValues),
      );
    case 'lt':
    case 'lte':
    case 'gt':
    case 'gte':
      return scanEstimate.rangePredicateSelectivity;
    case 'is-null':
      return scanEstimate.nullPredicateSelectivity;
    default:
      return scanEstimate.maxSelectivity;
  }
}

function decimalScalesFor(
  fields: readonly IcebergField[],
): ReadonlyMap<string, number> {
  const scales = new Map<string, number>();
  for (const { name, type } of fields) {
    const declared = typeof type === 'string'
      ? decimalTypeMetadata(type) : undefined;
    if (declared) {scales.set(name, declared.scale);}
  }
  return scales;
}

interface IcebergProjection {
  readonly snapshot: IcebergSnapshotSelection;
  readonly estimatedRows: number | undefined;
  readonly fieldTypes: ReadonlyMap<string, IcebergFieldType>;
  readonly distinct: ReadonlyMap<string, number>;
  readonly decimalScales: ReadonlyMap<string, number>;
}

/** Estimate retained SQL values for fixed-width Iceberg fields. */
function fixedColumnBytes(
  columns: readonly IcebergColumn[], rows: number | undefined,
): readonly (number | undefined)[] | undefined {
  if (rows === undefined || !Number.isSafeInteger(rows) || rows < 0) {return;}
  return columns.map(({ type }) => {
    if (!rows) {return 0;}
    let value: number;
    switch (type) {
      case 'boolean': value = 0; break;
      case 'integer':
      case 'double': value = memoryEstimateBytes.number; break;
      case 'bigint': value = memoryEstimateBytes.bigintBase + 8; break;
      case 'date': value = memoryEstimateBytes.container; break;
      default: return undefined;
    }
    return rows * (memoryEstimateBytes.valueSlot + value);
  });
}

function scanOptions(
  { columns: requested, where, signal }: ScanRequest,
  { snapshot, decimalScales }: IcebergProjection,
): Omit<IcebergScanOptions, 'where'> & {
  readonly where?: ReturnType<typeof requireIcebergPredicate>;
} {
  const columns = requested.map(({ name }) => name);
  const decimalRepresentation = columns.some((name) =>
    decimalScales.has(name),
  )
    ? 'coefficient'
    : undefined;
  return {
    ...snapshot,
    columns,
    ...(where && { where: requireIcebergPredicate(where) }),
    ...(signal && { signal }),
    ...(decimalRepresentation && { decimalRepresentation }),
  };
}

function countReader(
  table: IcebergScanTable,
  { snapshot }: IcebergProjection,
): TableProviderOptimizationCapabilities['countRows'] {
  const count = table.countRows?.bind(table);
  if (!count) {
    return;
  }
  return async function ({ where, signal, telemetry }: CountRequest) {
    const icebergWhere = where && requireIcebergPredicate(where);
    if (
      !workingMemory(signal) && where &&
      'predicates' in where &&
      table.exactColumnPredicates &&
      table.runLocalColumnPartitions &&
      partitionCollector
    ) {
      const options = {
        ...snapshot,
        columns: [],
        where: icebergWhere,
        signal,
      };
      const memory = workingMemory(signal)?.reserve('Count');
      try {
        const counts = await table.runLocalColumnPartitions<bigint>(
          options,
          partitionCollector,
          'count',
          telemetry,
        );
        if (counts) {
          memory?.adjust(
            memoryEstimateBytes.container +
              counts.length * memoryEstimateBytes.aggregateState,
          );
          return counts.reduce((sum, rows) => sum + rows, 0n);
        }
      } finally {
        memory?.release();
      }
    }
    return count(
      icebergWhere || signal || telemetry || Object.keys(snapshot).length
        ? { ...snapshot, where: icebergWhere, signal, ...telemetry }
        : undefined,
    );
  };
}

function collectBatches(
  table: IcebergScanTable,
  request: ScanRequest,
  options: ReturnType<typeof scanOptions>,
  { estimatedRows, distinct }: IcebergProjection,
): Promise<readonly IcebergColumnBatch[] | undefined> | undefined {
  const { columns, collectPartitions, telemetry } = request;
  const { where } = options;
  if (
    !collectPartitions ||
    !partitionCollector ||
    !table.runLocalColumnPartitions ||
    !where ||
    !estimatedRows ||
    columns.length > scanEstimate.maxCollectedColumns
  ) {
    return;
  }
  const cells = estimatedRows * Math.max(1, columns.length);
  const maximum = Math.min(
    scanEstimate.maxPartitionCollectionSelectivity,
    scanEstimate.maxPartitionCollectionCells / cells,
  );
  if (!(estimatedFraction(where, distinct) <= maximum)) {
    return;
  }
  return table.runLocalColumnPartitions<IcebergColumnBatch[] | undefined>(
    options,
    partitionCollector,
    undefined,
    telemetry,
  ).then((parts) => {
    if (
      parts?.every((part): part is IcebergColumnBatch[] => part !== undefined)
    ) {
      return parts.flat();
    }
  });
}

async function* scanTable(
  table: IcebergScanTable,
  { columns, where, signal, telemetry, collectPartitions }: ScanRequest,
  projection: IcebergProjection,
): AsyncGenerator<SqlColumnBatch, void, unknown> {
  const request = {
    columns,
    where,
    signal,
    telemetry,
    ...(collectPartitions && { collectPartitions }),
  };
  const settings = scanOptions(request, projection);
  const pending = collectBatches(table, request, settings, projection);
  const collected = pending && (await pending);
  for await (const batch of collected ??
    table.scanColumns(telemetry ? { ...settings, ...telemetry } : settings)) {
    signal?.throwIfAborted();
    yield {
      rowCount: batch.rowCount,
      vectors: columns.map(({ name, type }) => {
        const values = requireValue(
          batch.columns[name],
          `Iceberg scan omitted column ${name}`,
          'INVALID_RESPONSE',
        );
        const field = requireValue(
          projection.fieldTypes.get(name),
          `Unknown Iceberg field ${name}`,
        );
        if (typeof field !== 'string') {
          return {
            get: (row) => convertIcebergField(name, field, values[row]),
          };
        }
        if (type === 'decimal') {
          return icebergDecimalVector(
            name,
            values,
            projection.decimalScales.get(name),
          );
        }
        const nanoseconds = field.endsWith('_ns');
        return {
          get: (row) =>
            convertIcebergValue(name, type, values[row], nanoseconds, field),
        };
      }),
    };
  }
}

function metadataSource(
  table: IcebergScanTable,
  name: IcebergMetadataTable,
  selection?: IcebergSnapshotSelection,
): IcebergTableProvider | undefined {
  if (name !== 'properties' && !table.scanMetadata) {
    return;
  }
  const metadata = metadataScanTable(table, name, selection);
  if (!metadata) {
    return;
  }
  return {
    ...icebergSource(metadata),
    supportsPredicatePushdown: false,
    atSnapshot: (next) => requireValue(
      metadataSource(table, name, next), 'Missing metadata table',
    ),
  };
}

/**
 * Resolves `VERSION AS OF '<digits>'`: a snapshot ID when one exists,
 * otherwise a branch or tag of that name, as tags named like dates are.
 */
function namedVersion(
  table: IcebergScanTable,
  { versionName, ...selection }: IcebergSnapshotSelection,
): IcebergSnapshotSelection {
  if (versionName === undefined || selection.snapshotId === undefined) {
    return selection;
  }
  const metadata = table.metadata;
  const id = BigInt(selection.snapshotId);
  const known = metadata?.snapshots?.some((snapshot) =>
    BigInt(snapshot['snapshot-id']) === id) ?? true;
  if (known || metadata?.refs?.[versionName] === undefined) {
    return selection;
  }
  const { snapshotId: _unused, ...rest } = selection;
  return { ...rest, ref: versionName };
}

export function icebergSource(
  table: IcebergScanTable,
  options?: IcebergSourceOptions,
): IcebergTableProvider;
/**
 * @deprecated Pass the projection in the options object's `fields` property.
 */
export function icebergSource(
  table: IcebergScanTable,
  fields: readonly IcebergField[],
  options?: IcebergSourceOptions,
): IcebergTableProvider;
export function icebergSource(
  table: IcebergScanTable,
  optionsOrFields: IcebergSourceOptions | readonly IcebergField[] = {},
  legacyOptions: IcebergSourceOptions = {},
): IcebergTableProvider {
  const isProjection = (
    value: IcebergSourceOptions | readonly IcebergField[],
  ): value is readonly IcebergField[] => Array.isArray(value);
  const options: IcebergSourceOptions = isProjection(optionsOrFields)
    ? { ...legacyOptions, fields: optionsOrFields }
    : optionsOrFields;
  const {
    estimatedRows: explicitEstimate,
    fields: projection,
    ...snapshot
  } = options;
  const available = icebergSourceFields(table, projection);
  const tableFields =
    snapshot.snapshotId !== undefined ||
    snapshot.ref !== undefined ||
    snapshot.asOf !== undefined
      ? fieldsAtSnapshot(table, available, snapshot, projection !== undefined)
      : available;
  const tableFieldNames = new Set(tableFields.map(({ name }) => name));
  const metadataFields = icebergScanMetadataFields(table).filter(
    ({ name }) => !tableFieldNames.has(name),
  );
  const metadataFieldNames = new Set(metadataFields.map(({ name }) => name));
  const fields = [...tableFields, ...metadataFields];
  const estimatedRows =
    explicitEstimate ?? snapshotRowEstimate(table.metadata, snapshot);
  const puffinDistinct = puffinDistinctValues(
    table.metadata,
    tableFields,
    snapshot,
  );
  const columns = fields.map((field): IcebergColumn => {
    const column = icebergColumn(field);
    const distinctValues = field.id === undefined
      ? undefined
      : puffinDistinct.get(field.id);
    return {
      ...column,
      ...(distinctValues !== undefined && { distinctValues }),
      ...(metadataFieldNames.has(field.name) && { hidden: true }),
    };
  });
  const decimalCount = columns.filter(
    ({ type }) => type === 'decimal',
  ).length;
  const decimalScales = decimalCount
    ? decimalScalesFor(fields)
    : new Map<string, number>();
  const bound: IcebergProjection = {
    snapshot,
    estimatedRows,
    fieldTypes: new Map(fields.map(({ name, type }) => [name, type])),
    distinct: new Map(
      columns.flatMap(({ name, distinctValues }): [string, number][] =>
        distinctValues !== undefined ? [[name, distinctValues]] : [],
      ),
    ),
    decimalScales,
  };
  const countRows = countReader(table, bound);
  return {
    columns,
    estimatedRows,
    estimatedColumnBytes: fixedColumnBytes(columns, estimatedRows),
    supportsPredicatePushdown: true,
    exactColumnPredicates: table.exactColumnPredicates,
    exposesDecimalCoefficients:
      table.exactColumnPredicates === true &&
      decimalScales.size === decimalCount,
    ...(table.runLocalColumnPartitions && {
      runColumnPartitions<T>(
        request: ScanRequest,
        program: URL,
        input: unknown,
      ) {
        const runPartitions = requireValue(
          table.runLocalColumnPartitions,
          'Missing Iceberg column partition runner',
        ).bind(table);
        return runPartitions<T>(
          scanOptions(request, bound), program, input, request.telemetry,
        );
      },
    }),
    ...(countRows && { countRows }),
    atSnapshot(selection) {
      return icebergSource(table, {
        ...namedVersion(table, selection),
        fields: projection,
      });
    },
    ...((table.scanChanges || table.scanAppends) && {
      snapshotRange(kind, range) {
        const selected = snapshotRangeTable(table, tableFields, kind, range);
        const provider = icebergSource(selected.table, {
          fields: selected.fields,
        });
        return {
          ...provider,
          columns: provider.columns.filter(({ hidden }) => !hidden),
          supportsPredicatePushdown: false,
        };
      },
    }),
    ...((table.scanMetadata || table.metadata) && {
      metadataTable: (name: IcebergMetadataTable) =>
        metadataSource(table, name),
    }),
    scan: (request) => scanTable(table, request, bound),
  };
}
