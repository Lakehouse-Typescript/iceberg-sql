"""Generate seeded, schema-aware commerce analytics workloads."""

from datetime import date, timedelta
from random import Random


def quote(value):
    return "'" + str(value).replace("'", "''") + "'"


def literal(value):
    if isinstance(value, date):
        return f"DATE '{value.isoformat()}'"
    return quote(value) if isinstance(value, str) else str(value)


def domains(database):
    cache = {}

    def values(table, column):
        key = table, column
        if key not in cache:
            cache[key] = [
                row[0]
                for row in database.execute(
                    f'SELECT DISTINCT "{column}" FROM "{table}" '
                    f'WHERE "{column}" IS NOT NULL ORDER BY "{column}"'
                ).fetchall()
            ]
        return cache[key]

    return values


def date_filter(database, table, column, reference, random, width=None):
    start, last = database.execute(
        f'SELECT MIN("{column}"), MAX("{column}") FROM "{table}"'
    ).fetchone()
    days = (last - start).days
    width = width or random.randint(30, 180)
    width = min(width, max(days, 1))
    latest_start = last - timedelta(days=width - 1)
    available = max(0, (latest_start - start).days)
    begin = start + timedelta(days=random.randint(0, available))
    end = min(last + timedelta(days=1), begin + timedelta(days=width))
    return (
        f'{reference}.{column} >= DATE \'{begin.isoformat()}\' AND '
        f'{reference}.{column} < DATE \'{end.isoformat()}\''
    )


def category_filter(values, table, column, reference, random):
    choices = values(table, column)
    return f'{reference}.{column} = {literal(random.choice(choices))}'


SINGLE_TABLES = [
    {
        'table': 'orders', 'alias': 'o', 'date': 'order_date',
        'group': ['sales_channel', 'order_status', 'warehouse_id'],
        'filter': 'order_status', 'entity': 'order_id',
    },
    {
        'table': 'payments', 'alias': 'p', 'date': 'payment_date',
        'group': ['payment_method', 'payment_status', 'processor'],
        'filter': 'payment_status', 'entity': 'order_id',
        'measure': 'amount',
    },
    {
        'table': 'shipments', 'alias': 's', 'date': 'ship_date',
        'group': ['carrier', 'shipment_status', 'warehouse_id'],
        'filter': 'shipment_status', 'entity': 'order_id',
        'measure': 'shipping_cost',
    },
    {
        'table': 'returns', 'alias': 'r', 'date': 'return_date',
        'group': ['return_reason', 'return_status', 'line_number'],
        'filter': 'return_status', 'entity': 'order_id',
        'measure': 'refund_amount',
    },
    {
        'table': 'inventory_movements', 'alias': 'm', 'date': 'movement_date',
        'group': ['movement_type', 'warehouse_id', 'product_id'],
        'filter': 'movement_type', 'entity': 'movement_id',
        'measure': 'quantity * unit_cost',
    },
    {
        'table': 'web_events', 'alias': 'e', 'date': 'event_date',
        'group': ['event_type', 'sales_channel', 'campaign_id'],
        'filter': 'event_type', 'entity': 'session_id',
    },
    {
        'table': 'support_tickets', 'alias': 't', 'date': 'created_date',
        'group': ['ticket_category', 'priority', 'ticket_status'],
        'filter': 'ticket_status', 'entity': 'order_id',
        'measure': 'resolution_hours',
    },
]

JOIN_TWO = [
    {
        'from': 'orders o JOIN order_items i ON i.order_id = o.order_id',
        'date_table': 'orders', 'date': 'order_date', 'date_alias': 'o',
        'filter_table': 'orders', 'filter': 'order_status', 'filter_alias': 'o',
        'groups': ['o.sales_channel', 'i.product_id'],
        'entity': 'o.order_id',
        'measures': ['i.quantity * i.unit_price - i.discount_amount'],
    },
    {
        'from': 'payments p JOIN orders o ON o.order_id = p.order_id',
        'date_table': 'payments', 'date': 'payment_date', 'date_alias': 'p',
        'filter_table': 'payments', 'filter': 'payment_status',
        'filter_alias': 'p', 'groups': ['p.payment_method', 'o.sales_channel'],
        'entity': 'p.payment_id', 'measures': ['p.amount'],
    },
    {
        'from': 'shipments s JOIN warehouses w '
                'ON w.warehouse_id = s.warehouse_id',
        'date_table': 'shipments', 'date': 'ship_date', 'date_alias': 's',
        'filter_table': 'shipments', 'filter': 'shipment_status',
        'filter_alias': 's', 'groups': ['w.region', 's.carrier'],
        'entity': 's.shipment_id', 'measures': ['s.shipping_cost'],
    },
    {
        'from': 'inventory_movements m JOIN products p '
                'ON p.product_id = m.product_id',
        'date_table': 'inventory_movements', 'date': 'movement_date',
        'date_alias': 'm', 'filter_table': 'inventory_movements',
        'filter': 'movement_type', 'filter_alias': 'm',
        'groups': ['p.category', 'm.warehouse_id'],
        'entity': 'm.movement_id', 'measures': ['m.quantity * m.unit_cost'],
    },
    {
        'from': 'web_events e JOIN customers c '
                'ON c.customer_id = e.customer_id',
        'date_table': 'web_events', 'date': 'event_date', 'date_alias': 'e',
        'filter_table': 'web_events', 'filter': 'event_type',
        'filter_alias': 'e', 'groups': ['c.customer_segment', 'e.event_type'],
        'entity': 'e.session_id', 'measures': [],
    },
    {
        'from': 'support_tickets t JOIN orders o ON o.order_id = t.order_id',
        'date_table': 'support_tickets', 'date': 'created_date',
        'date_alias': 't', 'filter_table': 'support_tickets',
        'filter': 'priority', 'filter_alias': 't',
        'groups': ['o.sales_channel', 't.ticket_category'],
        'entity': 't.ticket_id', 'measures': ['t.resolution_hours'],
    },
]

