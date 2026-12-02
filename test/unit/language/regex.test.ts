import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SqlSession } from '../../../src/index.ts';

test('regex functions match, count, extract, and replace captures', async () => {
  const { rows } = await new SqlSession().query(
    "SELECT REGEXP_LIKE('a12', r'(?i)^A\\d+$'), " +
      "REGEXP_COUNT('x-22 y-3', r'(\\d+)'), " +
      "REGEXP_EXTRACT('x-22', r'([a-z]+)-(\\d+)', 2), " +
      "REGEXP_EXTRACT_ALL('x-22 y-3', r'(\\d+)', 1), " +
      "REGEXP_REPLACE('x-22 y-3', r'(\\d+)', '<$1>')",
  );
  assert.deepEqual(rows, [[
    true,
    2,
    '22',
    { kind: 'list', elements: ['22', '3'] },
    'x-<22> y-<3>',
  ]]);
});

test('regex supports named captures, Unicode properties, and inline flags',
  async () => {
    const { rows } = await new SqlSession().query(
      "SELECT REGEXP_REPLACE('αβ-X', r'(?i)(?<word>\\p{L}+)', '${word}!'), " +
        "REGEXP_LIKE('Ab', r'(?i:a)b'), " +
        "REGEXP_LIKE('AB', r'(?i:a)b'), " +
        "REGEXP_LIKE('Α', r'(?i)α'), " +
        "REGEXP_LIKE('Α', r'(?iu)α')",
    );
    assert.deepEqual(rows, [['αβ!-X!', true, false, false, true]]);
  });

test('regex advances zero-width matches by Unicode code point', async () => {
  const { rows } = await new SqlSession().query(
    "SELECT REGEXP_COUNT('😀a', '')",
  );
  assert.deepEqual(rows, [[3]]);
});

test('regex replacement offsets, split limits, and inline flags',
  async () => {
    const { rows } = await new SqlSession().query(
      "SELECT REGEXP_REPLACE('abc-42', r'(abc|xyz)-(\\d+)', '$2:$1'), " +
        "REGEXP_REPLACE('x😀y😀z', '😀', '!', 2), " +
        "SPLIT('a,b,c', ',', 2), SPLIT('😀a', '', -1), " +
        "REGEXP_LIKE('a\\nb', r'(?s)^a.b$'), " +
        "REGEXP_LIKE('a\\nb', r'(?m)^b$')",
    );
    assert.deepEqual(rows, [[
      '42:abc',
      'x!y!z',
      { kind: 'list', elements: ['a', 'b,c'] },
      { kind: 'list', elements: ['😀', 'a'] },
      true,
      true,
    ]]);
  });

test('regex supports Java whitespace, line-break, and octal escapes',
  async () => {
    const { rows } = await new SqlSession().query(
      "SELECT REGEXP_COUNT($1, r'\\R'), REGEXP_LIKE($2, r'\\h'), " +
        "REGEXP_LIKE($2, r'\\s'), REGEXP_LIKE($3, r'\\v'), " +
        "REGEXP_LIKE($4, r'\\0377')",
      { parameters: ['a\r\nb\n', '\u00a0', '\n', String.fromCharCode(255)] },
    );
    assert.deepEqual(rows, [[2, true, false, true, true]]);
  });

test('regex reads supplementary Unicode escapes and named captures',
  async () => {
    const { rows } = await new SqlSession().query(
      "SELECT REGEXP_LIKE('😀', r'\\uD83D\\uDE00'), " +
        "REGEXP_LIKE('😀', r'\\u{1F600}'), " +
        "REGEXP_REPLACE('a', r'(?<word>a)', '${word}')",
    );
    assert.deepEqual(rows, [[true, true, 'a']]);
  });

test('regex honors strict and soft end anchors', async () => {
  const { rows } = await new SqlSession().query(
    "SELECT 'a\\n' LIKE 'a', " +
      "REGEXP_LIKE('a\\n', r'a\\z'), " +
      "REGEXP_LIKE('a\\n', r'a\\Z'), " +
      "REGEXP_SUBSTR('aaab', 'a+?'), " +
      "REGEXP_SUBSTR('aaab', 'a+')",
  );
  assert.deepEqual(rows, [[false, false, true, 'a', 'aaa']]);
});

test('ILIKE retains Unicode case-insensitive matching', async () => {
  const { rows } = await new SqlSession().query(
    "SELECT 'Éclair' ILIKE 'é%'",
  );
  assert.deepEqual(rows, [[true]]);
});

