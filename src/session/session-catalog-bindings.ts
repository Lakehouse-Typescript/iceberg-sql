import { SqlError } from '../shared/errors.ts';
import type {
  SqlCatalog,
  SqlTableIdentifier,
} from '../iceberg/catalog/catalog.ts';
import { identifierKey } from '../parser/identifiers.ts';
import { requireValue } from '../shared/require-value.ts';

export interface CatalogBinding {
  readonly catalog: SqlCatalog;
  readonly namespace: readonly string[];
  readonly name: string;
}

export type CatalogBindings = ReadonlyMap<string, CatalogBinding>;

export function catalogFor(
  catalogs: CatalogBindings,
  parts: string[],
): CatalogBinding {
  const [candidate] = parts;
  const explicit =
    candidate === undefined
      ? undefined
      : catalogs.get(identifierKey(candidate));
  const binding = explicit || catalogs.values().next().value;
  if (!binding) {
    throw new SqlError(
      'INVALID_OPERATION',
      'Attach an Iceberg catalog before using catalog SQL',
    );
  }
  if (explicit) {
    parts.shift();
  }
  return {
    catalog: binding.catalog,
    namespace: parts.length ? parts : binding.namespace,
    name: binding.name,
  };
}

export function tableIdentifier(
  catalogs: CatalogBindings,
  parts: string[],
): {
  catalog: SqlCatalog;
  id: SqlTableIdentifier;
  binding: CatalogBinding;
} {
  const name = requireValue(parts.pop(), 'Expected a table identifier');
  const binding = catalogFor(catalogs, parts);
  return {
    catalog: binding.catalog,
    id: { namespace: binding.namespace, name },
    binding,
  };
}
