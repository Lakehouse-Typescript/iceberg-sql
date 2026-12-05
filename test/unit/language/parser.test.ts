import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  SqlSession,
  SqlSyntaxError,
  date,
  decimal,
  memorySource,
} from '../../../src/index.ts';
import { parseSql, parseTableIdentifier } from '../../../src/parser/parse.ts';
import { qualified } from '../../../src/parser/token-parser.ts';

test('matches LIKE patterns and validates operands and escape characters', async () => {
  const db = new SqlSession();
  const match = await db.query(
    String.raw`SELECT '100%' LIKE '100\%', '100x' LIKE '100\%', ` +
      `'A_' ILIKE 'a!_' ESCAPE '!', 'A_' NOT ILIKE 'a!_' ESCAPE '!', ` +
      String.raw`r'a\b' LIKE r'a\\b', 'a!b' LIKE 'a!!b' ESCAPE '!'`,
  );
  assert.deepEqual(match.rows, [[true, false, true, false, true, true]]);
  assert.deepEqual(
    (await db.query("SELECT '100%' LIKE $1, '100x' NOT LIKE $1, NULL LIKE $1", {
      parameters: [String.raw`100\%`],
    })).rows,
    [[true, true, null]],
  );
  await assert.rejects(
    db.query("SELECT 'a' LIKE 'a' ESCAPE 'xx'"),
    /requires a single character/,
  );
  await assert.rejects(
    db.query("SELECT 'a' LIKE 'a!' ESCAPE '!'"),
    /Invalid escape sequence/,
  );
  await assert.rejects(
    db.query("SELECT 1 LIKE '1'"),
    { sqlCode: 'INVALID_ARGUMENT', message: /LIKE expects string operands/ },
  );
  await assert.rejects(
    db.query("SELECT 'a' LIKE 1"),
    { sqlCode: 'INVALID_ARGUMENT', message: /LIKE expects string operands/ },
  );
});

test('matches constant LIKE patterns across wildcard segment boundaries', async () => {
  const { rows } = await new SqlSession().query(
    "SELECT " +
      "'abcXYZdef' LIKE 'abc%XYZ%def', " +
      "'abcXYZdef' LIKE 'abc%missing%def', " +
      "'abcdef' LIKE 'abc%def%def', " +
      "'abcXYZdef' LIKE 'x%def', " +
      "'abcXYZdef' LIKE 'abc%bad', " +
      "'a' LIKE 'abc%'",
  );
  assert.deepEqual(rows, [[true, false, false, false, false, false]]);
});

test('evaluates constant and row-based LIKE operands and escapes', async () => {
  const constant = await new SqlSession().query(
    "SELECT value LIKE 'a%' FROM (VALUES ('abc'), ('bc'), (NULL)) " +
      'patterns(value)',
  );
  assert.deepEqual(constant.rows, [[true], [false], [null]]);

  const dynamic = await new SqlSession().query(
    'SELECT value LIKE pattern FROM ' +
      "(VALUES ('a%', 'abc'), ('a_', 'abc'), ('a%', NULL)) " +
      'patterns(pattern, value)',
  );
  assert.deepEqual(dynamic.rows, [[true], [false], [null]]);

  await assert.rejects(
    new SqlSession().query(
      "SELECT value LIKE 'a!x' ESCAPE '!' FROM " +
        "(VALUES ('abc')) patterns(value)",
    ),
    { sqlCode: 'INVALID_ARGUMENT', message: /Invalid escape sequence/ },
  );
  await assert.rejects(
    new SqlSession().query(
      'SELECT value LIKE pattern ESCAPE marker FROM ' +
        "(VALUES ('a%', 'abc', 'xx')) patterns(pattern, value, marker)",
    ),
    { sqlCode: 'INVALID_ARGUMENT', message: /single character/ },
  );
  await assert.rejects(
    new SqlSession().query(
      "SELECT value LIKE 'a%' FROM (VALUES (1)) patterns(value)",
    ),
    { sqlCode: 'INVALID_ARGUMENT', message: /LIKE expects string operands/ },
  );
});

test('parses bracket array constructors and POSITION argument forms', async () => {
  const { rows } = await new SqlSession().query(
    "SELECT ARRAY[1, 2], ARRAY[], POSITION('b' IN 'abc'), " +
      "POSITION('b', 'abc')",
  );
  assert.deepEqual(rows, [[
    { kind: 'list', elements: [1, 2] },
    { kind: 'list', elements: [] },
    2,
    2,
  ]]);
});