test('ILIKE follows lowercase comparison for Unicode and dynamic patterns', async () => {
  const { rows } = await new SqlSession().query(
    "SELECT 'ẞ' ILIKE 'ß', 'ß' ILIKE 'ẞ', " +
      "'K' ILIKE 'k', 'k' ILIKE 'K', " +
      "'Σ' ILIKE 'ς', 'ẞa' ILIKE 'ß_', " +
      "'ẞa' ILIKE $1, 'a_' ILIKE 'A!_' ESCAPE '!'",
    { parameters: ['ß_'] },
  );
  assert.deepEqual(rows, [[
    true, true, true, true, false, true, true, true,
  ]]);
});

test('regex supports Spark-compatible whitespace and line-ending escapes',
  async () => {
    const { rows } = await new SqlSession().query(
      "SELECT REGEXP_LIKE($1, r'\\s'), REGEXP_LIKE($2, r'\\h'), " +
        "REGEXP_LIKE($3, r'\\v'), REGEXP_LIKE($4, r'\\R'), " +
        "REGEXP_LIKE($5, r'a\\Z')",
      {
        parameters: [
          '\u000b',
          '\u00a0',
          '\u0085',
          '\r\n',
          'a\n',
        ],
      },
    );
    assert.deepEqual(rows, [[true, true, true, true, true]]);
  });

test('regex matching stays bounded for nested repetitions', async () => {
  const value = 'a'.repeat(20_000);
  const { rows } = await new SqlSession().query(
    'SELECT REGEXP_LIKE($1, $2)',
    { parameters: [value, '^(a+)+b$'] },
  );
  assert.deepEqual(rows, [[false]]);
});

test('regex replacement handles repeated scans and Java CRLF anchors', async () => {
  const sql = new SqlSession();
  const repeated = await sql.query(
    "SELECT REGEXP_REPLACE(REPEAT('a', 200), 'a*b|a', 'x')",
  );
  assert.deepEqual(repeated.rows, [['x'.repeat(200)]]);

  const anchored = await sql.query(
    "SELECT REGEXP_REPLACE($1, '$', 'X'), " +
      "REGEXP_REPLACE($1, r'(?m)^', 'X'), " +
      "REGEXP_REPLACE($2, r'(?m)^', 'X')",
    { parameters: ['a\r\n', 'a\r\nb'] },
  );
  assert.deepEqual(anchored.rows, [['aX\r\nX', 'Xa\r\n', 'Xa\r\nXb']]);
});

test('regex reports unsupported constructs and malformed patterns', async () => {
  const sql = new SqlSession();
  await assert.rejects(
    sql.query("SELECT REGEXP_LIKE('ab', 'a(?!b)')"),
    { sqlCode: 'INVALID_ARGUMENT', message: /Lookahead is not supported/ },
  );
  await assert.rejects(
    sql.query("SELECT REGEXP_LIKE('aa', r'(a)\\1')"),
    {
      sqlCode: 'INVALID_ARGUMENT',
      message: /Backreferences are not supported/,
    },
  );
  await assert.rejects(
    sql.query("SELECT REGEXP_LIKE('a', r'\\x{110000}')"),
    { sqlCode: 'INVALID_ARGUMENT', message: /Invalid Unicode escape/ },
  );
  await assert.rejects(
    sql.query("SELECT REGEXP_LIKE('q', r'\\q')"),
    {
      sqlCode: 'INVALID_ARGUMENT',
      message: /Illegal or unsupported escape sequence/,
    },
  );
  await assert.rejects(
    sql.query("SELECT REGEXP_LIKE('a', r'a{,2}')"),
    { sqlCode: 'INVALID_ARGUMENT', message: /Invalid repetition range/ },
  );
  await assert.rejects(
    sql.query("SELECT REGEXP_LIKE('a', '(?<_name>a)')"),
    { sqlCode: 'INVALID_ARGUMENT', message: /Invalid named capture group/ },
  );
  await assert.rejects(
    sql.query("SELECT REGEXP_LIKE('a', '{')"),
    { sqlCode: 'INVALID_ARGUMENT', message: /Nothing to repeat/ },
  );
  await assert.rejects(
    sql.query("SELECT REGEXP_LIKE('a', r'[a&&b]')"),
    {
      sqlCode: 'INVALID_ARGUMENT',
      message: /Character class intersections are not supported/,
    },
  );
});
