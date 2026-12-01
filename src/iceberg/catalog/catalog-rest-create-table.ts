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

interface TableAsCatalog {
  createTableAs?: SqlCatalog['createTableAs'];
  createTransaction?: TransactionCreator;
  createOrReplaceTableAs?: SqlCatalog['createOrReplaceTableAs'];
  createOrReplaceTransaction?: TransactionCreator;
}

export function tableAs(
  catalog: TableAsCatalog,
): SqlCatalog['createTableAs'] {
  if (!catalog.createTableAs && !catalog.createTransaction) {
    return;
  }
  return (id, definition, rows, options) => {
    if (catalog.createTableAs) {
      return catalog.createTableAs(id, definition, rows, options);
    }
    const createTransaction = requireValue(
      catalog.createTransaction,
      'Missing REST create transaction',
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

export function createOrReplaceTableAs(
  catalog: TableAsCatalog,
): SqlCatalog['createOrReplaceTableAs'] {
  if (!catalog.createOrReplaceTableAs && !catalog.createOrReplaceTransaction) {
    return;
  }
  return (id, definition, rows, options) => {
    if (catalog.createOrReplaceTableAs) {
      return catalog.createOrReplaceTableAs(id, definition, rows, options);
    }
    const transaction = requireValue(
      catalog.createOrReplaceTransaction,
      'Missing REST create-or-replace transaction',
    );
    return transaction.call(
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
