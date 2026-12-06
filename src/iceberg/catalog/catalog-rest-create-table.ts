import type {
  AppendDraft,
  PublishedTable,
  SqlCatalog,
  SqlOperationOptions,
  SqlTableDefinition,
  SqlTableIdentifier,
} from './catalog.ts';
import { requireValue } from '../../shared/require-value.ts';

type TransactionCreator = (
  id: SqlTableIdentifier,
  definition: SqlTableDefinition,
  work: (transaction: AppendDraft) => Promise<void>,
  options?: SqlOperationOptions,
) => Promise<PublishedTable>;

type TableAsOperation = NonNullable<SqlCatalog['createTableAs']>;

interface TableAsCatalog {
  createTableAs?: SqlCatalog['createTableAs'];
  createTransaction?: TransactionCreator;
  createOrReplaceTableAs?: SqlCatalog['createOrReplaceTableAs'];
  createOrReplaceTransaction?: TransactionCreator;
}

export function tableAs(
  catalog: TableAsCatalog,
): SqlCatalog['createTableAs'] {
  return tableAsOperation(
    catalog,
    () => catalog.createTableAs,
    () => catalog.createTransaction,
    'Missing REST create transaction',
  );
}

export function createOrReplaceTableAs(
  catalog: TableAsCatalog,
): SqlCatalog['createOrReplaceTableAs'] {
  return tableAsOperation(
    catalog,
    () => catalog.createOrReplaceTableAs,
    () => catalog.createOrReplaceTransaction,
    'Missing REST create-or-replace transaction',
  );
}

function tableAsOperation(
  catalog: TableAsCatalog,
  direct: () => TableAsOperation | undefined,
  transaction: () => TransactionCreator | undefined,
  missingTransaction: string,
): TableAsOperation | undefined {
  if (!direct() && !transaction()) {
    return;
  }
  return (id, definition, rows, options) => {
    const directOperation = direct();
    if (directOperation) {
      return directOperation.call(catalog, id, definition, rows, options);
    }
    const createTransaction = requireValue(
      transaction(),
      missingTransaction,
    );
    return createTransaction.call(
      catalog,
      id,
      definition,
      async (tableTransaction) => {
        await tableTransaction.append(rows, options);
      },
      options,
    );
  };
}
