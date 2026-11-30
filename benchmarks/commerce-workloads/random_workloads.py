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
