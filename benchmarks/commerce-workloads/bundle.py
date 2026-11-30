"""Build the exact query and result bundle used by both SQL engines."""

import argparse
import hashlib
import json
import secrets
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path
from urllib.parse import unquote, urlparse

import duckdb
from random_workloads import generate, generate_additional, generate_challenge


WORKLOAD_GENERATOR_VERSION = 4
DEFAULT_WORKLOAD_COUNT = 100
ADDITIONAL_WORKLOAD_COUNT = 50
CHALLENGE_WORKLOAD_COUNT = 10


def encode(value):
    if isinstance(value, Decimal):
        return format(value, 'f')
    if isinstance(value, (date, datetime)):
        return value.isoformat()
    return value


def local_path(value):
    parsed = urlparse(value)
    if parsed.scheme not in ('', 'file') or parsed.netloc:
        raise ValueError(f'expected local Iceberg metadata: {value}')
    return Path(unquote(parsed.path) if parsed.scheme else value).resolve()


def reference_queries(database, seed, count):
    original_count = min(count, DEFAULT_WORKLOAD_COUNT)
    definitions = generate(database, seed, original_count)
    if count > DEFAULT_WORKLOAD_COUNT:
        additional_count = min(
            count - DEFAULT_WORKLOAD_COUNT,
            ADDITIONAL_WORKLOAD_COUNT,
        )
        definitions.extend(
            generate_additional(
                database,
                seed,
                additional_count,
                DEFAULT_WORKLOAD_COUNT,
                (sql for _, sql in definitions),
            ),
        )
    if count > DEFAULT_WORKLOAD_COUNT + ADDITIONAL_WORKLOAD_COUNT:
        challenge_count = (
            count - DEFAULT_WORKLOAD_COUNT - ADDITIONAL_WORKLOAD_COUNT
        )
        definitions.extend(
            generate_challenge(
                database,
                seed,
                challenge_count,
                DEFAULT_WORKLOAD_COUNT + ADDITIONAL_WORKLOAD_COUNT,
                (sql for _, sql in definitions),
            ),
        )
    workloads = []
    for name, sql in definitions:
        result = database.execute(sql)
        workloads.append({
            'name': name,
            'sql': sql,
            'columns': [
                {'name': column[0], 'type': str(column[1])}
                for column in result.description
            ],
            'rows': [
                [encode(value) for value in row]
                for row in result.fetchall()
            ],
        })
        print(f'{name}: {len(workloads[-1]["rows"])} reference rows')
    width = max(2, len(str(count)))
    expected = [f'{number:0{width}d}' for number in range(1, count + 1)]
    names = [workload['name'].split('-', 1)[0] for workload in workloads]
    if names != expected:
        raise ValueError(f'expected exactly {count} sequential workloads')
    return workloads


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path, nargs='?',
                        default=Path('.benchmark/commerce-ops-v1'))
    parser.add_argument('--output', type=Path)
    parser.add_argument('--query-seed', type=int)
    parser.add_argument('--workloads', type=int, default=DEFAULT_WORKLOAD_COUNT)
    args = parser.parse_args()
    maximum_workloads = (
        DEFAULT_WORKLOAD_COUNT + ADDITIONAL_WORKLOAD_COUNT +
        CHALLENGE_WORKLOAD_COUNT
    )
    if not 1 <= args.workloads <= maximum_workloads:
        parser.error(f'--workloads must be between 1 and {maximum_workloads}')
    directory = args.directory.resolve()
    query_seed = args.query_seed
    if query_seed is None:
        query_seed = secrets.randbelow(2**32)
    generated = json.loads((directory / 'fixture.json').read_text())
    iceberg = json.loads((directory / 'iceberg.json').read_text())
    for table in iceberg['tables']:
        metadata = local_path(table['metadataLocation'])
        table['metadataLocation'] = str(metadata)
        table['metadataSha256'] = hashlib.sha256(
            metadata.read_bytes()
        ).hexdigest()

    query_directory = directory / 'random-queries' / f'seed-{query_seed}'
    query_directory.mkdir(parents=True, exist_ok=True)
    with duckdb.connect(
        str(directory / 'reference.duckdb'), read_only=True
    ) as db:
        workloads = reference_queries(db, query_seed, args.workloads)
    for item in workloads:
        (query_directory / f'{item["name"]}.sql').write_text(item['sql'] + '\n')
    bundle = {
        'scale': iceberg['scale'],
        'seed': generated['seed'],
        'querySeed': query_seed,
        'workloadCount': args.workloads,
        'workloadGeneratorVersion': WORKLOAD_GENERATOR_VERSION,
        'generatorVersion': generated['generatorVersion'],
        'referenceVersion': duckdb.__version__,
        'tables': iceberg['tables'],
        'queries': workloads,
    }
    output = args.output or directory / 'bundle.json'
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(
        json.dumps(bundle, allow_nan=False, separators=(',', ':')) + '\n'
    )
    print(f'Wrote {len(workloads)} workloads to {output.resolve()}')


if __name__ == '__main__':
    main()