test('parses POSITION lists, window null treatment, and interval errors', () => {
  const position = parseSql("SELECT POSITION('b', 'abc', 1)");
  assert.equal(position.type, 'select');
  if (position.type === 'select') {
    assert.equal(position.columns[0]?.expr.type, 'call');
    if (position.columns[0]?.expr.type === 'call') {
      assert.equal(position.columns[0].expr.args.length, 3);
    }
  }

  const nullTreatments: readonly (readonly [string, boolean])[] = [
    ['IGNORE', true],
    ['RESPECT', false],
  ];
  for (const [treatment, expected] of nullTreatments) {
    const parsed = parseSql(
      `SELECT FIRST_VALUE(1) ${treatment} NULLS OVER (ORDER BY 1)`,
    );
    assert.equal(parsed.type, 'select');
    if (parsed.type === 'select' && parsed.columns[0]?.expr.type === 'call') {
      assert.equal(parsed.columns[0].expr.ignoreNulls, expected);
    }
  }

  for (const sql of [
    'SELECT INTERVAL 1 DAY TO HOUR',
    'SELECT INTERVAL 1 DAY TO',
    'SELECT CAST(1 AS INTERVAL FORTNIGHT)',
  ]) {
    assert.throws(() => parseSql(sql), SqlSyntaxError);
  }
});

test('reports oversized constant LIKE patterns as invalid arguments', async () => {
  const pattern = '_'.repeat(4_090);
  await assert.rejects(
    new SqlSession().query(`SELECT 'a' LIKE '${pattern}'`),
    {
      sqlCode: 'INVALID_ARGUMENT',
      message: /Regular expression exceeds 4096 characters/,
    },
  );
});

test('reads signed integer and decimal literals without rounding through Number', async () => {
  const db = new SqlSession();
  const result = await db.query(
    'SELECT 9007199254740993 AS id, -9223372036854775808 AS floor, ' +
      ('12345678901234567890.012345678901234567 AS amount, ' +
        '.000000000000000001E-2BD AS factor'),
  );
  assert.deepEqual(result.rows, [
    [
      9_007_199_254_740_993n,
      -9_223_372_036_854_775_808n,
      decimal('12345678901234567890.012345678901234567'),
      decimal('0.00000000000000000001'),
    ],
  ]);
  assert.deepEqual(
    result.columns.map(({ type }) => type),
    ['bigint', 'bigint', 'decimal', 'decimal'],
  );
});

test('compares exponent-form parameters consistently in equality and IN', async () => {
  const db = new SqlSession().register(
    'orders',
    memorySource(
      [
        { name: 'id', type: 'bigint' },
        { name: 'amount', type: 'decimal' },
      ],
      [
        [9_007_199_254_740_992n, decimal('1.00')],
        [9_007_199_254_740_993n, decimal('12345678901234567890.01')],
      ],
    ),
  );
  const result = await db.query(
    'SELECT id, amount = $2, $3 = 1e-8, $3 IN (1e-8), $3 NOT ' +
      'IN (1e-8) FROM orders WHERE id = $1',
    {
      parameters: [
        9_007_199_254_740_993n,
        decimal('12345678901234567890.01'),
        1e-8,
      ],
    },
  );
  assert.deepEqual(result.rows, [
    [9_007_199_254_740_993n, true, true, true, false],
  ]);
  await assert.rejects(
    db.query('SELECT $2', { parameters: [1] }),
    /Missing SQL parameter \$2/,
  );
});

test('applies explicit decimal precision, scale, and rounding', async () => {
  const db = new SqlSession();
  const result = await db.query(
    'SELECT 12345678901234567890.125::DECIMAL(22,2), ' +
      'CAST(-1.225 AS DECIMAL(3,2)), ' +
      "CAST(0.001 AS NUMERIC(5,4)), DATE '2024-02-29'",
  );
  assert.deepEqual(result.rows, [
    [
      decimal('12345678901234567890.13'),
      decimal('-1.23'),
      decimal('0.0010'),
      date('2024-02-29'),
    ],
  ]);
  await assert.rejects(
    db.query('SELECT 99.995::DECIMAL(4,2)'),
    /Decimal exceeds target precision/,
  );
});

test('preserves NUMERIC precision and scale in decimal arithmetic', async () => {
  const result = await new SqlSession().query(
    'SELECT CAST(1.23 AS NUMERIC(5,2)) + ' +
      'CAST(2.345 AS NUMERIC(6,3)), ' +
      'CAST(1.23 AS NUMERIC(5,2)) * ' +
      'CAST(2.345 AS NUMERIC(6,3)), ' +
      'SUM(CAST(1.23 AS NUMERIC(5,2)))',
  );
  assert.deepEqual(
    result.columns.map(({ icebergType }) => icebergType),
    ['decimal(7,3)', 'decimal(12,5)', 'decimal(15,2)'],
  );
  assert.deepEqual(result.rows, [[
    decimal('3.575'),
    decimal('2.88435'),
    decimal('1.23'),
  ]]);
});

