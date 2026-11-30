import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile, readdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

async function serve(handler) {
  const server = createServer((request, response) => {
    handler(request, response).catch((error) => {
      console.error(request.method, request.url, error);
      response.writeHead(500).end(String(error));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

const clientModules = [
  'page.mjs', 'model.mjs', 'digest.mjs', 'reader-cases.mjs', 'sql-cases.mjs',
];

async function app(builds, remote) {
  const modules = new Map(await Promise.all(clientModules.map(async (file) =>
    ['/' + file, await readFile(new URL(file, import.meta.url))])));
  return serve(async (request, response) => {
    const pathname = new URL(request.url, 'http://localhost').pathname;
    if (pathname === '/') {
      return response.writeHead(200, {
        'Content-Type': 'text/html',
        'Content-Security-Policy': "default-src 'none'; script-src 'self'; " +
          `connect-src ${remote}`,
      }).end('<!doctype html><script type="module" src="/page.mjs"></script>');
    }
    const build = /^\/build\/(bundle|arrow|sql)\.js$/u.exec(pathname);
    let content = modules.get(pathname);
    if (build) {
      const arm = request.headers.cookie?.match(/(?:^|; )build=(\w+)/u)?.[1];
      content = builds.get(arm)?.get(build[1] + '.js');
    }
    if (content === undefined) {
      return response.writeHead(404).end();
    }
    return response.writeHead(200, {
      'Content-Type': 'text/javascript', 'Cache-Control': 'no-store',
    }).end(content);
  });
}

const tableRoute = /^\/v1\/namespaces\/shop\/tables\/([a-z_0-9]+)$/u;
const metadataRequirements = new Map([
  ['current-schema-id', 'current-schema-id'],
  ['default-spec-id', 'default-spec-id'],
  ['default-sort-order-id', 'default-sort-order-id'],
  ['last-assigned-field-id', 'last-column-id'],
  ['last-assigned-partition-id', 'last-partition-id'],
]);

function commit(state, { requirements, updates }) {
  const metadata = state.metadata;
  for (const requirement of requirements) {
    if (requirement.type === 'assert-table-uuid') {
      assert.equal(requirement.uuid, metadata['table-uuid']);
    } else if (requirement.type === 'assert-ref-snapshot-id') {
      const id = metadata.refs[requirement.ref]?.['snapshot-id'] ?? null;
      assert.equal(String(requirement['snapshot-id']), String(id));
    } else {
      const field = requirement.type.slice('assert-'.length);
      const metadataField = metadataRequirements.get(field);
      assert(metadataField, `Unexpected requirement ${requirement.type}`);
      assert.equal(requirement[field], metadata[metadataField]);
    }
  }
  for (const update of updates) {
    if (update.action === 'add-snapshot') {
      const snapshot = update.snapshot;
      metadata.snapshots.push(snapshot);
      metadata['last-sequence-number'] = snapshot['sequence-number'];
      metadata['last-updated-ms'] = snapshot['timestamp-ms'];
      continue;
    }
    assert.equal(update.action, 'set-snapshot-ref');
    const snapshotId = update['snapshot-id'];
    assert.equal(update['ref-name'], 'main');
    assert.equal(update.type, 'branch');
    metadata['current-snapshot-id'] = snapshotId;
    metadata.refs.main = { type: 'branch', 'snapshot-id': snapshotId };
    metadata['snapshot-log'].push({
      'snapshot-id': snapshotId,
      'timestamp-ms': metadata['last-updated-ms'],
    });
  }
  state['metadata-location'] = `${metadata.location}/metadata/v` +
    metadata['last-sequence-number'];
}

async function loadObjects(directory, warehouse) {
  const files = await readdir(directory, {
    withFileTypes: true, recursive: true,
  });
  return new Map(await Promise.all(files.filter((item) => item.isFile())
    .map(async (file) => {
      const path = join(file.parentPath, file.name);
      const name = pathToFileURL(path).href.slice(warehouse.length);
      return ['/objects/' + name, await readFile(path)];
    })));
}

function sendObject(request, response, bytes, stats) {
  if (!bytes) {
    return response.writeHead(404).end();
  }
  const range = /^bytes=(\d+)-(\d+)$/u.exec(request.headers.range ?? '');
  if (range) {
    const start = Number(range[1]);
    const end = Number(range[2]);
    if (start > end || end >= bytes.length) {
      return response.writeHead(416).end();
    }
    const length = end - start + 1;
    stats.ranges++;
    stats.bytes += length;
    return response.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${bytes.length}`,
      'Content-Length': length,
    }).end(bytes.subarray(start, end + 1));
  }
  const send = request.method !== 'HEAD';
  stats.bytes += send ? bytes.length : 0;
  return response.writeHead(200, { 'Content-Length': bytes.length })
    .end(send ? bytes : undefined);
}

function counters() {
  return { requests: 0, catalog: 0, ranges: 0, bytes: 0, uploadBytes: 0 };
}

export async function createServers(builds, fixtures, directory, latencyMs) {
  const warehouse = pathToFileURL(directory + '/').href;
  const objects = await loadObjects(directory, warehouse);
  const drafts = new Map();
  let current = counters();
  let origin;
  const remote = await serve(async (request, response) => {
    const { method } = request;
    const pathname = new URL(request.url, 'http://localhost').pathname;
    const stats = current;
    stats.requests++;
    response.setHeader('Access-Control-Allow-Origin', origin);
    response.setHeader('Access-Control-Allow-Methods',
      'GET, HEAD, PUT, DELETE, POST');
    response.setHeader('Access-Control-Allow-Headers',
      'Content-Type, If-None-Match, Range, X-Client-Version, ' +
      'X-Iceberg-Access-Delegation');
    response.setHeader('Access-Control-Expose-Headers',
      'Content-Range, Content-Length, Content-Encoding');
    response.setHeader('Cache-Control', 'no-store');
    if (latencyMs > 0) {
      await setTimeout(latencyMs);
    }
    if (response.destroyed) {
      return;
    }
    if (method === 'OPTIONS') {
      return response.writeHead(204).end();
    }
    if (pathname.startsWith('/v1/')) {
      stats.catalog++;
      const name = tableRoute.exec(pathname)?.[1];
      const table = fixtures.tables.get(name);
      if (pathname !== '/v1/config' && !table) {
        return response.writeHead(404).end();
      }
      if (method === 'POST' && name?.startsWith('draft_')) {
        const body = Buffer.concat(await Array.fromAsync(request));
        stats.uploadBytes += body.length;
        commit(table, fixtures.parseIcebergJson(body.toString('utf8')));
      } else if (method !== 'GET') {
        return response.writeHead(405).end();
      }
      const json = fixtures.stringifyIcebergJson(table ?? {});
      stats.bytes += Buffer.byteLength(json);
      return response.writeHead(200, { 'Content-Type': 'application/json' })
        .end(json);
    }
    if (pathname.startsWith('/drafts/')) {
      if (method === 'PUT') {
        assert.equal(request.headers['if-none-match'], '*');
        if (drafts.has(pathname)) {
          return response.writeHead(412).end();
        }
        const bytes = Buffer.concat(await Array.fromAsync(request));
        stats.uploadBytes += bytes.length;
        drafts.set(pathname, bytes);
        return response.writeHead(201).end();
      }
      if (method === 'DELETE') {
        drafts.delete(pathname);
        return response.writeHead(204).end();
      }
    }
    if (method !== 'GET' && method !== 'HEAD') {
      return response.writeHead(405).end();
    }
    return sendObject(request, response, objects.get(pathname) ??
      drafts.get(pathname), stats);
  });
  let page;
  try {
    page = await app(builds, remote.origin);
    origin = page.origin;
  } catch (error) {
    remote.close();
    throw error;
  }
  return {
    ...page,
    remote: remote.origin,
    warehouse,
    startSample() {
      current = counters();
      return current;
    },
    clearDraft(name) {
      fixtures.tables.delete(name);
      for (const pathname of drafts.keys()) {
        if (pathname.startsWith(`/drafts/${name}/`)) {
          drafts.delete(pathname);
        }
      }
    },
    close() {
      page.close();
      remote.close();
    },
  };
}
