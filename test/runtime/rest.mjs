import { createHttpFileIO } from 'iceberg-typescript';
import { RestCatalog } from 'iceberg-typescript/rest';
import { icebergRestCatalog, SqlSession } from 'iceberg-sql';

export async function exercisePackage(origin, warehouse, snapshot) {
  const io = createHttpFileIO({
    resolve(path) {
      if (!path.startsWith(warehouse)) {
        throw new Error('Unexpected fixture path ' + path);
      }
      return new URL('objects/' + path.slice(warehouse.length), origin);
    },
  });
  const catalog = await RestCatalog.connect(origin, { fileIO: () => io });
  const sql = new SqlSession().attachCatalog(
    'lake', icebergRestCatalog(catalog), ['app'],
  );
  const historical = await sql.query(
    'SELECT id FROM lake.app.events VERSION AS OF $1 ORDER BY id',
    { parameters: [BigInt(snapshot)] },
  );
  const current = await sql.query(
    'SELECT id FROM lake.app.events ORDER BY id',
  );
  return {
    historical: historical.rows.flat().map(String),
    current: current.rows.flat().map(String),
  };
}