test('honors arithmetic and SQL predicate precedence', async () => {
  const result = await new SqlSession().query(
    'SELECT 2 + 3 * 4, (2 + 3) * 4, -2 * 3, 9 % 4 + 1, -3 * 0, -3 % 3, ' +
      'NOT 2 BETWEEN 1 AND 3, 5 BETWEEN 2 + 1 AND 3 * 2 AND FALSE, ' +
      ('TRUE OR FALSE AND FALSE, NOT FALSE AND NULL, 2 NOT IN (1, ' +
        'NULL), NULL IS NOT TRUE'),
  );
  assert.deepEqual(result.rows, [
    [14, 20, -6, 2, 0, 0, false, false, true, null, null, true],
  ]);
});

test('parses quantified comparisons and rejects an unknown IS test', () => {
  for (const expression of [
    '1 = ALL (SELECT 1)',
    '1 = ANY (WITH rows AS (VALUES (1)) SELECT column1 FROM rows)',
    '1 = SOME (VALUES (1))',
  ]) {
    assert.equal(parseSql(`SELECT ${expression}`).type, 'select');
  }
  assert.throws(() => parseSql('SELECT 1 IS UNKNOWN'), SqlSyntaxError);
});

test('keeps keyword identifiers and SQL text inside quotes and comments distinct', async () => {
  const db = new SqlSession().register(
    'Sales."Archive"',
    memorySource(
      [
        { name: 'SALE`ID', type: 'integer' },
        { name: 'select', type: 'string' },
      ],
      [[7, "O'Brien"]],
    ),
  );
  const result = await db.query(
    [
      '-- A leading comment',
      'SELECT s.`SALE``ID` AS `Id`, s.`select` AS `Value`,',
      "  $tag$O'Brien -- ; /* literal text */$tag$ AS body",
      'FROM `Sales`.`"Archive"` AS s',
      '/* outer /* nested */ still a comment */ WHERE s.`select` ' +
        "= 'O''Brien'; -- trailing comment",
    ].join('\n'),
  );
  assert.deepEqual(
    result.columns.map(({ name }) => name),
    ['Id', 'Value', 'body'],
  );
  assert.deepEqual(result.rows, [
    [7, "O'Brien", "O'Brien -- ; /* literal text */"],
  ]);
});

test('supports escape strings, contextual aliases, and empty statement delimiters', async () => {
  const sql = ";; SELECT E'first\\nsecond\\tthird' AS NULLS, $01 AS value;;";
  const result = await new SqlSession().query(sql, { parameters: [42] });
  assert.deepEqual(
    result.columns.map(({ name }) => name),
    ['NULLS', 'value'],
  );
  assert.deepEqual(result.rows, [['first\nsecond\tthird', 42]]);
});

test('preserves alias case and uses Spark literal and predicate precedence', async () => {
  const result = await new SqlSession().query(
    "SELECT -1::string AS MyCol, 1 = 1 IN (TRUE), 'it''s'",
  );
  assert.equal(result.columns[0]?.name, 'MyCol');
  assert.deepEqual(result.rows, [['-1', true, "it's"]]);
  const create = parseSql('CREATE TABLE t (MyColumn INT)');
  assert.match(JSON.stringify(create), /"MyColumn"/);
  assert.deepEqual((await new SqlSession().query(
    'SELECT row_number() OVER W FROM (VALUES (1)) t(id) ' +
      'WINDOW w AS (ORDER BY id)',
  )).rows, [[1]]);
});

test('binds schema-qualified columns to the registered schema', async () => {
  const db = new SqlSession().register(
    'lake.orders',
    memorySource([{ name: 'id', type: 'integer' }], [[3]]),
  );
  assert.deepEqual(
    (await db.query('SELECT lake.orders.id FROM lake.orders')).rows,
    [[3]],
  );
  await assert.rejects(
    db.query('SELECT foreign_schema.orders.id FROM lake.orders'),
    /column/i,
  );
});

test('preserves derived VALUES aliases, DISTINCT, ordinals, and parameterized pagination', async () => {
  const result = await new SqlSession().query(
    'SELECT DISTINCT unit AS value FROM (VALUES (3), (NULL), ' +
      '(2), (2), (1)) AS t(unit) ' +
      'ORDER BY 1 DESC NULLS LAST LIMIT $1 OFFSET $2',
    { parameters: [2, 1] },
  );
  assert.deepEqual(result.rows, [[2], [1]]);
});