JOIN_THREE = [
    {
        'from': 'orders o JOIN order_items i ON i.order_id = o.order_id '
                'JOIN products p ON p.product_id = i.product_id',
        'date_table': 'orders', 'date': 'order_date', 'date_alias': 'o',
        'filter_table': 'orders', 'filter': 'order_status', 'filter_alias': 'o',
        'groups': ['p.category', 'o.sales_channel'],
        'entity': 'o.order_id',
        'measures': ['i.quantity * i.unit_price - i.discount_amount'],
    },
    {
        'from': 'payments p JOIN orders o ON o.order_id = p.order_id '
                'JOIN customers c ON c.customer_id = o.customer_id',
        'date_table': 'payments', 'date': 'payment_date', 'date_alias': 'p',
        'filter_table': 'payments', 'filter': 'payment_status',
        'filter_alias': 'p', 'groups': ['c.region', 'p.payment_method'],
        'entity': 'o.customer_id', 'measures': ['p.amount'],
    },
    {
        'from': 'shipments s JOIN orders o ON o.order_id = s.order_id '
                'JOIN warehouses w ON w.warehouse_id = s.warehouse_id',
        'date_table': 'shipments', 'date': 'ship_date', 'date_alias': 's',
        'filter_table': 'shipments', 'filter': 'shipment_status',
        'filter_alias': 's', 'groups': ['w.region', 'o.sales_channel'],
        'entity': 's.order_id', 'measures': ['s.shipping_cost'],
    },
    {
        'from': 'inventory_movements m JOIN products p '
                'ON p.product_id = m.product_id JOIN warehouses w '
                'ON w.warehouse_id = m.warehouse_id',
        'date_table': 'inventory_movements', 'date': 'movement_date',
        'date_alias': 'm', 'filter_table': 'inventory_movements',
        'filter': 'movement_type', 'filter_alias': 'm',
        'groups': ['p.category', 'w.region'],
        'entity': 'm.movement_id', 'measures': ['m.quantity * m.unit_cost'],
    },
    {
        'from': 'returns r JOIN orders o ON o.order_id = r.order_id '
                'JOIN customers c ON c.customer_id = o.customer_id',
        'date_table': 'returns', 'date': 'return_date', 'date_alias': 'r',
        'filter_table': 'returns', 'filter': 'return_status',
        'filter_alias': 'r',
        'groups': ['c.customer_segment', 'r.return_reason'],
        'entity': 'r.return_id', 'measures': ['r.refund_amount'],
    },
    {
        'from': 'web_events e JOIN customers c '
                'ON c.customer_id = e.customer_id JOIN orders o '
                'ON o.customer_id = c.customer_id',
        'date_table': 'web_events', 'date': 'event_date', 'date_alias': 'e',
        'filter_table': 'web_events', 'filter': 'event_type',
        'filter_alias': 'e', 'groups': ['c.region', 'o.sales_channel'],
        'entity': 'e.session_id', 'measures': [],
    },
]


def grouped_join(database, choose_values, random, spec, limit):
    date_sql = date_filter(
        database, spec['date_table'], spec['date'], spec['date_alias'], random,
    )
    filter_sql = category_filter(
        choose_values, spec['filter_table'], spec['filter'],
        spec['filter_alias'], random,
    )
    groups = random.sample(
        spec['groups'], k=random.randint(1, min(3, len(spec['groups']))),
    )
    select = [f'{group} AS dimension_{index + 1}'
              for index, group in enumerate(groups)]
    select.extend([
        'COUNT(*) AS joined_rows',
        f'COUNT(DISTINCT {spec["entity"]}) AS entities',
    ])
    measures = spec['measures']
    select.extend(
        f'SUM({measure}) AS total_{index + 1}'
        for index, measure in enumerate(measures)
    )
    order = 'total_1 DESC, ' if measures else 'joined_rows DESC, '
    order += ', '.join(f'dimension_{index + 1}'
                       for index in range(len(groups)))
    return (
        'SELECT ' + ', '.join(select) + '\nFROM ' + spec['from'] +
        f'\nWHERE {date_sql} AND {filter_sql}\nGROUP BY ' +
        ', '.join(groups) + f'\nORDER BY {order}\nLIMIT {limit}'
    )


def single_aggregate(database, choose_values, random, limit):
    spec = random.choice(SINGLE_TABLES)
    groups = random.sample(
        spec['group'], k=random.randint(1, min(2, len(spec['group']))),
    )
    date_sql = date_filter(
        database, spec['table'], spec['date'], spec['alias'], random,
    )
    filter_sql = category_filter(
        choose_values, spec['table'], spec['filter'], spec['alias'], random,
    )
    select = [
        f'{spec["alias"]}.{group} AS dimension_{index + 1}'
        for index, group in enumerate(groups)
    ]
    select.extend([
        'COUNT(*) AS rows',
        f'COUNT(DISTINCT {spec["alias"]}.{spec["entity"]}) AS entities',
    ])
    if spec.get('measure'):
        select.append(f'SUM({spec["measure"]}) AS total')
    order = 'total DESC, ' if spec.get('measure') else 'rows DESC, '
    order += ', '.join(f'dimension_{index + 1}'
                       for index in range(len(groups)))
    return (
        'SELECT ' + ', '.join(select) + f'\nFROM {spec["table"]} '
        f'{spec["alias"]}\nWHERE {date_sql} AND {filter_sql}\nGROUP BY '
        + ', '.join(f'{spec["alias"]}.{group}' for group in groups) +
        f'\nORDER BY {order}\nLIMIT {limit}'
    )


