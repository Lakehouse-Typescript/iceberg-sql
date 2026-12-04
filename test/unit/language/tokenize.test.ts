import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tokenize } from '../../../src/parser/tokenize.ts';

test('reads octal escapes and reports malformed quote delimiters', () => {
  assert.equal(tokenize("'\\101'")[0]?.text, 'A');
  assert.equal(tokenize("'\\777'")[0]?.text, '777');
  assert.equal(tokenize("'\\12'")[0]?.text, '12');
  assert.equal(tokenize("'\\0'")[0]?.text, '\0');
  assert.equal(tokenize("'it''s'")[0]?.text, "it's");
  assert.throws(() => tokenize("'\\U00110000'"), /Invalid Unicode escape/);
  assert.throws(() => tokenize('``'), /Empty quoted identifier/);
  assert.throws(
    () => tokenize('$tag$unfinished'),
    /Unterminated dollar-quoted string/,
  );
  assert.throws(() => tokenize('$'), /Unexpected character/);
});

test('covers escape boundaries and malformed numeric token suffixes', () => {
  assert.throws(() => tokenize("'tail" + '\\'), /Unterminated string/);
  assert.throws(
    () => tokenize(String.raw`E'\x41'`),
    /Unsupported escape sequence/,
  );
  assert.throws(() => tokenize(String.raw`'\7`), /Unterminated string/);
  assert.equal(tokenize(String.raw`'\q'`)[0]?.text, 'q');
  assert.throws(() => tokenize('$1$'), /Invalid positional parameter/);
  assert.throws(() => tokenize('1abc'), /Invalid numeric literal/);
  assert.throws(() => tokenize('1.2.3'), /Invalid numeric literal/);
  assert.deepEqual(
    tokenize('1..').slice(0, 2).map(({ kind, text }) => [kind, text]),
    [['number', '1.'], ['symbol', '.']],
  );
});