test('reads inline VALUES with generated or explicit column names', async () => {
  const db = new SqlSession();
  for (const from of ['VALUES', '(VALUES']) {
    const closing = from.startsWith('(') ? ')' : '';
    const { columns, rows } = await db.query(
      `SELECT * FROM ${from} ('one', 1)${closing}`,
    );
    assert.deepEqual(columns.map(({ name }) => name), ['col1', 'col2']);
    assert.deepEqual(rows, [['one', 1]]);
  }
  const { columns, rows } = await db.query(
    'SELECT data.id, data.amount FROM VALUES ($1, 12.50), ' +
      '(2, NULL) AS data(id, amount) ORDER BY data.id',
    { parameters: [1] },
  );
  assert.deepEqual(columns.map(({ name, type }) => [name, type]), [
    ['id', 'integer'], ['amount', 'decimal'],
  ]);
  assert.deepEqual(rows, [[1, decimal('12.50')], [2, null]]);
});

test('composes inline VALUES with joins, set operations, and pagination', async () => {
  const db = new SqlSession();
  const joined = await db.query(
    "SELECT l.id, r.label FROM VALUES (1), (2) l(id) LEFT JOIN " +
      "VALUES (2, 'two') r(id, label) USING (id) ORDER BY l.id",
  );
  assert.deepEqual(joined.rows, [[1, null], [2, 'two']]);
  const comma = await db.query(
    'SELECT a.x, b.y FROM VALUES (1) a(x), VALUES (2) b(y)',
  );
  assert.deepEqual(comma.rows, [[1, 2]]);
  const page = await db.query(
    'SELECT col1 FROM VALUES (3), (1) UNION ALL ' +
      'SELECT col1 FROM VALUES (2) ORDER BY 1 LIMIT $1 OFFSET $2',
    { parameters: [1, 1] },
  );
  assert.deepEqual(page.rows, [[2]]);
});

test('parses grouping forms and wrapped snapshot table sources', () => {
  const queries = [
    'SELECT a, b, count(*) FROM t GROUP BY a, b WITH ROLLUP',
    'SELECT a, b, count(*) FROM t GROUP BY a, b WITH CUBE',
    'SELECT a, b, count(*) FROM t GROUP BY (a, b)',
    'SELECT a, count(*) FROM t GROUP BY (a)',
    'SELECT a, count(*) FROM t GROUP BY GROUPING SETS ((a), ())',
  ];
  for (const query of queries) {
    assert.equal(parseSql(query).type, 'select');
  }
  assert.equal(
    parseSql('SELECT * FROM TABLE(TABLE_CHANGES(t, 1, 2))').type,
    'select',
  );
  assert.equal(
    parseSql('SELECT * FROM TABLE(TABLE_APPENDS(t, 1, 2))').type,
    'select',
  );
});