def top_per_group(database, choose_values, random, limit):
    spec = random.choice([
        {
            'from': 'orders o JOIN customers c '
                    'ON c.customer_id = o.customer_id',
            'date_table': 'orders', 'date': 'order_date', 'date_alias': 'o',
            'filter_table': 'orders', 'filter': 'order_status',
            'filter_alias': 'o', 'partition': 'c.region',
            'dimension': 'c.customer_segment', 'entity': 'o.customer_id',
            'metric': 'COUNT(DISTINCT o.order_id)',
        },
        {
            'from': 'orders o JOIN order_items i ON i.order_id = o.order_id '
                    'JOIN products p ON p.product_id = i.product_id',
            'date_table': 'orders', 'date': 'order_date', 'date_alias': 'o',
            'filter_table': 'orders', 'filter': 'order_status',
            'filter_alias': 'o', 'partition': 'p.category',
            'dimension': 'p.brand', 'entity': 'o.order_id',
            'metric': 'SUM(i.quantity * i.unit_price - i.discount_amount)',
        },
        {
            'from': 'shipments s JOIN warehouses w '
                    'ON w.warehouse_id = s.warehouse_id',
            'date_table': 'shipments', 'date': 'ship_date', 'date_alias': 's',
            'filter_table': 'shipments', 'filter': 'shipment_status',
            'filter_alias': 's', 'partition': 'w.region',
            'dimension': 's.carrier', 'entity': 's.shipment_id',
            'metric': 'SUM(s.shipping_cost)',
        },
    ])
    date_sql = date_filter(
        database, spec['date_table'], spec['date'], spec['date_alias'], random,
    )
    filter_sql = category_filter(
        choose_values, spec['filter_table'], spec['filter'],
        spec['filter_alias'], random,
    )
    top = random.randint(2, 5)
    return (
        'WITH grouped AS (\n'
        f'  SELECT {spec["partition"]} AS bucket, '
        f'{spec["dimension"]} AS item, '
        f'{spec["metric"]} AS metric\n'
        f'  FROM {spec["from"]}\n'
        f'  WHERE {date_sql} AND {filter_sql}\n'
        f'  GROUP BY {spec["partition"]}, {spec["dimension"]}\n'
        '), ranked AS (\n'
        '  SELECT bucket, item, metric, ROW_NUMBER() OVER (\n'
        '    PARTITION BY bucket ORDER BY metric DESC, item\n'
        '  ) AS position\n'
        '  FROM grouped\n'
        ')\n'
        'SELECT bucket, item, metric, position FROM ranked\n'
        f'WHERE position <= {top}\n'
        f'ORDER BY bucket, position\nLIMIT {limit}'
    )


def anti_join(database, choose_values, random, limit):
    kind = random.randrange(3)
    if kind == 0:
        payment = choose_values('payments', 'payment_status')
        status = literal(random.choice(payment))
        date_sql = date_filter(database, 'orders', 'order_date', 'o', random)
        return (
            'SELECT o.order_id, o.customer_id, o.order_date, o.order_status\n'
            'FROM orders o\n'
            "WHERE o.order_status IN ('shipped', 'delivered') AND "
            f'{date_sql} AND NOT EXISTS (\n'
            '  SELECT 1 FROM payments p WHERE p.order_id = o.order_id '
            f'AND p.payment_status = {status}\n'
            ')\nORDER BY o.order_date, o.order_id\n'
            f'LIMIT {limit}'
        )
    if kind == 1:
        date_sql = date_filter(database, 'orders', 'order_date', 'o', random)
        return (
            'SELECT c.customer_id, c.region, c.customer_segment\n'
            'FROM customers c\n'
            f'WHERE NOT EXISTS (SELECT 1 FROM orders o '
            f'WHERE o.customer_id = c.customer_id AND {date_sql})\n'
            f'ORDER BY c.region, c.customer_id\nLIMIT {limit}'
        )
    event = literal(random.choice(choose_values('web_events', 'event_type')))
    date_sql = date_filter(database, 'web_events', 'event_date', 'e', random)
    return (
        'SELECT p.product_id, p.category, p.brand\nFROM products p\n'
        'WHERE p.active AND NOT EXISTS (\n'
        '  SELECT 1 FROM web_events e WHERE e.product_id = p.product_id '
        f'AND e.event_type = {event} AND {date_sql}\n'
        f')\nORDER BY p.category, p.product_id\nLIMIT {limit}'
    )


def monthly_trend(database, choose_values, random, limit):
    spec = random.choice([
        {
            'table': 'payments', 'alias': 'p', 'date': 'payment_date',
            'dimension': 'payment_method', 'filter': 'payment_status',
            'measure': 'amount',
        },
        {
            'table': 'inventory_movements', 'alias': 'm',
            'date': 'movement_date', 'dimension': 'movement_type',
            'filter': 'movement_type', 'measure': 'quantity * unit_cost',
        },
        {
            'table': 'returns', 'alias': 'r', 'date': 'return_date',
            'dimension': 'return_reason', 'filter': 'return_status',
            'measure': 'refund_amount',
        },
    ])
    date_sql = date_filter(
        database, spec['table'], spec['date'], spec['alias'], random,
        width=365,
    )
    filter_sql = category_filter(
        choose_values, spec['table'], spec['filter'], spec['alias'], random,
    )
    dimension = f'{spec["alias"]}.{spec["dimension"]}'
    year = f'EXTRACT(YEAR FROM {spec["alias"]}.{spec["date"]})'
    month = f'EXTRACT(MONTH FROM {spec["alias"]}.{spec["date"]})'
    return (
        'WITH monthly AS (\n'
        f'  SELECT {dimension} AS dimension, {year} AS event_year, '
        f'{month} AS event_month, SUM({spec["measure"]}) AS amount\n'
        f'  FROM {spec["table"]} {spec["alias"]}\n'
        f'  WHERE {date_sql} AND {filter_sql}\n'
        f'  GROUP BY {dimension}, {year}, {month}\n'
        '), trend AS (\n'
        '  SELECT dimension, event_year, event_month, amount,\n'
        '    LAG(amount) OVER (PARTITION BY dimension '
        'ORDER BY event_year, event_month) AS previous_amount\n'
        '  FROM monthly\n'
        ')\n'
        'SELECT dimension, event_year, event_month, amount, previous_amount,\n'
        '  amount - previous_amount AS change\n'
        'FROM trend\n'
        'ORDER BY dimension, event_year, event_month\n'
        f'LIMIT {limit}'
    )


