import { icebergSource } from './source.ts';
import type { IcebergField, IcebergScanTable, TableProvider } from './source.ts';
import { decimal, decimalAtScale, formatDecimal, isDate, isDecimal, sqlNumber } from './values.ts';
import type { SqlValue } from './values.ts';

type IcebergValue = null | boolean | string | number | bigint;
type IcebergRow = Record<string, IcebergValue>;

export interface IcebergAppendTable extends IcebergScanTable {
  readonly metadataLocation?: string;
  append(rows: AsyncIterable<IcebergRow>, options?: { signal?: AbortSignal }): Promise<IcebergAppendTable>;
}

function integer(value: SqlValue, bits: number): bigint {
  if (typeof value === 'number' && Number.isSafeInteger(value)) value = BigInt(value);
  if (typeof value !== 'bigint') throw new Error('Expected an exact integer');
  const limit = 1n << BigInt(bits - 1);
  if (value < -limit || value >= limit) throw new Error('Integer exceeds signed ' + bits + '-bit range');
  return value;
}

function writeValue(value: SqlValue, field: IcebergField): IcebergValue {
  if (value === null) {
    if (field.required) throw new Error('Required field cannot be NULL');
    return null;
  }
  const type = typeof field.type === 'string' ? field.type : field.type.type;
  if (type === 'int') return Number(integer(value, 32));
  if (type === 'long') return integer(value, 64);
  if (type === 'float' || type === 'double') return sqlNumber(value);
  if (type === 'date' && isDate(value)) return value.day;
  if (type === 'boolean' && typeof value === 'boolean') return value;
  if (type === 'string' && typeof value === 'string') return value;
  const match = /^decimal\((\d+)\s*,\s*(\d+)\)$/.exec(type);
  if (match) {
    const exact = isDecimal(value) ? value : decimal(integer(value, 128));
    return formatDecimal(decimalAtScale(exact, Number(match[1]), Number(match[2])));
  }
  throw new Error('Expected an Iceberg ' + type + ' value');
}

export function writableIcebergSource(
  table: IcebergAppendTable,
  fields: readonly IcebergField[],
  options: { readonly estimatedRows?: number } = {},
): TableProvider {
  const schema = icebergSource(table, fields).columns;
  const fieldsByName = new Map(fields.map((field) => [field.name, field]));
  let current = table;
  let estimatedRows = options.estimatedRows;
  let settled: Promise<void> = Promise.resolve();
  return {
    columns: schema,
    get estimatedRows() { return estimatedRows; },
    scan(request) { return icebergSource(current, fields).scan(request); },
    append({ columns, rows, signal }) {
      const write = settled.then(async () => {
        signal?.throwIfAborted();
        const selected = columns.map(({ name }) => {
          const field = fieldsByName.get(name);
          if (!field) throw new Error('Unknown Iceberg field: ' + name);
          return field;
        });
        let rowsWritten = 0n;
        async function* mappedRows(): AsyncGenerator<IcebergRow> {
          for await (const row of rows) {
            signal?.throwIfAborted();
            if (row.length !== selected.length) throw new Error('INSERT values differ from the target column count');
            const entries = selected.map((field, index) => {
              try {
                return [field.name, writeValue(row[index], field)] as const;
              } catch (error) {
                throw new Error('INSERT field ' + field.name + ' at row ' + (rowsWritten + 1n) + ': ' +
                  (error instanceof Error ? error.message : String(error)), { cause: error });
              }
            });
            rowsWritten++;
            yield Object.fromEntries(entries);
          }
        }
        current = await current.append(mappedRows(), { signal });
        if (estimatedRows !== undefined) estimatedRows += Number(rowsWritten);
        return { rowsWritten, metadataLocation: current.metadataLocation };
      });
      settled = write.then(() => undefined, () => undefined);
      return write;
    },
  };
}