test('covers nested grouping, query tails, and table source syntax branches', () => {
  assert.equal(
    parseSql('SELECT * FROM ((VALUES (1)) UNION ALL (VALUES (2)))').type,
    'select',
  );
  assert.equal(parseSql('SELECT ((SELECT (SELECT 1)))').type, 'select');
  assert.throws(() => parseSql('SELECT 1 UNION'), {
    sqlCode: 'SYNTAX_ERROR',
  });
  assert.throws(() => parseSql('SELECT (SELECT 1'), {
    sqlCode: 'SYNTAX_ERROR',
  });
  assert.throws(() => parseSql('SELECT ((SELECT 1'), {
    sqlCode: 'SYNTAX_ERROR',
  });
  assert.throws(() => parseSql('SELECT a FROM t GROUP BY (a'), {
    sqlCode: 'SYNTAX_ERROR',
  });
  assert.throws(
    () => parseSql(
      'WITH RECURSIVE t MAX RECURSION LEVEL 1.5 AS (SELECT 1) SELECT 1',
    ),
    { sqlCode: 'SYNTAX_ERROR', message: /nonnegative integer recursion level/ },
  );
  assert.throws(
    () => parseSql(
      'SELECT a FROM t GROUP BY ROLLUP(a) GROUPING SETS ((a))',
    ),
    {
      sqlCode: 'SYNTAX_ERROR',
      message: /grouping columns before GROUPING SETS/,
    },
  );
  assert.equal(
    parseSql('SELECT a FROM t GROUP BY (COALESCE(a, 0), b[1])').type,
    'select',
  );
  assert.equal(
    parseSql('SELECT 1 OFFSET 2 ROW LIMIT 3').type,
    'select',
  );
  assert.equal(parseSql('SELECT 1 FETCH FIRST ROW ONLY').type, 'select');
  assert.throws(
    () => parseSql('SELECT 1 LIMIT 1 FETCH FIRST ROW ONLY'),
    { sqlCode: 'SYNTAX_ERROR', message: /either FETCH or LIMIT/ },
  );

  assert.equal(parseSql('SELECT * FROM UNNEST(ARRAY[1])').type, 'select');
  assert.equal(parseSql('SELECT * FROM EXPLODE(ARRAY[1])').type, 'select');
  assert.throws(
    () => parseSql('SELECT * FROM TABLE(t)'),
    {
      sqlCode: 'SYNTAX_ERROR',
      message: /Expected TABLE_CHANGES or TABLE_APPENDS/,
    },
  );
  assert.throws(
    () => parseSql('SELECT * FROM a JOIN b USING'),
    { sqlCode: 'SYNTAX_ERROR', message: /Expected JOIN column list/ },
  );
  assert.equal(
    parseSql('SELECT * FROM TABLE(TABLE_CHANGES(t, 1, 2, TRUE))').type,
    'select',
  );

  const branch = parseSql('SELECT * FROM s.branch_draft');
  assert.equal(branch.type, 'select');
  if (branch.type === 'select') {
    const from = branch.from?.[0];
    assert.equal(from?.type, 'table');
    if (from?.type === 'table') {
      assert.deepEqual(from.name.branchFallback, {
        target: { name: 's' },
        branch: 'draft',
      });
      assert.equal(from.snapshot, undefined);
    }
  }
  const branchWithSnapshot = parseSql(
    'SELECT * FROM s.branch_draft FOR VERSION AS OF 1',
  );
  assert.equal(branchWithSnapshot.type, 'select');
  if (branchWithSnapshot.type === 'select') {
    const from = branchWithSnapshot.from?.[0];
    assert.equal(from?.type, 'table');
    if (from?.type === 'table') {
      assert.equal(from.name.branchFallback?.hasSnapshot, true);
    }
  }

  for (const sql of [
    'SELECT * FROM t VERSION AS OF 1',
    "SELECT * FROM t TIMESTAMP AS OF '2024-01-01T00:00:00Z'",
    'SELECT * FROM t FOR SYSTEM_VERSION AS OF 1',
    'SELECT * FROM t FOR VERSION AS OF 1',
    "SELECT * FROM t FOR SYSTEM_TIME AS OF TIMESTAMP '2024-01-01T00:00:00Z'",
    "SELECT * FROM t FOR TIMESTAMP AS OF '2024-01-01T00:00:00Z'",
  ]) {
    assert.equal(parseSql(sql).type, 'select', sql);
  }
});

test('validates inline VALUES row widths, alias counts, and qualifiers', async () => {
  const db = new SqlSession();
  for (const sql of [
    'SELECT * FROM VALUES (1, 2) AS t(a)',
    'SELECT * FROM VALUES (1) AS t(a, b)',
  ]) {
    await assert.rejects(db.query(sql), {
      sqlCode: 'SYNTAX_ERROR',
      message: /VALUES column aliases must match the row width/,
    });
  }
  await assert.rejects(db.query('SELECT * FROM VALUES (1), (2, 3)'), {
    sqlCode: 'INVALID_ARGUMENT',
    message: /VALUES rows must have equal width/,
  });
  await assert.rejects(db.query('SELECT t.col1 FROM VALUES (1)'), {
    sqlCode: 'COLUMN_NOT_FOUND',
  });
});

test('scopes named CTE columns and detects duplicate CTEs in an inner scope', async () => {
  const db = new SqlSession();
  const result = await db.query(
    'WITH x(id) AS (VALUES (1)) SELECT (WITH x(id) AS (VALUES ' +
      '(2)) SELECT id FROM x) AS id',
  );
  assert.deepEqual(result.rows, [[2]]);
  await assert.rejects(
    db.query(
      'WITH x AS (SELECT 1) SELECT (WITH x AS (SELECT 2), x AS ' +
        '(SELECT 3) SELECT * FROM x)',
    ),
    /duplicate CTE/i,
  );
});