def event_funnel(database, choose_values, random, limit):
    event_types = choose_values('web_events', 'event_type')
    selected = random.sample(
        event_types, k=random.randint(1, min(4, len(event_types))),
    )
    measures = [
        f'COUNT(DISTINCT session_id) FILTER '
        f'(WHERE event_type = {literal(event)}) AS event_{index + 1}_sessions'
        for index, event in enumerate(selected)
    ]
    window = date_filter(database, 'web_events', 'event_date', 'e', random)
    return (
        'SELECT e.sales_channel, COUNT(DISTINCT e.session_id) AS sessions, '
        + ', '.join(measures) +
        '\nFROM web_events e\n'
        f'WHERE {window}\nGROUP BY e.sales_channel\n'
        'ORDER BY e.sales_channel\n'
        f'LIMIT {limit}'
    )


def union_audit(database, choose_values, random, limit):
    payment_status = literal(
        random.choice(choose_values('payments', 'payment_status'))
    )
    return_status = literal(
        random.choice(choose_values('returns', 'return_status'))
    )
    payment_date = date_filter(
        database, 'payments', 'payment_date', 'p', random, width=240,
    )
    return_date = date_filter(
        database, 'returns', 'return_date', 'r', random, width=240,
    )
    return (
        'WITH events AS (\n'
        '  SELECT p.payment_date AS event_date, '
        "'payment' AS source, p.payment_method AS reason, p.amount AS amount\n"
        f'  FROM payments p WHERE {payment_date} '
        f'AND p.payment_status = {payment_status}\n'
        '  UNION ALL\n'
        '  SELECT r.return_date AS event_date, '
        "'return' AS source, r.return_reason AS reason, "
        'r.refund_amount AS amount\n'
        f'  FROM returns r WHERE {return_date} '
        f'AND r.return_status = {return_status}\n'
        ')\n'
        'SELECT EXTRACT(YEAR FROM event_date) AS event_year, '
        'EXTRACT(MONTH FROM event_date) AS event_month, source, reason,\n'
        '  COUNT(*) AS records, SUM(amount) AS amount\n'
        'FROM events\n'
        'GROUP BY EXTRACT(YEAR FROM event_date), '
        'EXTRACT(MONTH FROM event_date), source, reason\n'
        'ORDER BY event_year, event_month, source, reason\n'
        f'LIMIT {limit}'
    )


def left_join_metrics(database, choose_values, random, limit):
    date_sql = date_filter(database, 'orders', 'order_date', 'o', random)
    statuses = choose_values('orders', 'order_status')
    status = literal(random.choice(statuses))
    groups = random.sample(
        ['c.region', 'c.customer_segment', 'c.loyalty_tier'],
        k=random.randint(1, 2),
    )
    selected = ', '.join(
        f'{column} AS dimension_{index + 1}'
        for index, column in enumerate(groups)
    )
    grouped = ', '.join(groups)
    return (
        f'SELECT {selected}, COUNT(DISTINCT c.customer_id) AS customers, '
        'COUNT(o.order_id) AS orders, '
        f"SUM(CASE WHEN o.order_status = {status} THEN 1 ELSE 0 END) "
        'AS matching_orders\nFROM customers c LEFT JOIN orders o\n'
        f'  ON o.customer_id = c.customer_id AND {date_sql}\n'
        f'GROUP BY {grouped}\n'
        'ORDER BY orders DESC, ' + ', '.join(
            f'dimension_{index + 1}' for index in range(len(groups))
        ) + f'\nLIMIT {limit}'
    )


def semi_join_customers(database, choose_values, random, limit):
    date_sql = date_filter(database, 'orders', 'order_date', 'o', random)
    status = literal(random.choice(choose_values('orders', 'order_status')))
    groups = random.sample(
        ['c.region', 'c.customer_segment', 'c.loyalty_tier'],
        k=random.randint(1, 2),
    )
    selected = ', '.join(
        f'{column} AS dimension_{index + 1}'
        for index, column in enumerate(groups)
    )
    grouped = ', '.join(groups)
    return (
        f'SELECT {selected}, COUNT(*) AS customers\nFROM customers c\n'
        'WHERE EXISTS (\n'
        '  SELECT 1 FROM orders o\n'
        '  WHERE o.customer_id = c.customer_id AND '
        f"o.order_status = {status} AND {date_sql}\n"
        f')\nGROUP BY {grouped}\n'
        'ORDER BY customers DESC, ' + ', '.join(
            f'dimension_{index + 1}' for index in range(len(groups))
        ) + f'\nLIMIT {limit}'
    )


def running_monthly(database, choose_values, random, limit):
    dimension = random.choice(['payment_method', 'payment_status', 'processor'])
    date_sql = date_filter(
        database, 'payments', 'payment_date', 'p', random, width=365,
    )
    status = literal(random.choice(choose_values('payments', 'payment_status')))
    year = 'EXTRACT(YEAR FROM p.payment_date)'
    month = 'EXTRACT(MONTH FROM p.payment_date)'
    return (
        'WITH monthly AS (\n'
        f'  SELECT p.{dimension} AS dimension, {year} AS event_year, '
        f'{month} AS event_month, SUM(p.amount) AS amount\n'
        '  FROM payments p\n'
        f'  WHERE {date_sql} AND p.payment_status = {status}\n'
        f'  GROUP BY p.{dimension}, {year}, {month}\n'
        ')\n'
        'SELECT dimension, event_year, event_month, amount,\n'
        '  SUM(amount) OVER (PARTITION BY dimension ORDER BY event_year, '
        'event_month ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) '
        'AS running_amount\n'
        'FROM monthly\n'
        'ORDER BY dimension, event_year, event_month\n'
        f'LIMIT {limit}'
    )


