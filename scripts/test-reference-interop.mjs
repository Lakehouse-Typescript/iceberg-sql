import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const args = process.argv.slice(2);
// Accept the former leading checkout path.
if (!args[0]?.endsWith('.tgz') && args[1]?.endsWith('.tgz')) {
  args.shift();
}
const [upstreamArchive, sqlArchive, ...extra] = args;
if (
  !upstreamArchive?.endsWith('.tgz') ||
  (sqlArchive && !sqlArchive.endsWith('.tgz')) ||
  extra.length
) {
  throw new Error(
    'Usage: npm run test:interop:reference -- ' +
      '<iceberg-typescript.tgz> [iceberg-sql.tgz]',
  );
}

const run = promisify(execFile);
const fixture = fileURLToPath(
  new URL('../test/interoperability/', import.meta.url),
);
const jdk = (tool) => process.env.JAVA_HOME
  ? join(process.env.JAVA_HOME, 'bin', tool)
  : tool;

function waitForRest(server) {
  return new Promise((resolveUrl, reject) => {
    const lines = createInterface({ input: server.stdout });
    const timeout = setTimeout(() => {
      fail(new Error('The Java REST catalog did not start within 60 seconds'));
    }, 60_000);
    function onExit(code) {
      fail(new Error(`The Java REST catalog exited with code ${code}`));
    }
    function clean() {
      clearTimeout(timeout);
      server.removeListener('error', fail);
      server.removeListener('exit', onExit);
      lines.close();
    }
    function fail(error) {
      clean();
      reject(error);
    }
    server.once('error', fail);
    server.once('exit', onExit);
    lines.on('line', (line) => {
      const match = /^ready (\d+)$/.exec(line);
      if (match) {
        clean();
        resolveUrl(`http://127.0.0.1:${match[1]}`);
      }
    });
  });
}

const workspace = await mkdtemp(join(tmpdir(), 'iceberg-java-reference-'));
let server;
try {
  const dependencyFile = join(workspace, 'classpath.txt');
  const classes = join(workspace, 'classes');
  await mkdir(classes);
  await run('mvn', [
    '-q',
    '-f',
    join(fixture, 'pom.xml'),
    'dependency:build-classpath',
    `-Dmdep.outputFile=${dependencyFile}`,
  ]);
  const dependencies = (await readFile(dependencyFile, 'utf8')).trim();
  await run(jdk('javac'), [
    '-cp',
    dependencies,
    '-d',
    classes,
    join(fixture, 'IcebergRestFixture.java'),
    join(fixture, 'IcebergJavaExchange.java'),
  ]);

  const classpath = classes + delimiter + dependencies;
  server = spawn(jdk('java'), [
    '-cp', classpath, 'org.apache.iceberg.rest.IcebergRestFixture',
    join(workspace, 'warehouse'),
  ], { stdio: ['ignore', 'pipe', 'inherit'] });
  const env = {
    ...process.env,
    ICEBERG_REST_TEST_URL: await waitForRest(server),
    ICEBERG_INTEROP_JAVA_CLASSPATH: classpath,
  };
  delete env.ICEBERG_REST_TEST_TOKEN;
  const runner = fileURLToPath(
    new URL('./test-interop.mjs', import.meta.url),
  );
  const archives = sqlArchive
    ? [upstreamArchive, sqlArchive]
    : [upstreamArchive];
  const test = spawn(process.execPath, [runner, ...archives], {
    env,
    stdio: 'inherit',
  });
  const [code] = await once(test, 'exit');
  process.exitCode = code ?? 1;
} catch (error) {
  if (error?.stderr) {
    process.stderr.write(error.stderr);
  }
  throw error;
} finally {
  if (server?.pid && server.exitCode === null && server.signalCode === null) {
    const stopped = once(server, 'exit');
    server.kill();
    await stopped;
  }
  await rm(workspace, { recursive: true, force: true });
}