test('reports syntax errors with precise source locations', async () => {
  const db = new SqlSession();
  for (const newline of ['\n', '\r\n', '\r']) {
    const sql = `SELECT 1,${newline}  FROM orders`;
    await assert.rejects(db.query(sql), (error: unknown) => {
      assert(error instanceof SqlSyntaxError);
      assert.equal(error.offset, 11 + newline.length);
      assert.equal(error.line, 2);
      assert.equal(error.column, 3);
      assert.equal(sql.slice(error.offset, error.endOffset), 'FROM');
      assert.equal(error.endLine, 2);
      assert.equal(error.endColumn, 7);
      assert.match(error.message, /Expected an expression/);
      return true;
    });
  }
  await assert.rejects(
    db.query("SELECT 'unterminated"),
    /Unterminated string at line 1, column 8/,
  );
  await assert.rejects(
    db.query('SELECT 1 /* unterminated'),
    /Unterminated block comment at line 1, column 10/,
  );
  await assert.rejects(
    db.query('SELECT 1; SELECT 2'),
    /Expected the end of the SQL statement/,
  );
  await assert.rejects(
    db.query('SELECT $1foo', { parameters: [1] }), {
      sqlCode: 'SYNTAX_ERROR', offset: 7, endOffset: 12,
    },
  );
});

test('covers the original spelling, Unicode characters and end of input', async () => {
  const db = new SqlSession();
  const quoted = 'SELECT 1 `a``b` `c``d`';
  await assert.rejects(db.query(quoted), (error: unknown) => {
    assert(error instanceof SqlSyntaxError);
    assert.equal(quoted.slice(error.offset, error.endOffset), '`c``d`');
    return true;
  });
  await assert.rejects(db.query('SELECT 😀'), {
    offset: 7, endOffset: 9, column: 8, endColumn: 10,
  });
  await assert.rejects(db.query('SELECT (\r\n'), {
    offset: 10, endOffset: 10, line: 2, column: 1, endLine: 2, endColumn: 1,
  });
  const unfinished = "SELECT 'first\r\nsecond";
  await assert.rejects(db.query(unfinished), {
    offset: 7, endOffset: unfinished.length, endLine: 2, endColumn: 7,
  });
});

test('accepts long flat expression chains within their separate limit', async () => {
  const db = new SqlSession();
  const maxOperators = 1_024;
  const acceptedOr = Array(maxOperators + 1).fill('TRUE').join(' OR ');
  const acceptedAdd = Array(maxOperators + 1).fill('1').join(' + ');
  assert.deepEqual(
    (await db.query(`SELECT ${acceptedOr}, ${acceptedAdd}`)).rows,
    [[true, 1_025]],
  );

  const rejectedOr = Array(maxOperators + 2).fill('TRUE').join(' OR ');
  const rejectedAdd = Array(maxOperators + 2).fill('1').join(' + ');
  for (const expression of [rejectedOr, rejectedAdd]) {
    await assert.rejects(db.query(`SELECT ${expression}`), {
      sqlCode: 'SYNTAX_ERROR',
      message: /SQL expression exceeds 1024 operators or wrappers/,
    });
  }

  const nested = '('.repeat(257) + '1' + ')'.repeat(257);
  await assert.rejects(db.query(`SELECT ${nested}`), {
    sqlCode: 'SYNTAX_ERROR',
    message: /SQL nesting exceeds 256 levels/,
  });
});

test('rejects OUTER before LEFT SEMI and LEFT ANTI joins', async () => {
  const sql = new SqlSession();
  for (const type of ['SEMI', 'ANTI']) {
    await assert.rejects(
      sql.query(
        `SELECT a.id FROM (VALUES (1)) a(id) ` +
          `LEFT OUTER ${type} JOIN (VALUES (1)) b(id) ON a.id = b.id`,
      ),
      { sqlCode: 'SYNTAX_ERROR', message: /OUTER is not valid/ },
    );
  }
});