def latest_orders(database, choose_values, random, limit):
    date_sql = date_filter(database, 'orders', 'order_date', 'o', random)
    status = literal(random.choice(choose_values('orders', 'order_status')))
    return (
        'WITH ranked AS (\n'
        '  SELECT o.customer_id, o.order_id, o.order_date, o.order_status,\n'
        '    ROW_NUMBER() OVER (PARTITION BY o.customer_id '
        'ORDER BY o.order_date DESC, o.order_id DESC) AS position\n'
        '  FROM orders o\n'
        f'  WHERE {date_sql} AND o.order_status = {status}\n'
        ')\n'
        'SELECT customer_id, order_id, order_date, order_status\n'
        'FROM ranked\n'
        'WHERE position = 1\n'
        'ORDER BY order_date DESC, order_id DESC\n'
        f'LIMIT {limit}'
    )


def product_sales_rollup(database, choose_values, random, limit):
    date_sql = date_filter(database, 'orders', 'order_date', 'o', random)
    status = literal(random.choice(choose_values('orders', 'order_status')))
    groups = random.sample(
        ['p.category', 'p.subcategory', 'p.brand'],
        k=random.randint(1, 2),
    )
    selected = ', '.join(
        f'{column} AS dimension_{index + 1}'
        for index, column in enumerate(groups)
    )
    grouped = ', '.join(groups)
    return (
        'WITH product_sales AS (\n'
        '  SELECT i.product_id, SUM(i.quantity * i.unit_price - '
        'i.discount_amount) AS sales\n'
        '  FROM order_items i JOIN orders o ON o.order_id = i.order_id\n'
        f'  WHERE {date_sql} AND o.order_status = {status}\n'
        '  GROUP BY i.product_id\n'
        ')\n'
        f'SELECT {selected}, COUNT(*) AS products, SUM(s.sales) AS sales\n'
        'FROM product_sales s JOIN products p ON p.product_id = s.product_id\n'
        f'GROUP BY {grouped}\n'
        'ORDER BY sales DESC, ' + ', '.join(
            f'dimension_{index + 1}' for index in range(len(groups))
        ) + f'\nLIMIT {limit}'
    )


def promotion_performance(database, choose_values, random, limit):
    date_sql = date_filter(database, 'orders', 'order_date', 'o', random)
    status = literal(random.choice(choose_values('orders', 'order_status')))
    return (
        'SELECT pr.promotion_type, o.sales_channel, '
        'COUNT(*) AS order_lines,\n'
        '  COUNT(DISTINCT o.customer_id) AS customers,\n'
        '  SUM(i.quantity * i.unit_price - i.discount_amount) AS sales\n'
        'FROM orders o JOIN order_items i ON i.order_id = o.order_id\n'
        'LEFT JOIN promotions pr ON pr.promotion_id = o.promotion_id\n'
        '  AND o.order_date >= pr.starts_on AND o.order_date <= pr.ends_on\n'
        f'WHERE {date_sql} AND o.order_status = {status}\n'
        'GROUP BY pr.promotion_type, o.sales_channel\n'
        'ORDER BY sales DESC, pr.promotion_type NULLS LAST, '
        'o.sales_channel\n'
        f'LIMIT {limit}'
    )


