import type { SqlCatalog } from './catalog.ts';

type CatalogListingMethods = Pick<
  SqlCatalog,
  'listNamespaces' | 'iterateNamespaces' | 'listTables' | 'iterateTables'
>;

export function catalogListings(
  catalog: CatalogListingMethods,
): CatalogListingMethods {
  const iterateNamespaces = catalog.iterateNamespaces?.bind(catalog);
  const iterateTables = catalog.iterateTables?.bind(catalog);
  return {
    listNamespaces: (parent, options) =>
      iterateNamespaces
        ? iterateNamespaces(parent, options)
        : catalog.listNamespaces(parent, options),
    ...(iterateNamespaces && {
      iterateNamespaces: (parent, options) =>
        iterateNamespaces(parent, options),
    }),
    listTables: (namespace, options) =>
      iterateTables
        ? iterateTables(namespace, options)
        : catalog.listTables(namespace, options),
    ...(iterateTables && {
      iterateTables: (namespace, options) =>
        iterateTables(namespace, options),
    }),
  };
}
