import { once } from 'node:events';
import { readFile, readdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

function sendObject(request, response, bytes) {
  const range = /^bytes=(\d+)-(\d+)$/u.exec(request.headers.range ?? '');
  if (range) {
    const start = Number(range[1]);
    const end = Number(range[2]);
    if (start > end || end >= bytes.length) {
      response.writeHead(416).end();
      return;
    }
    response.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${bytes.length}`,
      'Content-Length': end - start + 1,
    }).end(bytes.subarray(start, end + 1));
    return;
  }
  response.writeHead(200, { 'Content-Length': bytes.length })
    .end(request.method === 'HEAD' ? undefined : bytes);
}

export async function serveRestFixture(consumer) {
  const require = createRequire(join(consumer, 'package.json'));
  const load = (name) => import(pathToFileURL(require.resolve(name)).href);
  const [{ LocalTable }, { stringifyIcebergJson }] = await Promise.all([
    load('iceberg-typescript/table'), load('iceberg-typescript'),
  ]);
  const directory = join(consumer, 'rest-warehouse');
  const table = await LocalTable.create(directory, {
    type: 'struct',
    'schema-id': 0,
    fields: [{ id: 1, name: 'id', type: 'long', required: true }],
  });
  const historical = await table.append([{ id: 1n }]);
  const current = await historical.append([{ id: 2n }]);
  const snapshot = String(historical.metadata['current-snapshot-id']);
  const warehouse = pathToFileURL(directory + '/').href;
  const metadata = stringifyIcebergJson({
    metadata: current.metadata,
    'metadata-location': current.metadataLocation,
  });
  const files = await readdir(directory, {
    withFileTypes: true, recursive: true,
  });
  const entries = files.filter((file) => file.isFile()).map(async (file) => {
    const path = join(file.parentPath, file.name);
    const href = pathToFileURL(path).href;
    const url = '/objects/' + href.slice(warehouse.length);
    return [url, await readFile(path)];
  });
  const objects = new Map(await Promise.all(entries));
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url, 'http://127.0.0.1');
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Access-Control-Allow-Methods', 'GET, HEAD');
    response.setHeader('Access-Control-Allow-Headers', '*');
    response.setHeader('Access-Control-Expose-Headers', 'Content-Range');
    if (request.method === 'OPTIONS') {
      response.writeHead(204).end();
    } else if (pathname === '/v1/config' ||
      pathname === '/v1/namespaces/app/tables/events'
    ) {
      response.writeHead(200, { 'Content-Type': 'application/json' })
        .end(pathname === '/v1/config' ? '{}' : metadata);
    } else {
      const bytes = objects.get(pathname);
      if (bytes) {
        sendObject(request, response, bytes);
      } else {
        response.writeHead(404).end();
      }
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    origin: `http://127.0.0.1:${server.address().port}/`,
    warehouse,
    snapshot,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
