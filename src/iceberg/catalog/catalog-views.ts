import { runWithAbortSignal } from '../../shared/abortable.ts';
import type { SqlCatalog } from './catalog.ts';

type CatalogViews = Pick<SqlCatalog, 'loadView' | 'createView'>;

export function abortableViews(catalog: CatalogViews): CatalogViews {
  const loadView = catalog.loadView?.bind(catalog);
  const createView = catalog.createView?.bind(catalog);
  return {
    ...(loadView && {
      loadView(id, options) {
        return runWithAbortSignal(
          options?.signal,
          () => loadView(id, options),
        );
      },
    }),
    ...(createView && {
      createView(id, definition, options) {
        return runWithAbortSignal(
          options?.signal,
          () => createView(id, definition, options),
        );
      },
    }),
  };
}
