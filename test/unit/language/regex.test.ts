import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CompiledRegex,
  compileRegex,
} from '../../../src/expression/regex-engine.ts';
import { scalarCall } from '../../../src/expression/scalar.ts';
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

test('coerces non-string SQL values for regex functions', async () => {
  const { rows } = await new SqlSession().query(
    "SELECT REGEXP_LIKE(DATE '2024-01-01', '2024')",
  );
  assert.deepEqual(rows, [[true]]);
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

test('regex reports unmatched captures and respects CRLF assertion boundaries', () => {
  const match = Array.from(compileRegex('(?<optional>a)?b').matchAll('b'))[0];
  assert.equal(match?.[0], 'b');
  assert.equal(match?.[1], undefined);
  assert.equal(match?.index, 0);
  assert.deepEqual(match?.groups, { optional: undefined });

  assert.equal(compileRegex('(?m)^b').test('\r\nb'), true);
  assert.equal(compileRegex('(?m)^\\n').test('\r\n'), false);
  assert.equal(compileRegex('(?m)\\r$').test('\r\n'), false);
  assert.equal(compileRegex('(?m)\\b').test('!a'), true);
  assert.equal(compileRegex('(?m)\\B').test('!'), true);
  assert.equal(compileRegex('[\\b]').test('\b'), true);
  assert.equal(compileRegex('\\a').test('\u0007'), true);
  assert.equal(compileRegex('\\cA').test('\u0001'), true);
  assert.equal(compileRegex('\\e').test('\u001b'), true);
  assert.equal(compileRegex('\\f').test('\f'), true);
  assert.equal(compileRegex('\\!').test('!'), true);
  assert.equal(compileRegex('\\0x').test('\u0000x'), true);
  assert.equal(compileRegex('\\u0041').test('A'), true);
  assert.equal(compileRegex('\\uD800x').test('\ud800x'), true);
  assert.equal(compileRegex('\\P{Lu}').test('a'), true);
  assert.equal(compileRegex('\\Q[.]\\E').test('[.]'), true);
  assert.equal(compileRegex('\\Qx\\E').test('x'), true);
  assert.equal(compileRegex('\\Q\\E').test(''), true);

  assert.throws(
    () => new CompiledRegex([], 0, 0, new Map()).test(''),
    /Invalid compiled regular expression/,
  );
  assert.throws(
    () => compileRegex('a{1024}'.repeat(17)),
    /Regular expression exceeds 16384 states/,
  );
  assert.throws(
    () => scalarCall('regexp_like', ['string', 'string'])?.evaluate([]),
    { sqlCode: 'INVALID_ARGUMENT' },
  );
  assert.equal(scalarCall(
    'regexp_like', ['double', 'string'], undefined, [true],
  )?.evaluate([1, '1.0']), true);
  assert.equal(scalarCall(
    'regexp_like', ['double', 'string'], undefined, [false],
  )?.evaluate([1, '1']), true);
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

test('regex supports Java and Spark whitespace, line-break, and octal escapes',
  async () => {
    const { rows } = await new SqlSession().query(
      "SELECT REGEXP_COUNT($1, r'\\R'), REGEXP_LIKE($2, r'\\h'), " +
        "REGEXP_LIKE($2, r'\\s'), REGEXP_LIKE($3, r'\\v'), " +
        "REGEXP_LIKE($4, r'\\v'), REGEXP_LIKE($5, r'\\s'), " +
        "REGEXP_LIKE($6, r'\\R'), REGEXP_LIKE($7, r'a\\Z'), " +
        "REGEXP_LIKE($8, r'\\0377')",
      {
        parameters: [
          'a\r\nb\n', '\u00a0', '\n', '\u0085', '\u000b', '\r\n',
          'a\n', String.fromCharCode(255),
        ],
      },
    );
    assert.deepEqual(rows, [[
      2, true, false, true, true, true, true, true, true,
    ]]);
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

test('regex supports lazy optional quantifiers', () => {
  const matches = Array.from(
    compileRegex('a??').matchAll('a'),
    ([match]) => match,
  );
  assert.deepEqual(matches, ['', '']);
});

test('regex disables Unicode, multiline, and dot-all inline flags', () => {
  const flags = {
    ignoreCase: true,
    unicodeCase: true,
    multiline: true,
    dotAll: true,
  };
  assert.equal(compileRegex('(?-u:Σ)', flags).test('ς'), false);
  assert.equal(compileRegex('(?-m:^a)', flags).test('\na'), false);
  assert.equal(compileRegex('(?-s:.)', flags).test('\n'), false);
});

test('ILIKE applies Unicode lowercase matching to dynamic patterns', async () => {
  const { rows } = await new SqlSession().query(
    "SELECT 'Éclair' ILIKE 'é%', 'ẞ' ILIKE 'ß', 'ß' ILIKE 'ẞ', " +
      "'K' ILIKE 'k', 'k' ILIKE 'K', " +
      "'Σ' ILIKE 'ς', 'ẞa' ILIKE 'ß_', " +
      "'ẞa' ILIKE $1, 'a_' ILIKE 'A!_' ESCAPE '!'",
    { parameters: ['ß_'] },
  );
  assert.deepEqual(rows, [[
    true, true, true, true, true, false, true, true, true,
  ]]);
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

test('regex covers parser forms, replacement boundaries, and malformed patterns', async () => {
  const sql = new SqlSession();
  const supported = await sql.query(
    "SELECT REGEXP_LIKE('xxx', 'x*'), REGEXP_LIKE('x', 'x?'), " +
      "REGEXP_LIKE('xx', 'x{2}'), REGEXP_LIKE('xxx', 'x{2,}'), " +
      "REGEXP_LIKE('xx', 'x{1,3}'), " +
      "REGEXP_LIKE('ab', '(?:a|b)+'), REGEXP_LIKE('z', '[a-z]'), " +
      "REGEXP_LIKE('5', r'[\\d]'), " +
      "REGEXP_LIKE('0', '[^a-z]'), REGEXP_LIKE('ab', '(?i)a(?-i)b'), " +
      "REGEXP_LIKE('aB', '(?i)a(?-i)b')",
  );
  assert.deepEqual(supported.rows, [[
    true, true, true, true, true, true, true, true, true, true, false,
  ]]);

  const replacements = await sql.query(
    "SELECT REPLACE('abc', '', 'x'), " +
      "REPLACE('banana', 'a', 'X'), REPLACE('abc', 'z', 'y'), " +
      "REGEXP_REPLACE('aa', '(a)(a)', '$12'), " +
      "REGEXP_REPLACE('a', '(a)', r'\\$'), " +
      "REGEXP_REPLACE('abc', 'b', 'x', 4), " +
      "REGEXP_REPLACE('b', '(?<word>a)?b', '${word}'), SPLIT('', '', 2), " +
      "SPLIT('abc', '', 2), REGEXP_SUBSTR('abc', 'z')",
  );
  assert.deepEqual(replacements.rows, [[
    'abc', 'bXnXnX', 'abc', 'a2', '$', 'abc', '',
    { kind: 'list', elements: [''] },
    { kind: 'list', elements: ['a', 'bc'] },
    null,
  ]]);

  const aliasesAndDefaults = await sql.query(
    "SELECT 'a' RLIKE 'a', REGEXP_EXTRACT('ab', '(a)'), " +
      "REGEXP_EXTRACT_ALL('aa', '(a)'), SPLIT('a,b', ','), " +
      "REGEXP_EXTRACT('b', '(a)?b', 1), REGEXP_EXTRACT('abc', 'z'), " +
      "REGEXP_EXTRACT_ALL('b', '(a)?b', 1)",
  );
  assert.deepEqual(aliasesAndDefaults.rows, [[
    true,
    'a',
    { kind: 'list', elements: ['a', 'a'] },
    { kind: 'list', elements: ['a', 'b'] },
    '',
    '',
    { kind: 'list', elements: [''] },
  ]]);
  assert.equal(
    scalarCall('regexp', ['string', 'string'])?.evaluate(['a', 'a']),
    true,
  );

  const invalidPatterns: readonly (readonly [string, RegExp])[] = [
    ['a(?!b)', /Lookahead is not supported/],
    ['(?<=a)', /Lookbehind is not supported/],
    ['(a)\\1', /Backreferences are not supported/],
    ['\\x{110000}', /Invalid Unicode escape/],
    ['\\xQ0', /Invalid hexadecimal escape/],
    ['\\q', /Illegal or unsupported escape sequence/],
    ['\\c1', /Invalid control character escape/],
    ['\\p', /requires braces/],
    ['\\p{}', /Invalid Unicode property escape/],
    ['\\p{notAUnicodeProperty}', /Unknown Unicode property/],
    ['a{,2}', /Invalid repetition range/],
    ['(?<_name>a)', /Invalid named capture group/],
    ['(?<value>a)(?<value>b)', /Duplicate group name/],
    ['(?x)', /Unsupported group construct/],
    ['a)', /Unexpected/],
    ['{', /Nothing to repeat/],
    ['*', /Nothing to repeat/],
    ['a++', /Possessive quantifiers are not supported/],
    ['a**', /Repeated quantifiers are not supported/],
    ['a{1025}', /Repetition exceeds/],
    ['a{9007199254740992}', /Repetition count is too large/],
    ['a{2x}', /Invalid repetition range/],
    ['a{2,1}', /Repetition range is reversed/],
    ['a{1,2', /Unclosed repetition range/],
    ['('.repeat(129) + 'a' + ')'.repeat(129), /Group nesting exceeds/],
    ['(?:a', /Unclosed group/],
    ['[[a]]', /Nested character classes are not supported/],
    ['[a&&b]', /Character class intersections are not supported/],
    ['[a-\\d]', /range must end with a literal/],
    ['[z-a]', /Character class range is reversed/],
    ['[a', /Unclosed character class/],
    ['[' + String.fromCharCode(92), /Trailing escape in character class/],
    ['[' + String.fromCharCode(92) + '1]', /Octal escapes must start with \\0/],
    ['[' + String.fromCharCode(92) + 'A]', /not valid in a character class/],
    ['a'.repeat(4097), /Regular expression exceeds/],
  ];
  for (const [pattern, message] of invalidPatterns) {
    await assert.rejects(
      sql.query("SELECT REGEXP_LIKE('a', $1)", { parameters: [pattern] }),
      { sqlCode: 'INVALID_ARGUMENT', message },
    );
  }
  await assert.rejects(
    sql.query("SELECT REGEXP_EXTRACT('a', '(a)', 2)"),
    {
      sqlCode: 'INVALID_ARGUMENT',
      message: /Regular expression group 2 is out of range/,
    },
  );
  await assert.rejects(
    sql.query("SELECT REGEXP_REPLACE('a', '(a)', '${ABSENT}')"),
    {
      sqlCode: 'INVALID_ARGUMENT',
      message: /Invalid regular expression replacement group/,
    },
  );
  await assert.rejects(
    sql.query("SELECT REGEXP_REPLACE('abc', 'b', 'x', 0)"),
    {
      sqlCode: 'INVALID_ARGUMENT',
      message: /REGEXP_REPLACE position must be positive/,
    },
  );
  assert.throws(
    () => scalarCall('regexp_like', ['map', 'string']),
    { sqlCode: 'INVALID_ARGUMENT', message: /expects string arguments/ },
  );
});

test('reuses recent compiled patterns and evicts old cache entries', () => {
  const source = 'cache-entry-retention-probe';
  const original = compileRegex(source);
  assert.equal(compileRegex(source), original);
  for (let index = 0; index < 65; index++) {
    compileRegex(`cache-entry-${index}`);
  }
  assert.notEqual(compileRegex(source), original);
});
