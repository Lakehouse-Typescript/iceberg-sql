"""Generate a deterministic retail operations fixture from SQL."""

import argparse
import json
import shutil
from pathlib import Path

import duckdb


GENERATOR_VERSION = 3
DEFAULT_DIRECTORY = Path('.benchmark/commerce-ops-v1')
DEFAULT_SEED = 20261129
DEFAULT_ORDERS = 160_000
DEFAULT_CUSTOMERS = 24_000
DEFAULT_PRODUCTS = 2_400
DEFAULT_EVENTS = 640_000
DEFAULT_MOVEMENTS = 320_000
FACT_PARTITIONS = {
    'orders': 'order_date',
    'payments': 'payment_date',
    'shipments': 'ship_date',
    'returns': 'return_date',
    'inventory_movements': 'movement_date',
    'web_events': 'event_date',
    'support_tickets': 'created_date',
}


def quote(value):
    return "'" + str(value).replace("'", "''") + "'"


def month_starts():
    return [
        f'{year}-{month:02}-01'
        for year in range(2024, 2027)
        for month in range(1, 13 if year < 2026 else 4)
    ]


def month_after(value):
    year, month, _ = map(int, value.split('-'))
    year += month == 12
    month = 1 if month == 12 else month + 1
    return f'{year}-{month:02}-01'


