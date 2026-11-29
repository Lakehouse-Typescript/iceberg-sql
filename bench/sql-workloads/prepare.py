"""Prepare one set of SQL, pinned Iceberg locations, and DuckDB results."""

import argparse
import hashlib
import json
import random
import re
from datetime import date
from decimal import Decimal
from pathlib import Path
from urllib.parse import unquote, urlparse

import duckdb

SMOKE_DUCKDB_VERSION = '1.4.4'


def encode(value):
    if type(value) is int or isinstance(value, Decimal):
        return format(value, 'f') if isinstance(value, Decimal) else str(value)
    if isinstance(value, date):
        return value.isoformat()
    return value


def vary_workload(path, sql, rng):
    workload = path.stem[:2]
    dates = re.findall(r"DATE '(\d{4})-(\d{2})-01'", sql)
    if dates:
        months = [12 * int(year) + int(month) - 1 for year, month in dates]
        first = 12 * 1993
        last = 12 * 1997 + 11
        earliest = first - min(months)
        latest = last - max(months)
        if workload == '17':
            # This query names April and May in the result columns.
            shift = 12 * rng.randint(-(-earliest // 12), latest // 12)
        else:
            shift = rng.randint(earliest, latest)

        def shift_date(match):
            original = 12 * int(match[1]) + int(match[2]) - 1
            year, month = divmod(original + shift, 12)
            return f"DATE '{year:04}-{month + 1:02}-01'"

        sql = re.sub(r"DATE '(\d{4})-(\d{2})-01'", shift_date, sql)
    if workload == '03':
        return sql.replace('7000000', str(rng.randint(7_000_000, 9_000_000)))
    if workload == '04':
        keys = sorted(rng.sample(range(1, 375_000), 5))
        lookup = 'IN (' + ', '.join(str(key * 32) for key in keys) + ')'
        return re.sub(
            r'IN \([^)]*\)', lookup, sql, count=1,
        )
    if workload == '07':
        modes = ['AIR', 'FOB', 'MAIL', 'RAIL', 'REG AIR', 'SHIP', 'TRUCK']
        selected = sorted(rng.sample(modes, 3))
        selection = ', '.join(f"'{mode}'" for mode in selected)
        return sql.replace("'SHIP', 'RAIL', 'TRUCK'", selection)
    return sql


def reference_queries(database, prefix=None, seed=None):
    workloads = []
    rng = random.Random(seed) if seed is not None else None
    for path in sorted(Path(__file__).with_name('queries').glob('*.sql')):
        sql = path.read_text()
        if rng is not None:
            sql = vary_workload(path, sql, rng)
        query = {'name': path.stem}
        if prefix is None:
            query['sql'] = sql
        else:
            with_clause = re.match(r'\s*WITH\s+', sql, flags=re.IGNORECASE)
            if with_clause:
                sql = f'{prefix},\n{sql[with_clause.end():]}'
            else:
                sql = f'{prefix}\n{sql}'
        result = database.execute(sql)
        query['columns'] = [
            {'name': name, 'type': str(kind)}
            for name, kind, *_ in result.description
        ]
        query['rows'] = [
            [encode(value) for value in row] for row in result.fetchall()
        ]
        workloads.append(query)
        print(f"{path.stem} {len(query['rows'])} reference rows")
    if [query['name'][:2] for query in workloads] != [
        f'{i:02}' for i in range(1, 21)
    ]:
        raise ValueError('expected one workload for each ID from 01 to 20')
    return workloads


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        'fixture', type=Path, nargs='?',
        help='SF1 directory from tpch:prepare and tpch:register',
    )
    parser.add_argument('output', type=Path)
    parser.add_argument('--smoke', action='store_true')
    parser.add_argument(
        '--seed', type=int, help='randomize SF1 query parameters',
    )
    args = parser.parse_args()
    if args.smoke:
        if args.fixture is not None or args.seed is not None:
            parser.error('--smoke takes only the output path')
        if duckdb.__version__ != SMOKE_DUCKDB_VERSION:
            parser.error(f'--smoke requires DuckDB {SMOKE_DUCKDB_VERSION}')
        prefix = Path(__file__).with_name('smoke-fixture.sql').read_text()
        with duckdb.connect() as database:
            workloads = reference_queries(database, prefix.rstrip())
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps({
            'referenceVersion': duckdb.__version__,
            'queries': workloads,
        }, allow_nan=False, indent=2) + '\n')
        return
    if args.fixture is None:
        parser.error('provide a TPC-H fixture directory or use --smoke')

    fixture = json.loads((args.fixture / 'iceberg.json').read_text())
    if (
        fixture['scale'] != 1
        or len(fixture['tables']) != 8
        or fixture.get('workload') is not None
    ):
        parser.error('expected the registered eight-table TPC-H SF1 fixture')
    for table in fixture['tables']:
        location = urlparse(table['metadataLocation'])
        if location.scheme not in ('', 'file') or location.netloc:
            parser.error('expected local Iceberg metadata')
        path = Path(unquote(location.path)
                    if location.scheme else table['metadataLocation']).resolve()
        table['metadataLocation'] = str(path)
        table['metadataSha256'] = hashlib.sha256(
            path.read_bytes()).hexdigest()

    with duckdb.connect(
        str(args.fixture / 'reference.duckdb'), read_only=True
    ) as database:
        workloads = reference_queries(database, seed=args.seed)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps({
        'scale': fixture['scale'],
        'referenceVersion': duckdb.__version__,
        **({'seed': args.seed} if args.seed is not None else {}),
        'tables': fixture['tables'],
        'queries': workloads,
    }, allow_nan=False, separators=(',', ':')) + '\n')


if __name__ == '__main__':
    main()