def generate_additional(database, seed, count, offset, existing=()):
    random = Random(seed ^ 0x9E3779B9)
    choose_values = domains(database)
    generators = [
        ('left-join-metrics', lambda limit: left_join_metrics(
            database, choose_values, random, limit,
        )),
        ('semi-join-customers', lambda limit: semi_join_customers(
            database, choose_values, random, limit,
        )),
        ('running-monthly', lambda limit: running_monthly(
            database, choose_values, random, limit,
        )),
        ('latest-orders', lambda limit: latest_orders(
            database, choose_values, random, limit,
        )),
        ('product-sales-rollup', lambda limit: product_sales_rollup(
            database, choose_values, random, limit,
        )),
        ('promotion-performance', lambda limit: promotion_performance(
            database, choose_values, random, limit,
        )),
    ]
    weights = [
        ('left-join-metrics', 9),
        ('semi-join-customers', 9),
        ('running-monthly', 8),
        ('latest-orders', 8),
        ('product-sales-rollup', 8),
        ('promotion-performance', 8),
    ]
    total_weight = sum(weight for _, weight in weights)
    counts = [count * weight // total_weight for _, weight in weights]
    remaining = count - sum(counts)
    remainders = sorted(
        range(len(weights)),
        key=lambda index: (-(count * weights[index][1] % total_weight), index),
    )
    for index in remainders[:remaining]:
        counts[index] += 1
    schedule = [
        family
        for (family, _), family_count in zip(weights, counts, strict=True)
        for _ in range(family_count)
    ]
    random.shuffle(schedule)
    factories = dict(generators)
    seen = set(existing)
    workloads = []
    width = max(3, len(str(offset + count)))
    for number, family in enumerate(schedule, offset + 1):
        for attempt in range(100):
            sql = factories[family](random.randint(8, 30))
            if sql not in seen:
                break
        else:
            raise ValueError(f'could not generate a unique {family} workload')
        seen.add(sql)
        workloads.append((f'{number:0{width}d}-{family}', sql))
    return workloads


def generate_challenge(database, seed, count, offset, existing=()):
    random = Random(seed ^ 0xD1B54A32D192ED03)
    choose_values = domains(database)

    def event_windows():
        date_sql = date_filter(
            database, 'web_events', 'event_date', 'e', random, width=60,
        )
        return (
            'SELECT e.event_id, e.customer_id, e.event_date, e.event_type,\n'
            '  ROW_NUMBER() OVER (PARTITION BY e.customer_id '
            'ORDER BY e.event_date, e.event_id) AS customer_position,\n'
            '  LAG(e.event_type) OVER (PARTITION BY e.customer_id '
            'ORDER BY e.event_date, e.event_id) AS previous_event,\n'
            '  SUM(CASE WHEN e.event_type = \'purchase\' THEN 1 ELSE 0 END) '
            'OVER (PARTITION BY e.customer_id ORDER BY e.event_date, '
            'e.event_id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) '
            'AS running_purchases,\n'
            '  FIRST_VALUE(e.event_type) OVER (PARTITION BY e.customer_id '
            'ORDER BY e.event_date, e.event_id) AS first_customer_event\n'
            'FROM web_events e\n'
            f'WHERE {date_sql} AND e.customer_id IS NOT NULL\n'
            'ORDER BY e.event_id\n'
            f'LIMIT {random.randint(16, 32)}'
        )

    def event_order_fanout():
        event_date = date_filter(
            database, 'web_events', 'event_date', 'e', random, width=90,
        )
        order_date = date_filter(
            database, 'orders', 'order_date', 'o', random, width=90,
        )
        return (
            'WITH purchase_activity AS (\n'
            '  SELECT e.customer_id, '
            'EXTRACT(YEAR FROM e.event_date) AS event_year, '
            'EXTRACT(MONTH FROM e.event_date) AS event_month, '
            'e.sales_channel,\n'
            '    COUNT(DISTINCT e.session_id) AS sessions\n'
            '  FROM web_events e\n'
            f'  WHERE e.event_type = \'purchase\' AND {event_date} '
            'AND e.customer_id IS NOT NULL\n'
            '  GROUP BY e.customer_id, EXTRACT(YEAR FROM e.event_date), '
            'EXTRACT(MONTH FROM e.event_date), e.sales_channel\n'
            '), customer_product_sales AS (\n'
            '  SELECT o.customer_id, c.region, p.category,\n'
            '    COUNT(*) AS order_lines,\n'
            '    SUM(i.quantity * i.unit_price - i.discount_amount) AS sales\n'
            '  FROM orders o\n'
            '  JOIN customers c ON c.customer_id = o.customer_id\n'
            '  JOIN order_items i ON i.order_id = o.order_id\n'
            '  JOIN products p ON p.product_id = i.product_id\n'
            f'  WHERE {order_date} AND o.order_status IN '
            '(\'shipped\', \'delivered\')\n'
            '  GROUP BY o.customer_id, c.region, p.category\n'
            ')\n'
            'SELECT a.event_year, a.event_month, a.sales_channel, '
            's.region, s.category,\n'
            '  SUM(a.sessions * s.order_lines) AS attributed_order_lines,\n'
            '  SUM(a.sessions) AS purchase_sessions,\n'
            '  SUM(a.sessions * s.sales) AS sales\n'
            'FROM purchase_activity a JOIN customer_product_sales s\n'
            '  ON s.customer_id = a.customer_id\n'
            'GROUP BY a.event_year, a.event_month, a.sales_channel, '
            's.region, s.category\n'
            'ORDER BY sales DESC, a.event_year, a.event_month, '
            'a.sales_channel, s.region, s.category\n'
            f'LIMIT {random.randint(16, 32)}'
        )

    def promotion_line_metrics():
        date_sql = date_filter(
            database, 'orders', 'order_date', 'o', random, width=90,
        )
        status = literal(random.choice(
            choose_values('orders', 'order_status'),
        ))
        return (
            'SELECT pr.promotion_type, o.sales_channel, c.customer_segment, '
            'EXTRACT(MONTH FROM o.order_date) AS event_month,\n'
            '  COUNT(*) AS order_lines, '
            'COUNT(DISTINCT o.customer_id) AS customers,\n'
            '  SUM(i.quantity * i.unit_price - i.discount_amount) AS sales\n'
            'FROM orders o\n'
            'JOIN order_items i ON i.order_id = o.order_id\n'
            'JOIN customers c ON c.customer_id = o.customer_id\n'
            'LEFT JOIN promotions pr ON pr.promotion_id = o.promotion_id '
            'AND o.order_date >= pr.starts_on AND o.order_date <= pr.ends_on '
            'AND o.sales_channel = pr.sales_channel\n'
            f'WHERE {date_sql} AND o.order_status = {status}\n'
            'GROUP BY pr.promotion_type, o.sales_channel, '
            'c.customer_segment, EXTRACT(MONTH FROM o.order_date)\n'
            'ORDER BY sales DESC, pr.promotion_type NULLS LAST, '
            'o.sales_channel, c.customer_segment, event_month\n'
            f'LIMIT {random.randint(16, 32)}'
        )

    def order_history_windows():
        date_sql = date_filter(
            database, 'orders', 'order_date', 'o', random, width=120,
        )
        return (
            'SELECT o.customer_id, o.order_id, o.order_date, o.order_status,\n'
            '  ROW_NUMBER() OVER (PARTITION BY o.customer_id '
            'ORDER BY o.order_date, o.order_id) AS customer_order,\n'
            '  LAG(o.order_status) OVER (PARTITION BY o.customer_id '
            'ORDER BY o.order_date, o.order_id) AS previous_status,\n'
            '  COUNT(*) OVER (PARTITION BY o.customer_id ORDER BY '
            'o.order_date, '
            'o.order_id ROWS BETWEEN 4 PRECEDING AND CURRENT ROW) '
            'AS recent_orders,\n'
            '  FIRST_VALUE(o.order_date) OVER (PARTITION BY o.customer_id '
            'ORDER BY o.order_date, o.order_id) AS first_order_date\n'
            'FROM orders o\n'
            f'WHERE {date_sql}\n'
            'ORDER BY o.order_date DESC, o.order_id DESC\n'
            f'LIMIT {random.randint(16, 32)}'
        )

    def inventory_distinct_grain():
        date_sql = date_filter(
            database, 'inventory_movements', 'movement_date', 'm', random,
            width=700,
        )
        return (
            'SELECT m.warehouse_id, m.product_id, m.movement_type,\n'
            '  EXTRACT(YEAR FROM m.movement_date) AS event_year, '
            'EXTRACT(MONTH FROM m.movement_date) AS event_month,\n'
            '  COUNT(DISTINCT m.movement_date) AS active_days,\n'
            '  COUNT(DISTINCT m.movement_id) AS movements,\n'
            '  SUM(m.quantity) AS units, '
            'SUM(m.quantity * m.unit_cost) AS movement_value\n'
            'FROM inventory_movements m\n'
            f'WHERE {date_sql}\n'
            'GROUP BY m.warehouse_id, m.product_id, m.movement_type, '
            'EXTRACT(YEAR FROM m.movement_date), '
            'EXTRACT(MONTH FROM m.movement_date)\n'
            'ORDER BY movement_value DESC, m.warehouse_id, m.product_id, '
            'event_year, event_month\n'
            f'LIMIT {random.randint(16, 32)}'
        )

    def correlated_customer_metrics():
        customer_limit = random.randint(3_000, 6_000)
        order_date = date_filter(
            database, 'orders', 'order_date', 'o', random, width=700,
        )
        payment_date = date_filter(
            database, 'payments', 'payment_date', 'p', random, width=700,
        )
        ticket_date = date_filter(
            database, 'support_tickets', 'created_date', 't', random,
            width=700,
        )
        return (
            'SELECT c.customer_id, c.customer_segment,\n'
            '  (SELECT COUNT(*) FROM orders o WHERE '
            f'o.customer_id = c.customer_id AND {order_date}) AS order_count,\n'
            '  (SELECT SUM(p.amount) FROM payments p, orders o WHERE '
            'p.order_id = o.order_id AND o.customer_id = c.customer_id '
            f'AND {payment_date}) AS paid_amount,\n'
            '  (SELECT COUNT(*) FROM support_tickets t WHERE '
            f't.customer_id = c.customer_id AND '
            f'{ticket_date}) AS ticket_count\n'
            'FROM customers c\n'
            f'WHERE c.customer_id <= {customer_limit}\n'
            'ORDER BY order_count DESC, paid_amount DESC, '
            'c.customer_id\n'
            f'LIMIT {random.randint(16, 32)}'
        )

    def refund_payment_anti_join():
        order_date = date_filter(
            database, 'orders', 'order_date', 'o', random, width=700,
        )
        payment_status = literal(random.choice(
            choose_values('payments', 'payment_status'),
        ))
        return_status = literal(random.choice(
            choose_values('returns', 'return_status'),
        ))
        payment_date = date_filter(
            database, 'payments', 'payment_date', 'p', random, width=700,
        )
        return_date = date_filter(
            database, 'returns', 'return_date', 'r', random, width=700,
        )
        return (
            'SELECT o.order_id, o.customer_id, o.order_date, '
            'o.order_status, o.sales_channel\n'
            'FROM orders o\n'
            f'WHERE {order_date} AND o.order_status IN '
            '(\'shipped\', \'delivered\')\n'
            'AND NOT EXISTS (SELECT 1 FROM payments p '
            'WHERE p.order_id = o.order_id '
            f'AND p.payment_status = {payment_status} AND {payment_date})\n'
            'AND NOT EXISTS (SELECT 1 FROM returns r '
            'WHERE r.order_id = o.order_id '
            f'AND r.return_status = {return_status} AND {return_date})\n'
            'ORDER BY o.order_date DESC, o.order_id\n'
            f'LIMIT {random.randint(16, 32)}'
        )

    def monthly_full_reconciliation():
        payment_date = date_filter(
            database, 'payments', 'payment_date', 'p', random, width=700,
        )
        return_date = date_filter(
            database, 'returns', 'return_date', 'r', random, width=700,
        )
        payment_status = literal(random.choice(
            choose_values('payments', 'payment_status'),
        ))
        return_status = literal(random.choice(
            choose_values('returns', 'return_status'),
        ))
        return (
            'WITH payment_month AS (\n'
            '  SELECT EXTRACT(YEAR FROM p.payment_date) AS event_year, '
            'EXTRACT(MONTH FROM p.payment_date) AS event_month,\n'
            '    COUNT(*) AS payment_count, SUM(p.amount) AS payment_amount\n'
            '  FROM payments p\n'
            f'  WHERE {payment_date} AND p.payment_status = {payment_status}\n'
            '  GROUP BY EXTRACT(YEAR FROM p.payment_date), '
            'EXTRACT(MONTH FROM p.payment_date)\n'
            '), return_month AS (\n'
            '  SELECT EXTRACT(YEAR FROM r.return_date) AS event_year, '
            'EXTRACT(MONTH FROM r.return_date) AS event_month,\n'
            '    COUNT(*) AS return_count, '
            'SUM(r.refund_amount) AS refund_amount\n'
            '  FROM returns r\n'
            f'  WHERE {return_date} AND r.return_status = {return_status}\n'
            '  GROUP BY EXTRACT(YEAR FROM r.return_date), '
            'EXTRACT(MONTH FROM r.return_date)\n'
            ')\n'
            'SELECT COALESCE(pm.event_year, rm.event_year) AS event_year,\n'
            '  COALESCE(pm.event_month, rm.event_month) AS event_month,\n'
            '  COALESCE(pm.payment_count, 0) AS payment_count,\n'
            '  COALESCE(rm.return_count, 0) AS return_count,\n'
            '  COALESCE(pm.payment_amount, 0) AS payment_amount,\n'
            '  COALESCE(rm.refund_amount, 0) AS refund_amount,\n'
            '  COALESCE(pm.payment_amount, 0) - '
            'COALESCE(rm.refund_amount, 0) AS net_amount\n'
            'FROM payment_month pm FULL OUTER JOIN return_month rm\n'
            '  ON pm.event_year = rm.event_year '
            'AND pm.event_month = rm.event_month\n'
            'ORDER BY event_year, event_month\n'
            f'LIMIT {random.randint(16, 32)}'
        )

    def channel_customer_rank():
        date_sql = date_filter(
            database, 'web_events', 'event_date', 'e', random, width=365,
        )
        per_channel = random.randint(5, 12)
        return (
            'WITH customer_channel AS (\n'
            '  SELECT e.sales_channel, e.customer_id,\n'
            '    COUNT(DISTINCT e.session_id) AS sessions, '
            'COUNT(*) AS events,\n'
            '    SUM(CASE WHEN e.event_type = \'purchase\' THEN 1 ELSE 0 END) '
            'AS purchases\n'
            '  FROM web_events e\n'
            f'  WHERE {date_sql} AND e.customer_id IS NOT NULL '
            'AND e.event_type IN (\'purchase\', \'add_to_cart\')\n'
            '  GROUP BY e.sales_channel, e.customer_id\n'
            '), ranked AS (\n'
            '  SELECT sales_channel, customer_id, sessions, '
            'events, purchases,\n'
            '    ROW_NUMBER() OVER (PARTITION BY sales_channel '
            'ORDER BY sessions DESC, purchases DESC, customer_id) AS position\n'
            '  FROM customer_channel\n'
            ')\n'
            'SELECT sales_channel, customer_id, sessions, events, purchases\n'
            f'FROM ranked WHERE position <= {per_channel}\n'
            'ORDER BY purchases DESC, sessions DESC, sales_channel, '
            'customer_id\n'
            f'LIMIT {random.randint(16, 32)}'
        )

    def four_source_rollup():
        order_date = date_filter(
            database, 'orders', 'order_date', 'o', random, width=450,
        )
        payment_date = date_filter(
            database, 'payments', 'payment_date', 'p', random, width=450,
        )
        return_date = date_filter(
            database, 'returns', 'return_date', 'r', random, width=450,
        )
        movement_date = date_filter(
            database, 'inventory_movements', 'movement_date', 'm', random,
            width=450,
        )
        return (
            'WITH activity AS (\n'
            '  SELECT o.order_date AS event_date, \'order\' AS source, '
            'o.sales_channel AS dimension, o.order_id AS entity_id,\n'
            '    CAST(1.00 AS DECIMAL(12,2)) AS amount\n'
            '  FROM orders o WHERE ' + order_date + '\n'
            '  UNION ALL\n'
            '  SELECT p.payment_date, \'payment\', p.payment_method, '
            'p.payment_id, p.amount\n'
            '  FROM payments p WHERE ' + payment_date + '\n'
            '  UNION ALL\n'
            '  SELECT r.return_date, \'return\', r.return_reason, '
            'r.return_id, r.refund_amount\n'
            '  FROM returns r WHERE ' + return_date + '\n'
            '  UNION ALL\n'
            '  SELECT m.movement_date, \'inventory\', m.movement_type, '
            'm.movement_id, CAST(m.quantity * m.unit_cost AS DECIMAL(12,2))\n'
            '  FROM inventory_movements m WHERE ' + movement_date + '\n'
            ')\n'
            'SELECT EXTRACT(YEAR FROM event_date) AS event_year, '
            'EXTRACT(MONTH FROM event_date) AS event_month, '
            'source, dimension,\n'
            '  COUNT(DISTINCT entity_id) AS entities, COUNT(*) AS records,\n'
            '  SUM(amount) AS amount\n'
            'FROM activity\n'
            'GROUP BY EXTRACT(YEAR FROM event_date), '
            'EXTRACT(MONTH FROM event_date), source, dimension\n'
            'ORDER BY event_year, event_month, source, dimension\n'
            f'LIMIT {random.randint(16, 32)}'
        )

    generators = [
        ('multi-window-events', event_windows),
        ('fanout-event-orders', event_order_fanout),
        ('promotion-line-metrics', promotion_line_metrics),
        ('order-history-windows', order_history_windows),
        ('inventory-distinct-grain', inventory_distinct_grain),
        ('correlated-customer-metrics', correlated_customer_metrics),
        ('refund-payment-anti-join', refund_payment_anti_join),
        ('monthly-full-reconciliation', monthly_full_reconciliation),
        ('channel-customer-rank', channel_customer_rank),
        ('four-source-rollup', four_source_rollup),
    ]
    if count > len(generators):
        raise ValueError('challenge workload count exceeds available shapes')
    random.shuffle(generators)
    seen = set(existing)
    workloads = []
    width = max(3, len(str(offset + count)))
    for number, (family, factory) in enumerate(
        generators[:count], offset + 1,
    ):
        for attempt in range(100):
            sql = factory()
            if sql not in seen:
                break
        else:
            raise ValueError(f'could not generate a unique {family} workload')
        seen.add(sql)
        workloads.append((f'{number:0{width}d}-{family}', sql))
    return workloads


def generate(database, seed, count=100):
    random = Random(seed)
    choose_values = domains(database)
    generators = [
        ('aggregate', lambda limit: single_aggregate(
            database, choose_values, random, limit,
        )),
        ('two-way-join', lambda limit: grouped_join(
            database, choose_values, random, random.choice(JOIN_TWO), limit,
        )),
        ('three-way-join', lambda limit: grouped_join(
            database, choose_values, random, random.choice(JOIN_THREE), limit,
        )),
        ('top-per-group', lambda limit: top_per_group(
            database, choose_values, random, limit,
        )),
        ('anti-join', lambda limit: anti_join(
            database, choose_values, random, limit,
        )),
        ('monthly-trend', lambda limit: monthly_trend(
            database, choose_values, random, limit,
        )),
        ('event-funnel', lambda limit: event_funnel(
            database, choose_values, random, limit,
        )),
        ('union-audit', lambda limit: union_audit(
            database, choose_values, random, limit,
        )),
    ]
    weights = [
        ('aggregate', 6),
        ('two-way-join', 6),
        ('three-way-join', 5),
        ('top-per-group', 4),
        ('anti-join', 3),
        ('monthly-trend', 3),
        ('event-funnel', 2),
        ('union-audit', 1),
    ]
    total_weight = sum(weight for _, weight in weights)
    counts = [count * weight // total_weight for _, weight in weights]
    remaining = count - sum(counts)
    remainders = sorted(
        range(len(weights)),
        key=lambda index: (-(count * weights[index][1] % total_weight), index),
    )
    for index in remainders[:remaining]:
        counts[index] += 1
    schedule = [
        family
        for (family, _), family_count in zip(weights, counts, strict=True)
        for _ in range(family_count)
    ]
    random.shuffle(schedule)
    factories = dict(generators)
    workloads = []
    seen = set()
    for number, family in enumerate(schedule, 1):
        for attempt in range(100):
            sql = factories[family](random.randint(8, 30))
            if sql not in seen:
                break
        else:
            raise ValueError(f'could not generate a unique {family} workload')
        seen.add(sql)
        width = max(2, len(str(count)))
        workloads.append((f'{number:0{width}d}-{family}', sql))
    return workloads