def build_tables(db, seed, customers, products, orders, events, movements):
    sql = f"""
    CREATE TABLE warehouses AS
    SELECT warehouse_id,
           CASE warehouse_id % 6
             WHEN 0 THEN 'north' WHEN 1 THEN 'south' WHEN 2 THEN 'east'
             WHEN 3 THEN 'west' WHEN 4 THEN 'central' ELSE 'coastal'
           END AS region,
           CASE warehouse_id % 3
             WHEN 0 THEN 'regional' WHEN 1 THEN 'urban' ELSE 'cross_dock'
           END AS warehouse_type
    FROM range(1, 25) ids(warehouse_id);

    CREATE TABLE stores AS
    SELECT store_id,
           CASE (store_id * 7 + {seed}) % 6
             WHEN 0 THEN 'north' WHEN 1 THEN 'south' WHEN 2 THEN 'east'
             WHEN 3 THEN 'west' WHEN 4 THEN 'central' ELSE 'coastal'
           END AS region,
           CASE store_id % 3
             WHEN 0 THEN 'web' WHEN 1 THEN 'app' ELSE 'store'
           END AS sales_channel,
           ((store_id * 11 + {seed}) % 24) + 1 AS warehouse_id
    FROM range(1, 61) ids(store_id);

    CREATE TABLE promotions AS
    SELECT promotion_id,
           CASE promotion_id % 4
             WHEN 0 THEN 'seasonal' WHEN 1 THEN 'loyalty'
             WHEN 2 THEN 'clearance' ELSE 'launch'
           END AS promotion_type,
           CASE promotion_id % 3
             WHEN 0 THEN 'web' WHEN 1 THEN 'app' ELSE 'store'
           END AS sales_channel,
           CAST(
             (5 + (promotion_id * 7) % 26) / 100.0 AS DECIMAL(5,2)
           ) AS discount_rate,
           DATE '2024-01-01'
             + ((promotion_id * 41 + {seed}) % 700)::INTEGER AS starts_on,
           DATE '2024-01-01'
             + ((promotion_id * 41 + {seed}) % 700 + 45)::INTEGER AS ends_on
    FROM range(1, 49) ids(promotion_id);

    CREATE TABLE products AS
    SELECT product_id,
           CASE (product_id * 13 + {seed}) % 8
             WHEN 0 THEN 'apparel' WHEN 1 THEN 'home'
             WHEN 2 THEN 'outdoors' WHEN 3 THEN 'electronics'
             WHEN 4 THEN 'beauty' WHEN 5 THEN 'toys'
             WHEN 6 THEN 'kitchen' ELSE 'sports'
           END AS category,
           CASE product_id % 5
             WHEN 0 THEN 'essentials' WHEN 1 THEN 'premium'
             WHEN 2 THEN 'seasonal' WHEN 3 THEN 'accessories' ELSE 'core'
           END AS subcategory,
           'brand_' || CAST(product_id % 40 AS VARCHAR) AS brand,
           CAST(
             8 + (product_id * 17) % 900 / 10.0 AS DECIMAL(12,2)
           ) AS unit_cost,
           CAST(
             ROUND(
               (8 + (product_id * 17) % 900 / 10.0) *
               (1.2 + (product_id * 11) % 45 / 100.0), 2
             ) AS DECIMAL(12,2)
           ) AS list_price,
           DATE '2024-01-01'
             + ((product_id * 23 + {seed}) % 730)::INTEGER AS launch_date,
           product_id % 19 <> 0 AS active
    FROM range(1, {products + 1}) ids(product_id);

    CREATE TABLE customers AS
    SELECT customer_id,
           CASE (customer_id * 17 + {seed}) % 6
             WHEN 0 THEN 'north' WHEN 1 THEN 'south' WHEN 2 THEN 'east'
             WHEN 3 THEN 'west' WHEN 4 THEN 'central' ELSE 'coastal'
           END AS region,
           CASE customer_id % 5
             WHEN 0 THEN 'value' WHEN 1 THEN 'family'
             WHEN 2 THEN 'professional' WHEN 3 THEN 'enthusiast'
             ELSE 'small_business'
           END AS customer_segment,
           CASE customer_id % 4
             WHEN 0 THEN 'silver' WHEN 1 THEN 'gold' WHEN 2 THEN 'platinum'
             ELSE 'standard'
           END AS loyalty_tier,
           DATE '2022-01-01'
             + ((customer_id * 29 + {seed}) % 730)::INTEGER AS signup_date
    FROM range(1, {customers + 1}) ids(customer_id);

    CREATE TABLE orders AS
    SELECT order_id,
           CASE WHEN order_id % 5 <> 0
                THEN ((order_id * 97 + {seed}) % ({customers} // 5)) + 1
                ELSE ((order_id * 97 + {seed}) % {customers}) + 1
           END AS customer_id,
           s.store_id,
           CASE WHEN order_id % 5 = 0 THEN NULL
                ELSE ((order_id * 19 + {seed}) % 48) + 1 END AS promotion_id,
           DATE '2024-01-01'
             + ((order_id * 37 + {seed}) % 730)::INTEGER AS order_date,
           CASE WHEN order_id % 101 < 5 THEN 'cancelled'
                WHEN order_id % 101 < 17 THEN 'processing'
                WHEN order_id % 101 < 29 THEN 'shipped'
                ELSE 'delivered' END AS order_status,
           s.sales_channel,
           s.warehouse_id
    FROM range(1, {orders + 1}) ids(order_id)
    JOIN stores s
      ON s.store_id = ((order_id * 23 + {seed}) % 60) + 1;

    CREATE TABLE order_items AS
    SELECT o.order_id,
           lines.line_number,
           ((o.order_id * 37 + lines.line_number * 83 + {seed})
             % {products}) + 1 AS product_id,
           1 + (o.order_id * 17 + lines.line_number * 3) % 5 AS quantity,
           p.list_price AS unit_price,
           CAST(
             ROUND(
               (1 + (o.order_id * 17 + lines.line_number * 3) % 5) *
               p.list_price * COALESCE(pr.discount_rate, 0), 2
             ) AS DECIMAL(12,2)
           ) AS discount_amount
    FROM orders o
    CROSS JOIN LATERAL range(
      1, 2 + (o.order_id * 13) % 4
    ) lines(line_number)
    JOIN products p
      ON p.product_id = ((o.order_id * 37 + lines.line_number * 83 + {seed})
        % {products}) + 1
    LEFT JOIN promotions pr ON pr.promotion_id = o.promotion_id;

    CREATE TABLE payments AS
    SELECT o.order_id AS payment_id,
           o.order_id,
           o.order_date
             + ((o.order_id * 7 + {seed}) % 4)::INTEGER AS payment_date,
           CASE o.order_id % 4
             WHEN 0 THEN 'card' WHEN 1 THEN 'wallet'
             WHEN 2 THEN 'bank_transfer'
             ELSE 'gift_card' END AS payment_method,
           'processor_' || CAST(o.order_id % 5 AS VARCHAR) AS processor,
           CASE WHEN o.order_id % 97 < 4 THEN 'failed'
                WHEN o.order_id % 89 = 0 THEN 'refunded'
                WHEN o.order_id % 53 = 0 THEN 'authorized'
                ELSE 'captured' END AS payment_status,
           CAST(
             SUM(i.quantity * i.unit_price - i.discount_amount)
             AS DECIMAL(14,2)
           ) AS amount
    FROM orders o
    JOIN order_items i ON i.order_id = o.order_id
    GROUP BY o.order_id, o.order_date;

    CREATE TABLE shipments AS
    SELECT o.order_id AS shipment_id,
           o.order_id,
           o.warehouse_id,
           'carrier_' || CAST(
             (o.order_id * 7 + {seed}) % 8 AS VARCHAR
           ) AS carrier,
           o.order_date + ((o.order_id * 3 + {seed}) % 4)::INTEGER AS ship_date,
           CASE WHEN o.order_status = 'delivered'
                THEN 3 + ((o.order_id * 11 + {seed}) % 7)::INTEGER
                  + CASE WHEN o.order_id % 19 = 0 THEN 4 ELSE 0 END
                  - ((o.order_id * 3 + {seed}) % 4)::INTEGER
                ELSE NULL END AS delivery_days,
           CASE WHEN o.order_status = 'delivered'
                THEN o.order_date + 3
                  + ((o.order_id * 11 + {seed}) % 7)::INTEGER
                  + CASE WHEN o.order_id % 19 = 0 THEN 4 ELSE 0 END
                ELSE NULL END AS delivery_date,
           o.order_date + 9 AS promised_date,
           CASE WHEN o.order_status = 'delivered' THEN 'delivered'
                ELSE 'in_transit' END AS shipment_status,
           CAST(
             3 + (o.order_id % 190) / 10.0 AS DECIMAL(8,2)
           ) AS shipping_cost
    FROM orders o
    WHERE o.order_status IN ('shipped', 'delivered');

    CREATE TABLE returns AS
    SELECT (i.order_id * 8 + i.line_number) AS return_id,
           i.order_id,
           i.line_number,
           o.order_date
             + (5 + (i.order_id * 7 + i.line_number * 13) % 45)::INTEGER
             AS return_date,
           o.order_date
             + (5 + (i.order_id * 7 + i.line_number * 13) % 45)::INTEGER
             + (2 + (i.order_id * 5 + i.line_number * 11) % 26)::INTEGER
             AS processed_date,
           2 + (i.order_id * 5 + i.line_number * 11) % 26 AS processing_days,
           CASE i.order_id % 5
             WHEN 0 THEN 'damaged' WHEN 1 THEN 'wrong_item'
             WHEN 2 THEN 'fit'
             WHEN 3 THEN 'late_delivery'
             ELSE 'changed_mind' END AS return_reason,
           1 + (i.quantity - 1)
             * ((i.order_id + i.line_number) % 2) AS quantity,
           CASE WHEN i.order_id % 7 = 0 THEN 'rejected'
                WHEN i.order_id % 5 = 0 THEN 'received'
                WHEN i.order_id % 3 = 0 THEN 'refunded'
                ELSE 'approved' END AS return_status,
           CAST(
             i.unit_price * i.quantity - i.discount_amount
             AS DECIMAL(12,2)
           ) AS refund_amount
    FROM order_items i
    JOIN orders o ON o.order_id = i.order_id
    WHERE (i.order_id * 17 + i.line_number * 31 + {seed}) % 19 = 0;

    CREATE TABLE inventory_movements AS
    SELECT movement_id,
           ((movement_id * 31 + {seed}) % {products}) + 1 AS product_id,
           ((movement_id * 17 + {seed}) % 24) + 1 AS warehouse_id,
           DATE '2024-01-01'
             + ((movement_id * 43 + {seed}) % 730)::INTEGER AS movement_date,
           CASE movement_id % 11
             WHEN 0 THEN 'receipt' WHEN 1 THEN 'return' WHEN 2 THEN 'adjustment'
             WHEN 3 THEN 'adjustment' ELSE 'sale' END AS movement_type,
           1 + (movement_id * 7 + {seed}) % 20 AS quantity,
           CAST(4 + (movement_id % 900) / 10.0 AS DECIMAL(12,2)) AS unit_cost
    FROM range(1, {movements + 1}) ids(movement_id);

    CREATE TABLE web_events AS
    SELECT event_id,
           ((event_id - 1) // 4) + 1 AS session_id,
           CASE WHEN ((event_id - 1) // 4) % 5 = 0 THEN NULL
                ELSE (((((event_id - 1) // 4) * 37 + {seed})
                  % {customers}) + 1)
           END AS customer_id,
           DATE '2024-01-01'
             + ((event_id * 29 + {seed}) % 730)::INTEGER AS event_date,
           CASE event_id % 4
             WHEN 0 THEN 'page_view' WHEN 1 THEN 'product_view'
             WHEN 2 THEN 'add_to_cart' ELSE 'purchase' END AS event_type,
           ((event_id * 13 + {seed}) % {products}) + 1 AS product_id,
           CASE ((event_id - 1) // 4) % 3
             WHEN 0 THEN 'web' WHEN 1 THEN 'app'
             ELSE 'store' END AS sales_channel,
           CASE WHEN event_id % 4 = 3
                THEN (((((event_id - 1) // 4) * 19 + {seed})
                  % {orders}) + 1)
                ELSE NULL END AS order_id,
           CASE WHEN event_id % 17 = 0 THEN NULL
                ELSE ((event_id * 23 + {seed}) % 16) + 1 END AS campaign_id
    FROM range(1, {events + 1}) ids(event_id);

    CREATE TABLE support_tickets AS
    SELECT o.order_id AS ticket_id,
           o.order_id,
           o.customer_id,
           o.order_date
             + (14 + (o.order_id * 13 + {seed}) % 35)::INTEGER AS created_date,
           (14 + (o.order_id * 13 + {seed}) % 35)
             - (3 + (o.order_id * 11 + {seed}) % 7
               + CASE WHEN o.order_id % 19 = 0 THEN 4 ELSE 0 END)
             AS days_after_delivery,
           CASE o.order_id % 5
             WHEN 0 THEN 'delivery' WHEN 1 THEN 'product_quality'
             WHEN 2 THEN 'billing' WHEN 3 THEN 'account' ELSE 'return'
           END AS ticket_category,
           CASE o.order_id % 3
             WHEN 0 THEN 'high' WHEN 1 THEN 'normal' ELSE 'low' END AS priority,
           CASE WHEN o.order_id % 13 = 0 THEN 'open'
                WHEN o.order_id % 7 = 0 THEN 'pending'
                ELSE 'resolved' END AS ticket_status,
           1 + (o.order_id * 19 + {seed}) % 168 AS resolution_hours
    FROM orders o
    WHERE o.order_id % 11 = 0;
    """
    db.execute(sql)