test('parses catalog DDL, partition transforms, and mutation variants', () => {
  const statements = [
    'ALTER TABLE t ALTER COLUMN c SET DEFAULT 1',
    'ALTER TABLE t ALTER COLUMN c DROP DEFAULT',
    'ALTER TABLE t SET IDENTIFIER FIELDS id',
    "ALTER TABLE t SET TBLPROPERTIES ('owner' = 'lake')",
    'ALTER TABLE t DROP CONSTRAINT pk',
    'ALTER TABLE t DROP PARTITION FIELD p',
    'ALTER TABLE t DROP PARTITION FIELD days(ts)',
    'ALTER TABLE t REPLACE PARTITION FIELD p WITH truncate(2, value)',
    'ALTER TABLE t REPLACE PARTITION FIELD months(ts) WITH days(ts)',
    'ALTER TABLE t VALIDATE CONSTRAINT pk',
    'ALTER TABLE t CREATE BRANCH IF NOT EXISTS draft AS OF VERSION 1',
    'ALTER TABLE t DROP TAG IF EXISTS release',
    'ALTER TABLE t DROP BRANCH IF EXISTS draft',
    'SHOW SCHEMAS FROM lake',
    'CREATE DATABASE IF NOT EXISTS lake.archive',
    'CREATE OR REPLACE TABLE t AS SELECT 1 AS id',
    "CREATE TABLE t (id INT NOT NULL COMMENT 'key' DEFAULT 1, " +
      'CONSTRAINT ck CHECK (id > 0), CONSTRAINT uq UNIQUE (id) ' +
      'NOT ENFORCED, CONSTRAINT pk PRIMARY KEY (id) NOT ENFORCED) ' +
      "USING ICEBERG PARTITIONED BY (bucket(8, id), id AS id) " +
      "LOCATION '/tables/t' TBLPROPERTIES ('owner' = 'lake')",
    'INSERT INTO t.branch_draft VALUES (1)',
    'DELETE FROM t.branch_draft',
    'UPDATE t SET c = 1',
    'UPDATE t SET t.c = 1',
    'MERGE INTO t USING s ON t.id = s.id ' +
      'WHEN MATCHED THEN DELETE ' +
      'WHEN NOT MATCHED BY SOURCE AND t.active THEN UPDATE SET c = 1 ' +
      'WHEN NOT MATCHED BY TARGET THEN INSERT *',
  ].map((sql) => parseSql(sql));

  assert.deepEqual(statements.map(({ type }) => type), [
    'alter-table', 'alter-table', 'alter-table', 'alter-table',
    'alter-table', 'alter-table', 'alter-table', 'alter-table',
    'alter-table', 'alter-table', 'alter-table', 'alter-table',
    'alter-table', 'show', 'create-namespace', 'create-table',
    'create-table', 'insert', 'delete', 'update', 'update', 'merge',
  ]);
  const emptyBranch = parseSql('INSERT INTO t.branch_ VALUES (1)');
  assert.equal(emptyBranch.type, 'insert');
  if (emptyBranch.type === 'insert') {
    assert.deepEqual(emptyBranch.target, { name: 'branch_', schema: 't' });
    assert.equal(emptyBranch.branch, undefined);
  }
  assert.throws(() => parseTableIdentifier('lake.table trailing'), {
    sqlCode: 'SYNTAX_ERROR',
    message: /end of the table identifier/,
  });
  for (const sql of [
    'ALTER TABLE t SET TBLPROPERTIES (\'x\' = \'1\', \'x\' = \'2\')',
    'CREATE OR REPLACE TABLE IF NOT EXISTS t AS SELECT 1',
    'CREATE TABLE t (id INT DEFAULT 1 DEFAULT 2)',
    'CREATE TABLE t PARTITIONED BY (bucket(0, id))',
    'CREATE TABLE t PARTITIONED BY (truncate(2147483648, id))',
    'CREATE OR REPLACE TABLE t (id INT)',
    "CREATE TABLE t TBLPROPERTIES ('x' = '1', 'x' = '2')",
    'SHOW VIEWS',
    'SELECT * FROM a NATURAL CROSS JOIN b',
    'SELECT * FROM LATERAL a',
    'SELECT * FROM TABLE(a)',
    'SELECT * FROM t FOR SYSTEM_THING AS OF 1',
  ]) {
    assert.throws(() => parseSql(sql), { sqlCode: 'SYNTAX_ERROR' }, sql);
  }
});

test('parses Spark partition selectors and idempotent reference drops', () => {
  const dropPartition = parseSql(
    'ALTER TABLE t DROP PARTITION FIELD days(ts)',
  );
  assert.equal(dropPartition.type, 'alter-table');
  if (dropPartition.type === 'alter-table') {
    assert.deepEqual(dropPartition.action, {
      type: 'drop-partition',
      name: {
        transform: 'days',
        source: 'ts',
        argument: undefined,
        name: undefined,
      },
    });
  }

  const replacePartition = parseSql(
    'ALTER TABLE t REPLACE PARTITION FIELD months(ts) WITH days(ts)',
  );
  assert.equal(replacePartition.type, 'alter-table');
  if (replacePartition.type === 'alter-table') {
    assert.deepEqual(replacePartition.action, {
      type: 'replace-partition',
      name: {
        transform: 'months',
        source: 'ts',
        argument: undefined,
        name: undefined,
      },
      field: {
        transform: 'days',
        source: 'ts',
        argument: undefined,
        name: undefined,
      },
    });
  }

  const referenceDrops: readonly (readonly [string, 'tag' | 'branch'])[] = [
    ['ALTER TABLE t DROP TAG IF EXISTS release', 'tag'],
    ['ALTER TABLE t DROP BRANCH IF EXISTS draft', 'branch'],
  ];
  for (const [sql, ref] of referenceDrops) {
    const statement = parseSql(sql);
    assert.equal(statement.type, 'alter-table');
    if (statement.type === 'alter-table') {
      assert.deepEqual(statement.action, {
        type: 'drop-ref', ref, name: ref === 'tag' ? 'release' : 'draft',
        ifExists: true,
      });
    }
  }
  const requiredDrop = parseSql('ALTER TABLE t DROP TAG release');
  assert.equal(requiredDrop.type, 'alter-table');
  if (requiredDrop.type === 'alter-table') {
    assert.deepEqual(requiredDrop.action, {
      type: 'drop-ref', ref: 'tag', name: 'release', ifExists: false,
    });
  }
});

