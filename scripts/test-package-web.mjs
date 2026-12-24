import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { build } from 'esbuild';
import { chromium, firefox, webkit } from 'playwright-core';
import workerd from 'workerd';
import { serveRestFixture } from './test-package-rest-fixture.mjs';
import { runRuntimeChecks } from './runtime-checks.mjs';

const fixture = new URL('../test/package-runtime/query.mjs', import.meta.url);
const expected = {
  rows: [['9007199254740993', '12.50'], ['9007199254740994', '0.75']],
  total: '13.25',
  profiledRows: '2',
  regex: [true, true, 'ref-X7'],
  denied: 'ACCESS_DENIED',
};

async function buildConsumer(consumer, source = fixture, conditions = []) {
  const result = await build({
    absWorkingDir: consumer,
    stdin: {
      contents: await readFile(source, 'utf8'),
      resolveDir: consumer,
      sourcefile: 'query.mjs',
    },
    bundle: true,
    conditions,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    metafile: true,
    write: false,
  });
  const inputs = Object.keys(result.metafile.inputs);
  assert.ok(inputs.includes('node_modules/iceberg-sql/dist/index.js'));
  if (source === fixture) {
    assert.ok(inputs.every((path) =>
      path === 'query.mjs' ||
      path.startsWith('node_modules/iceberg-sql/dist/') ||
      path.startsWith('node_modules/spark-typescript/dist/execution/') ||
      path.startsWith('node_modules/@noble/hashes/')
    ));
  } else {
    const runtime = conditions.includes('workerd') ? 'worker' : 'web';
    assert.ok(
      inputs.includes(
        `node_modules/iceberg-typescript/dist/${runtime}/rest.js`,
      ),
    );
  }
  return result.outputFiles[0].text;
}

async function checkBrowser(type, origin, result) {
  const browser = await type.launch();
  try {
    const page = await browser.newPage();
    page.on('pageerror', (error) => console.error(type.name(), error));
    await page.goto(origin);
    await page.waitForFunction(() => 'icebergPackageResult' in globalThis);
    assert.deepEqual(
      await page.evaluate(() => globalThis.icebergPackageResult),
      result,
    );
    const version = browser.version();
    console.log(`Verified packaged SQL in ${type.name()} ${version}.`);
  } finally {
    await browser.close();
  }
}

async function checkBrowsers(script, {
  result = expected, args = [], types = [chromium, firefox, webkit],
} = {}) {
  const routes = new Map([
    ['/', ['text/html', '<script type="module" src="/page.js"></script>']],
    ['/page.js', ['text/javascript',
      'import { exercisePackage } from "./query.js"; ' +
      'globalThis.icebergPackageResult = exercisePackage(...' +
      JSON.stringify(args) + ');']],
    ['/query.js', ['text/javascript', script]],
  ]);
  const server = createServer(({ url }, response) => {
    const route = routes.get(url);
    if (!route) {
      response.writeHead(404).end();
      return;
    }
    const [contentType, body] = route;
    response.writeHead(200, {
      'Content-Type': contentType,
      'Content-Security-Policy': args.length
        ? `default-src 'self'; connect-src ${new URL(args[0]).origin}`
        : "default-src 'self'",
    }).end(body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    await runRuntimeChecks(types.map((type) => ({
      name: type.name(),
      run: () => checkBrowser(type, origin, result),
    })));
  } finally {
    const closed = once(server, 'close');
    server.close();
    await closed;
  }
}

async function checkWorker(consumer, script, {
  result = expected, args = [],
} = {}) {
  await Promise.all([
    writeFile(join(consumer, 'sql.mjs'), script),
    writeFile(join(consumer, 'worker.mjs'), `
      import { exercisePackage } from './sql.mjs';
      export default {
        async test() {
          const actual = await exercisePackage(...${JSON.stringify(args)});
          const expected = ${JSON.stringify(result)};
          if (JSON.stringify(actual) !== JSON.stringify(expected)) {
            throw new Error('Unexpected SQL result: ' + JSON.stringify(actual));
          }
        },
      };
    `),
    writeFile(join(consumer, 'worker.capnp'), `
      using Workerd = import "/workerd/workerd.capnp";
      const config :Workerd.Config = (
        services = [(
          name = "iceberg-sql",
          worker = (
            ${args.length ? 'globalOutbound = "fixtureNetwork",' : ''}
            compatibilityDate = "${workerd.compatibilityDate}",
            modules = [
              (name = "worker.mjs", esModule = embed "worker.mjs"),
              (name = "sql.mjs", esModule = embed "sql.mjs"),
            ],
          ),
        )${args.length
          ? ', (name = "fixtureNetwork", network = (allow = ["127.0.0.1/32"]))'
          : ''}],
      );
    `),
  ]);
  const command = ['test', 'worker.capnp', 'iceberg-sql'];
  const worker = spawn(workerd.default, command, {
    cwd: consumer,
    stdio: 'inherit',
  });
  const [code] = await once(worker, 'exit');
  assert.equal(code, 0, 'workerd test failed');
  console.log(`Verified packaged SQL in workerd ${workerd.version}.`);
}

export async function testWebPackage(consumer, {
  browsers = ['chromium', 'firefox', 'webkit'],
} = {}) {
  const availableBrowsers = new Map([
    ['chromium', chromium],
    ['firefox', firefox],
    ['webkit', webkit],
  ]);
  assert.ok(browsers.length, 'Select at least one browser');
  const types = browsers.map((name) => {
    const type = availableBrowsers.get(name);
    assert.ok(type, 'Unsupported browser: ' + name);
    return type;
  });
  const script = await buildConsumer(consumer);
  await runRuntimeChecks([
    { name: 'Browsers', run: () => checkBrowsers(script, { types }) },
    { name: 'Workerd', run: () => checkWorker(consumer, script) },
  ]);
}

export async function testWebRestPackage(consumer) {
  const fixture = await serveRestFixture(consumer);
  try {
    const source = new URL('../test/package-runtime/rest.mjs', import.meta.url);
    const [browser, worker] = await Promise.all([
      buildConsumer(consumer, source),
      buildConsumer(consumer, source, ['workerd']),
    ]);
    const args = [fixture.origin, fixture.warehouse, fixture.snapshot];
    const result = { historical: ['1'], current: ['1', '2'] };
    await runRuntimeChecks([
      {
        name: 'Chromium REST',
        run: () => checkBrowsers(browser, { args, result, types: [chromium] }),
      },
      {
        name: 'Workerd REST',
        run: () => checkWorker(consumer, worker, { args, result }),
      },
    ]);
    console.log('Verified packaged Iceberg REST snapshot reads.');
  } finally {
    fixture.close();
  }
}
