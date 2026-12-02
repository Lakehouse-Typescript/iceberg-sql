import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  RegexEscapeParser,
} from '../../../src/expression/regex-engine-escapes.ts';
import type {
  ClassAtom,
} from '../../../src/expression/regex-engine-escapes.ts';
import type {
  Assertion,
  Node,
  RegexFlags,
} from '../../../src/expression/regex-engine-support.ts';

const flags: RegexFlags = {
  ignoreCase: false,
  unicodeCase: false,
  multiline: false,
  dotAll: false,
};

function parser(source: string): RegexEscapeParser {
  return new RegexEscapeParser(source, 0, flags);
}

function character(node: Node) {
  assert.equal(node.kind, 'character');
  if (node.kind !== 'character') {
    throw new Error('Expected a character node');
  }
  return node.test;
}

function atom(source: string, first = false): ClassAtom {
  return parser(source).classAtom(first);
}

test('reads Java character, hexadecimal, octal, and control escapes', () => {
  assert.equal(character(parser('t').parseEscape())(9), true);
  assert.equal(character(parser('n').parseEscape())(10), true);
  assert.equal(character(parser('0').parseEscape())(0), true);
  assert.equal(character(parser('0377').parseEscape())(255), true);
  assert.equal(character(parser('077').parseEscape())(63), true);
  assert.equal(character(parser('x41').parseEscape())(65), true);
  assert.equal(character(parser('x{1F600}').parseEscape())(0x1f600), true);
  assert.equal(
    character(parser('uD83D\\uDE00').parseEscape())(0x1f600),
    true,
  );
  assert.equal(character(parser('cA').parseEscape())(1), true);
  assert.equal(character(parser('.').parseEscape())(46), true);
  assert.equal(parser('uD83D').parseEscape().kind, 'character');
});

test('reads character classes, properties, negation, and quoted literals', () => {
  assert.equal(atom(']', true).literal, 93);
  assert.equal(atom('\\b').literal, 8);
  assert.equal(atom('\\d').test?.(55), true);
  assert.equal(atom('\\D').test?.(55), false);
  assert.equal(atom('\\p{L}').test?.(0x3b1), true);
  assert.equal(atom('\\P{L}').test?.(0x3b1), false);

  const quoted = parser('Q[a😀]\\E');
  const node = quoted.parseEscape();
  assert.equal(node.kind, 'sequence');
  if (node.kind !== 'sequence') {
    throw new Error('Expected a quoted sequence');
  }
  assert.equal(node.nodes.length, 4);
  assert.equal(quoted.position, 8);

  const untilEnd = parser('Qliteral').parseEscape();
  assert.equal(untilEnd.kind, 'sequence');
});

test('reads anchors and all Java character classes', () => {
  const anchors: readonly (readonly [string, Assertion])[] = [
    ['A', 'start'],
    ['z', 'absolute-end'],
    ['Z', 'end'],
    ['b', 'word-boundary'],
    ['B', 'not-word-boundary'],
  ];
  for (const [escape, assertion] of anchors) {
    assert.deepEqual(
      parser(escape).parseEscape(), { kind: 'assert', assertion },
    );
  }
  const classes: readonly (readonly [string, number, boolean])[] = [
    ['s', 32, true],
    ['S', 32, false],
    ['h', 0xa0, true],
    ['H', 65, true],
    ['v', 0x85, true],
    ['V', 65, true],
    ['w', 65, true],
    ['W', 65, false],
  ];
  for (const [escape, value, result] of classes) {
    assert.equal(character(parser(escape).parseEscape())(value), result);
  }
  const lineBreak = parser('R').parseEscape();
  assert.equal(lineBreak.kind, 'alternate');
});

test('rejects malformed escapes and invalid character-class forms', () => {
  for (const source of [
    '', 'x4', 'x{110000}', 'x{123456789}', 'u{', 'c1', 'pL', 'p{}',
    'p{UnknownValue}',
  ]) {
    assert.throws(() => parser(source).parseEscape(), SyntaxError, source);
  }
  assert.throws(() => parser('').classAtom(false), SyntaxError);
  for (const source of ['\\A', '\\R', '\\Z', '\\z', '\\1']) {
    assert.throws(() => parser(source).classAtom(false), SyntaxError, source);
  }
  assert.throws(() => parser('q').parseEscape(), SyntaxError);
});