test('parses character varying and validates TRIM and type modifiers', () => {
  const table = parseSql('CREATE TABLE t (value CHARACTER VARYING)');
  assert.equal(table.type, 'create-table');
  if (table.type !== 'create-table') {
    throw new Error('Expected a CREATE TABLE statement');
  }
  assert.equal(table.columns[0]?.dataType.name, 'varchar');

  assert.throws(() => parseSql("SELECT TRIM(LEADING 'x')"), {
    sqlCode: 'SYNTAX_ERROR',
  });
  assert.throws(() => parseSql('CREATE TABLE t (value DECIMAL(1.5))'), {
    sqlCode: 'SYNTAX_ERROR',
  });
  assert.throws(
    () => parseSql('CREATE TABLE t (value DECIMAL(9007199254740992))'),
    { sqlCode: 'SYNTAX_ERROR' },
  );
});

test('rejects CREATE OR REPLACE VIEW with the supported syntax message', () => {
  assert.throws(
    () => parseSql('CREATE OR REPLACE VIEW sample AS SELECT 1'),
    /CREATE OR REPLACE VIEW is not supported/,
  );
});

test('parses direct semi and anti joins and reports malformed token expectations', () => {
  for (const join of ['LEFT SEMI JOIN', 'LEFT ANTI JOIN']) {
    assert.equal(
      parseSql(`SELECT a.id FROM a ${join} b ON a.id = b.id`).type,
      'select',
    );
  }
  assert.equal(
    parseSql('SELECT * FROM left_table SEMI JOIN right_table ON TRUE').type,
    'select',
  );
  assert.equal(
    parseSql('SELECT * FROM left_table ANTI JOIN right_table ON TRUE').type,
    'select',
  );
  assert.throws(
    () => parseSql('CREATE TABLE t USING unknown'),
    /Expected ICEBERG/,
  );
  assert.throws(
    () => parseSql('CREATE TABLE t LOCATION 1'),
    /Expected a string literal/,
  );
  assert.throws(() => qualified([]), { sqlCode: 'INTERNAL_ERROR' });
});

test('covers catalog parser alternatives and empty procedure calls', () => {
  const alterActions: readonly (readonly [
    string,
    'set-column-nullability' | 'update-column-type',
  ])[] = [
    ['ALTER TABLE t ALTER COLUMN c SET NOT NULL', 'set-column-nullability'],
    ['ALTER TABLE t ALTER COLUMN c SET DATA TYPE INT', 'update-column-type'],
    ['ALTER TABLE t ALTER COLUMN c TYPE INT', 'update-column-type'],
    ['ALTER TABLE t ALTER COLUMN c DROP NOT NULL', 'set-column-nullability'],
  ];
  for (const [sql, action] of alterActions) {
    const statement = parseSql(sql);
    assert.equal(statement.type, 'alter-table');
    if (statement.type === 'alter-table') {
      assert.equal(statement.action.type, action);
    }
  }

  const call = parseSql('CALL refresh_metadata()');
  assert.equal(call.type, 'call-statement');
  if (call.type === 'call-statement') {
    assert.deepEqual(call.args, []);
  }

  const merge = parseSql(
    'MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN UPDATE SET *',
  );
  assert.equal(merge.type, 'merge');
  if (merge.type === 'merge') {
    assert.deepEqual(merge.actions[0]?.action, {
      type: 'update',
      assignments: '*',
    });
  }

  assert.throws(
    () => parseSql('ALTER TABLE t CREATE REF draft'),
    /Expected BRANCH or TAG/,
  );
  assert.throws(
    () => parseSql('CREATE OR REPLACE NAMESPACE lake'),
    /CREATE OR REPLACE only supports TABLE/,
  );
  assert.throws(
    () => parseSql('CREATE TABLE empty'),
    /Expected a column definition or AS SELECT/,
  );
  assert.throws(
    () => parseSql(
      'CREATE TABLE t (id INT) PARTITIONED BY (bucket(width, id))',
    ),
    /Expected a positive partition transform width/,
  );
});
