# Package interoperability

[Project overview](../README.md) · [Quick start](../README.md#quickstart) · [Features](../FEATURES.md) · [Guide](../GUIDE.md)

Use Node.js 22.15.0 or later. Run these commands from a local copy of the
repository. `npm run test:package` builds the package file and installs it in
an empty project. The check verifies the license, documentation links,
TypeScript types, and README quickstart. It also runs 20 SQL queries and
compares the results with saved results from DuckDB 1.4.4. The full
[benchmark suite guide](
https://github.com/Lakehouse-Typescript/iceberg-sql/blob/main/docs/benchmarks.md
)
covers DuckDB 2.0. The npm package includes its user guides from `docs/`.

For an existing candidate, set `SQL_ARCHIVE` to its absolute path. For
interoperability checks, set `ICEBERG_ARCHIVE` to the absolute path of the
verified `iceberg-typescript` archive. Use the filenames from your build.

```sh
npm ci
npm run test:package
# To check an existing candidate instead, run the following command.
npm run test:package -- \
  "${SQL_ARCHIVE:?Set SQL_ARCHIVE to the verified archive path}"
```

On this page

- [Check browser and Workers builds](#verify-browser-and-workers-builds)
- [Check Iceberg interoperability](#verify-iceberg-interoperability)
- [Run the Apache Iceberg Java checks](#apache-iceberg-java-reference)
- [Download a release candidate archive](#download-a-release-candidate-archive)
- [Verify a release](#verify-a-release-candidate-in-github-actions)

## Verify browser and Workers builds

`test:runtime` first runs the package checks. It then bundles the installed
package in the same temporary project and runs it in Chromium, Firefox,
WebKit, and the local Cloudflare Workers runtime. Pass a tarball to check a
specific release candidate.

```sh
npm ci
npx --no-install playwright-core install chromium firefox webkit
npm run test:runtime
npm run test:runtime -- "$SQL_ARCHIVE"
```

On a new Linux machine, add `--with-deps` to the Playwright install command.
This installs the browser libraries used by CI.

## Verify Iceberg interoperability

Use a verified `iceberg-typescript` archive from its release build. The
`iceberg-sql` package declares `iceberg-typescript >=0.3.0`. The command
packs `iceberg-sql`, installs both packages in a clean project, and checks
their public types and runtime behavior through package imports. It also runs
the README example against a temporary Iceberg table. Pass a second archive
to check an existing `iceberg-sql` release candidate.

```sh
npm ci
npm run test:interop -- "$ICEBERG_ARCHIVE"
npm run test:interop -- "$ICEBERG_ARCHIVE" \
  "$SQL_ARCHIVE"
```

The suite checks that the SQL and TypeScript APIs can exchange Iceberg v1, v2,
and v3 tables. It covers these cases:

- Local tests preserve column IDs after schema changes, join current and older
  snapshots, compare exact SQL and TypeScript results, and read v2 and v3
  equality deletes.
- Catalog tests cover table partitions, `CREATE TABLE AS SELECT` (CTAS),
  `INSERT … SELECT`, `MERGE`, and appends through the Iceberg API that SQL can
  read. CTAS saves the table and its rows in one commit.
- Both local and catalog tests run recursive queries over Iceberg tables.
- A REST test writes a row through the Iceberg API while SQL saves a `MERGE`,
  then checks snapshot history.
- A local draft v4 test checks the public `SqlFile` type, v4 reads, and
  column-file updates.

The tests create local tables and SQLite data in temporary directories. To
run every catalog check, provide PostgreSQL and Iceberg REST test services
that allow table and namespace creation. The REST catalog can use a warehouse
on the same filesystem as the test process. If the REST service uses bearer
authentication, set `ICEBERG_REST_TEST_TOKEN`.

```sh
export ICEBERG_POSTGRES_TEST_URL=postgresql://localhost:5432/iceberg_test
export ICEBERG_REST_TEST_URL=http://localhost:8181
export ICEBERG_INTEROP_REQUIRE_CATALOGS=1
npm run test:interop -- "$ICEBERG_ARCHIVE"
```

In CI, set `ICEBERG_INTEROP_REQUIRE_CATALOGS=1` to require both test
services. For local work, provide either service URL to run its checks with
the local and SQLite checks.

## Apache Iceberg Java reference

With JDK 21 and Maven, run the reference checks using the Java REST test
catalog and its temporary warehouse. Java creates partitioned tables with
Avro and Parquet files, then reads snapshots created by SQL `MERGE`. It also
overwrites a table during a REST commit and checks the final history
independently of the TypeScript packages.

```sh
npm run test:interop:reference -- "$ICEBERG_ARCHIVE"
```

The reference command also runs the package exchange checks. Set
`ICEBERG_POSTGRES_TEST_URL` and `ICEBERG_INTEROP_REQUIRE_CATALOGS=1` to run
both catalog services. Pass a second archive to check an existing SQL
candidate. Set `ICEBERG_INTEROP_JAVA_TIMEOUT_MS` to change the 60-second limit
for each Java exchange command.

## Download a release candidate archive

Open the [CI workflow runs](
https://github.com/Lakehouse-Typescript/iceberg-sql/actions/workflows/ci.yml
) and choose a successful run that built the release candidate. Under
**Artifacts**, download and extract `iceberg-sql-candidate`. It contains the
package archive and the `SHA256SUMS` file.

```sh
sha256sum --check SHA256SUMS
npm install \
  "${SQL_ARCHIVE:?Set SQL_ARCHIVE to the verified archive path}"
```

## Verify a release candidate in GitHub Actions

Set the repository variable `ICEBERG_TYPESCRIPT_TARBALL_URL` to the HTTPS URL
of the upstream package archive. Set `ICEBERG_TYPESCRIPT_TARBALL_SHA256` to
its SHA-256 digest. CI checks the archive before installing it. Pull requests
and pushes run **Local Iceberg workflows** when both variables are set.
Standalone package and runtime checks also run on forks.

In the CI workflow, choose **Run workflow** and enable
**release_candidate**. A matching `v<version>` tag also starts this release
job. Branch and pull request runs include interoperability checks when the
upstream variables are set.

The job starts PostgreSQL from a container image pinned by its SHA-256 digest
and starts the Java REST catalog. It installs and checks the SQL package in a
clean project, then runs
the complete package checks, including Chromium and Workers snapshot reads.
The **iceberg-sql-candidate** artifact
contains the verified package archive and `SHA256SUMS`. Its
`UPSTREAM-SHA256SUMS` file records the hash of the Iceberg TypeScript package
used for the checks.

To publish the checked stable archive, download and extract the artifact.
Publish the matching Iceberg TypeScript version first.

```sh
sha256sum --check SHA256SUMS
npm publish --access public --tag latest \
  "${SQL_ARCHIVE:?Set SQL_ARCHIVE to the verified archive path}"
```