def columns_for(db, table):
    rows = db.execute(f'DESCRIBE {table}').fetchall()
    columns = [
        {'column_name': name, 'column_type': kind, 'null': nullable}
        for name, kind, nullable, *_ in rows
    ]
    numeric = [
        column['column_name'] for column in columns
        if column['column_type'] in ('BIGINT', 'INTEGER')
    ]
    if numeric:
        expression = ', '.join(
            f'approx_count_distinct({name}) AS {name}' for name in numeric
        )
        estimates = db.execute(
            f'SELECT {expression} FROM {table}'
        ).fetchone()
        for column, estimate in zip(numeric, estimates):
            for item in columns:
                if item['column_name'] == column:
                    item['distinctValues'] = estimate
                    break
    return columns


def create_files(db, directory, names):
    file_tables = []
    for name in names:
        columns = columns_for(db, name)
        count = db.execute(f'SELECT COUNT(*) FROM {name}').fetchone()[0]
        partition_column = FACT_PARTITIONS.get(name)
        groups = []
        if partition_column:
            for start in month_starts():
                end = month_after(start)
                rows = db.execute(
                    f'SELECT COUNT(*) FROM {name} '
                    f'WHERE {partition_column} >= DATE {quote(start)} '
                    f'AND {partition_column} < DATE {quote(end)}'
                ).fetchone()[0]
                if rows:
                    groups.append((start[:7], start, end, rows))
        else:
            groups.append((None, None, None, count))

        files = []
        file_directory = directory / 'parquet' / name
        file_directory.mkdir(parents=True, exist_ok=True)
        field_ids = ', '.join(
            f'{column["column_name"]}: {index + 1}'
            for index, column in enumerate(columns)
        )
        for month, start, end, rows in groups:
            suffix = f'-{month}' if month else ''
            path = file_directory / f'{name}{suffix}.parquet'
            source = f'SELECT * FROM {name}'
            if partition_column:
                source += (
                    f' WHERE {partition_column} >= DATE {quote(start)}'
                    f' AND {partition_column} < DATE {quote(end)}'
                )
            db.execute(
                f'COPY ({source}) TO {quote(path)} '
                f'(FORMAT PARQUET, FIELD_IDS {{{field_ids}}}, '
                'ROW_GROUP_SIZE 32768)'
            )
            files.append({
                'file': str(path.resolve()),
                'count': rows,
                **({'month': month} if month else {}),
            })
        if sum(file['count'] for file in files) != count:
            raise ValueError(f'{name}: generated Parquet counts do not add up')
        file_tables.append({
            'name': name,
            'count': count,
            'columns': columns,
            **(
                {'partitionColumn': partition_column}
                if partition_column else {}
            ),
            'files': files,
        })
        print(f'{name}: {count:,} rows in {len(files)} files')
    return file_tables


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--directory', type=Path, default=DEFAULT_DIRECTORY)
    parser.add_argument('--seed', type=int, default=DEFAULT_SEED)
    parser.add_argument('--orders', type=int, default=DEFAULT_ORDERS)
    parser.add_argument('--customers', type=int, default=DEFAULT_CUSTOMERS)
    parser.add_argument('--products', type=int, default=DEFAULT_PRODUCTS)
    parser.add_argument('--events', type=int, default=DEFAULT_EVENTS)
    parser.add_argument('--movements', type=int, default=DEFAULT_MOVEMENTS)
    parser.add_argument('--force', action='store_true')
    args = parser.parse_args()
    if min(
        args.orders, args.customers, args.products, args.events, args.movements
    ) < 1:
        parser.error('all row counts must be positive')
    directory = args.directory.resolve()
    directory.mkdir(parents=True, exist_ok=True)
    manifest = directory / 'fixture.json'
    config = {
        'generatorVersion': GENERATOR_VERSION,
        'seed': args.seed,
        'orders': args.orders,
        'customers': args.customers,
        'products': args.products,
        'events': args.events,
        'movements': args.movements,
    }
    if manifest.exists() and not args.force:
        previous = json.loads(manifest.read_text())
        if any(previous.get(key) != value for key, value in config.items()):
            parser.error(
                'fixture already exists with different parameters; use --force'
            )
        print(f'Using existing generated fixture at {directory}')
        return
    if any(directory.iterdir()) and not args.force:
        parser.error('output directory is not empty; use --force to replace it')
    if args.force and any(directory.iterdir()):
        shutil.rmtree(directory)
        directory.mkdir(parents=True)

    database_path = directory / 'reference.duckdb'
    with duckdb.connect(str(database_path)) as db:
        build_tables(
            db, args.seed, args.customers, args.products,
            args.orders, args.events, args.movements,
        )
        names = [
            'warehouses', 'stores', 'promotions', 'products', 'customers',
            'orders', 'order_items', 'payments', 'shipments', 'returns',
            'inventory_movements', 'web_events', 'support_tickets',
        ]
        tables = create_files(db, directory, names)
    manifest.write_text(json.dumps({
        **config,
        'scale': 1,
        'referenceVersion': duckdb.__version__,
        'tables': tables,
    }, indent=2) + '\n')
    print(f'Prepared generated commerce fixture at {directory}')


if __name__ == '__main__':
    main()
