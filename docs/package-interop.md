# Package interoperability

Use Node.js 22.15.0 or later. Run these checks in your local copy of the
repository. `test:package` builds a package archive and installs it in a
new project with no dependencies. It checks the license, the links in the
docs, and the public TypeScript types. It also runs the quickstart example.

It also runs 20 SQL queries on a small test dataset and compares the output
with saved DuckDB 1.4.4 results. The full [benchmark suite](benchmarks.md)
uses DuckDB 2.0. The installed package includes the Markdown guides in `docs/`.

```sh
npm ci
npm run test:package
npm run test:package -- /path/to/iceberg-sql-0.1.0-rc.1.tgz
```

On this page

- [Check browser and Workers builds](#verify-browser-and-workers-builds)
- [Check Iceberg interoperability](#verify-iceberg-interoperability)
- [Run the Apache Iceberg Java checks](#apache-iceberg-java-reference)
- [Verify a release](#verify-a-release-candidate-in-github-actions)

## Verify browser and Workers builds

`test:runtime` runs the package checks, then bundles the installed package
from the same temporary consumer and runs it in Chromium, Firefox, WebKit,
and a local Cloudflare Workers runtime. Pass a tarball to check a specific
release candidate.

```sh
npm ci
npx --no-install playwright-core install chromium firefox webkit
npm run test:runtime
npm run test:runtime -- /path/to/iceberg-sql-0.1.0-rc.1.tgz
```

On a fresh Linux runner, add `--with-deps` to the Playwright install command
to install the browser system libraries, as in CI.

## Verify Iceberg interoperability

Use a verified `iceberg-typescript` 0.1.0-rc.1 tarball from the upstream
release build. The interoperability command packs
`iceberg-sql`, installs both packages in a fresh project, and checks their
public declarations and runtime behavior through package imports. It also
runs the README example against a temporary Iceberg table. Pass a
second tarball to test an existing `iceberg-sql` release candidate.

```sh
npm ci
npm run test:interop -- /path/to/iceberg-typescript-0.1.0-rc.1.tgz
npm run test:interop -- /path/to/iceberg-typescript-0.1.0-rc.1.tgz \
  /path/to/iceberg-sql-0.1.0-rc.1.tgz
```

The suite exchanges tables between the SQL and TypeScript APIs across Iceberg
v1, v2, and v3. Local fixtures exercise field-ID preservation after schema
evolution, joins between current and historical snapshots, exact values, and
native equality deletes in v2 and v3. Catalog fixtures exercise atomic CTAS,
partition specs, `INSERT … SELECT`, `MERGE`, and native appends that become
visible to SQL. Both fixtures exercise recursive CTEs over Iceberg scans. The
REST conflict case commits a concurrent native update while SQL is publishing
a `MERGE` and checks the resulting snapshot history.

Local tables and SQLite run with temporary directories created by the test.
For the complete matrix, point the suite at dedicated PostgreSQL and Iceberg
REST fixtures that allow table and namespace creation. The REST catalog can
use a warehouse on the same filesystem as the test process. Set
`ICEBERG_REST_TEST_TOKEN` for a fixture that uses bearer authentication.

```sh
export ICEBERG_POSTGRES_TEST_URL=postgresql://localhost:5432/iceberg_test
export ICEBERG_REST_TEST_URL=http://localhost:8181
export ICEBERG_INTEROP_REQUIRE_CATALOGS=1
npm run test:interop -- /path/to/iceberg-typescript-0.1.0-rc.1.tgz
```

For a release candidate, set `ICEBERG_INTEROP_REQUIRE_CATALOGS=1` to require
both service fixtures. For local development, provide either URL to run that
catalog alongside the local and SQLite tests.

## Apache Iceberg Java reference

With JDK 21 and Maven, run the reference checks with the Java REST fixture and
its temporary local warehouse. Java seeds partitioned tables with both Avro
and Parquet files, then inspects the snapshots published by SQL `MERGE`.
A concurrent Java overwrite exercises the REST commit conflict and verifies
the final history independently from the two TypeScript packages.

```sh
npm run test:interop:reference -- /path/to/iceberg-typescript-0.1.0-rc.1.tgz
```

The reference command includes the package exchange tests.
Set `ICEBERG_POSTGRES_TEST_URL` and `ICEBERG_INTEROP_REQUIRE_CATALOGS=1` to run
the complete matrix. Pass a second tarball to verify an existing SQL candidate.
Set `ICEBERG_INTEROP_JAVA_TIMEOUT_MS` to adjust the 60-second timeout for each
Java exchange command.

## Verify a release candidate in GitHub Actions

Set the repository variables `ICEBERG_TYPESCRIPT_TARBALL_URL` to the upstream
release tarball's HTTPS URL and `ICEBERG_TYPESCRIPT_TARBALL_SHA256` to its
SHA-256 digest. CI verifies the upstream archive before installing it.
Pull requests and pushes run **Local Iceberg workflows** when both variables
are configured. Standalone package and runtime checks also run on forks.

In the CI workflow, select **Run workflow** and enable **release_candidate**.
A matching `v<version>` tag also requires this release job. Normal branch and
pull request runs with the upstream variables include the interoperability
matrix.
The job starts a digest-pinned PostgreSQL image and the Java REST catalog,
checks the SQL tarball in a fresh consumer, and runs the complete package
matrix, including Chromium and Workers snapshot reads, against that tarball.
The **iceberg-sql-candidate** artifact contains the verified tarball and
`SHA256SUMS` for review or distribution. Its
`UPSTREAM-SHA256SUMS` records the verified Iceberg TypeScript input.

To publish the verified archive as a public release candidate, download and
extract the artifact, then use the `next` distribution tag explicitly.

```sh
sha256sum --check SHA256SUMS
npm publish --access public --tag next ./iceberg-sql-0.1.0-rc.1.tgz
```
