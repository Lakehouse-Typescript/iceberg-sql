import {
  classPredicate,
  lineTerminator,
  literal,
  syntax,
  maximumGroupDepth,
  maximumPatternLength,
  maximumRepetition,
} from './regex-engine-support.ts';
import type { Node, Predicate, RegexFlags } from './regex-engine-support.ts';
import { RegexEscapeParser } from './regex-engine-escapes.ts';
import type { ClassAtom } from './regex-engine-escapes.ts';
import {
  highSurrogateMaximum,
  highSurrogateMinimum,
  lowSurrogateMaximum,
  lowSurrogateMinimum,
  maximumBmpCodePoint,
  supplementaryCodePointBase,
  supplementaryCodePointUtf16Length,
} from '../shared/unicode-constants.ts';
import { requireValue } from '../shared/require-value.ts';

export class Parser {
  readonly groupNames = new Map<string, number>();
  private index = 0;
  private groupCount = 0;
  private depth = 0;
  private readonly source: string;
  private flags: RegexFlags;

  constructor(source: string, flags: RegexFlags) {
    this.source = source;
    this.flags = flags;
    if (source.length > maximumPatternLength) {
      syntax(`Regular expression exceeds ${maximumPatternLength} characters`);
    }
  }

  parse(): { node: Node; groupCount: number } {
    const node = this.alternation();
    if (this.index !== this.source.length) {
      syntax(`Unexpected '${this.peek()}' in regular expression`);
    }
    return { node, groupCount: this.groupCount };
  }

  private peek(): string | undefined {
    return this.source[this.index];
  }

  private take(expected: string): boolean {
    if (this.peek() !== expected) {
      return false;
    }
    this.index++;
    return true;
  }

  private nextCodePoint(char: string): number {
    const high = char.charCodeAt(0);
    const low = this.source.charCodeAt(this.index + 1);
    const value = high >= highSurrogateMinimum &&
        high <= highSurrogateMaximum &&
        low >= lowSurrogateMinimum && low <= lowSurrogateMaximum
      ? supplementaryCodePointBase +
        ((high - highSurrogateMinimum) << 10) +
        low - lowSurrogateMinimum
      : high;
    this.index += value > maximumBmpCodePoint
      ? supplementaryCodePointUtf16Length
      : 1;
    return value;
  }

  private alternation(): Node {
    const nodes = [this.sequence()];
    while (this.take('|')) {
      nodes.push(this.sequence());
    }
    return nodes.length === 1
      ? requireValue(nodes[0], 'Missing regular expression node')
      : { kind: 'alternate', nodes };
  }

  private sequence(): Node {
    const nodes: Node[] = [];
    while (this.index < this.source.length &&
      this.peek() !== ')' && this.peek() !== '|') {
      nodes.push(this.quantified(this.source.charAt(this.index)));
    }
    if (!nodes.length) {
      return { kind: 'empty' };
    }
    return nodes.length === 1
      ? requireValue(nodes[0], 'Missing regular expression node')
      : { kind: 'sequence', nodes };
  }

  private quantified(char: string): Node {
    const node = this.atom(char);
    const token = this.peek();
    let minimum: number;
    let maximum: number | undefined;
    if (token === '*') {
      minimum = 0;
      maximum = undefined;
      this.index++;
    } else if (token === '+') {
      minimum = 1;
      maximum = undefined;
      this.index++;
    } else if (token === '?') {
      minimum = 0;
      maximum = 1;
      this.index++;
    } else if (token === '{') {
      const repeat = this.repetition();
      ({ minimum, maximum } = repeat);
    } else {
      return node;
    }
    if (minimum > maximumRepetition ||
      (maximum !== undefined && maximum > maximumRepetition)) {
      syntax(`Repetition exceeds ${maximumRepetition}`);
    }
    let greedy = true;
    if (this.take('?')) {
      greedy = false;
    } else if (this.peek() === '+') {
      syntax('Possessive quantifiers are not supported');
    }
    if (['*', '+', '?', '{'].includes(this.peek() ?? '')) {
      syntax('Repeated quantifiers are not supported');
    }
    return { kind: 'repeat', node, minimum, maximum, greedy };
  }

  private repetition(): {
    minimum: number;
    maximum: number | undefined;
  } {
    this.index++;
    const lower = this.number();
    if (lower === undefined) {
      syntax('Invalid repetition range');
    }
    if (this.take('}')) {
      return { minimum: lower, maximum: lower };
    }
    if (!this.take(',')) {
      syntax('Invalid repetition range');
    }
    const upper = this.number();
    if (!this.take('}')) {
      syntax('Unclosed repetition range');
    }
    if (upper !== undefined && upper < lower) {
      syntax('Repetition range is reversed');
    }
    return { minimum: lower, maximum: upper };
  }

  private number(): number | undefined {
    const start = this.index;
    while (/\d/u.test(this.peek() ?? '')) {
      this.index++;
    }
    if (start === this.index) {
      return;
    }
    const value = Number(this.source.slice(start, this.index));
    if (!Number.isSafeInteger(value)) {
      syntax('Repetition count is too large');
    }
    return value;
  }

  private atom(char: string): Node {
    if (char === '{') {
      syntax('Nothing to repeat before `{`');
    }
    if (char === '*' || char === '+' || char === '?') {
      syntax(`Nothing to repeat before '${char}'`);
    }
    if (this.take('(')) {
      return this.group();
    }
    if (this.take('[')) {
      return this.characterClass();
    }
    if (this.take('.')) {
      const dotAll = this.flags.dotAll;
      return {
        kind: 'character',
        test: (codePoint) => dotAll || !lineTerminator(codePoint),
      };
    }
    if (this.take('^')) {
      return {
        kind: 'assert',
        assertion: this.flags.multiline ? 'line-start' : 'start',
      };
    }
    if (this.take('$')) {
      return {
        kind: 'assert',
        assertion: this.flags.multiline ? 'line-end' : 'end',
      };
    }
    if (this.take('\\')) {
      const reader = new RegexEscapeParser(this.source, this.index, this.flags);
      const node = reader.parseEscape();
      this.index = reader.position;
      return node;
    }
    const codePoint = this.nextCodePoint(char);
    return {
      kind: 'character',
      test: literal(
        codePoint, this.flags.ignoreCase, this.flags.unicodeCase,
      ),
    };
  }

  private group(): Node {
    if (++this.depth > maximumGroupDepth) {
      syntax(`Group nesting exceeds ${maximumGroupDepth}`);
    }
    const enclosingFlags = this.flags;
    let capture = true;
    let name: string | undefined;
    if (this.take('?')) {
      if (this.take(':')) {
        capture = false;
      } else if (this.take('<')) {
        if (this.peek() === '=' || this.peek() === '!') {
          syntax('Lookbehind is not supported');
        }
        name = this.readGroupName();
      } else if (this.peek() === '=' || this.peek() === '!') {
        syntax('Lookahead is not supported');
      } else {
        const flags = this.inlineFlags();
        if (flags.separator === ')') {
          this.flags = this.applyFlags(flags);
          this.depth--;
          return { kind: 'empty' };
        }
        capture = false;
        this.flags = this.applyFlags(flags);
      }
    }
    let group = 0;
    if (capture) {
      group = ++this.groupCount;
      if (name) {
        if (this.groupNames.has(name)) {
          syntax(`Duplicate group name '${name}'`);
        }
        this.groupNames.set(name, group);
      }
    }
    const node = this.alternation();
    if (!this.take(')')) {
      syntax('Unclosed group');
    }
    this.flags = enclosingFlags;
    this.depth--;
    return capture ? { kind: 'group', index: group, node } : node;
  }

  private inlineFlags(): {
    readonly enabled: string;
    readonly disabled: string;
    readonly separator: ')' | ':';
  } {
    const match = /^([imsu]*)(?:-([imsu]*))?([):])/u.exec(
      this.source.slice(this.index),
    );
    const enabled = match?.[1] ?? '';
    const disabled = match?.[2] ?? '';
    const separator = match?.[3];
    if (
      !match || (!enabled && !disabled) ||
      (enabled.includes('-') || disabled.includes('-')) ||
      (separator !== ')' && separator !== ':')
    ) {
      syntax('Unsupported group construct');
    }
    this.index += match[0].length;
    return { enabled, disabled, separator };
  }

  private applyFlags(flags: {
    readonly enabled: string;
    readonly disabled: string;
  }): RegexFlags {
    const { enabled, disabled } = flags;
    return {
      ignoreCase: disabled.includes('i')
        ? false
        : enabled.includes('i') || this.flags.ignoreCase,
      unicodeCase: disabled.includes('u')
        ? false
        : enabled.includes('u') || this.flags.unicodeCase,
      multiline: disabled.includes('m')
        ? false
        : enabled.includes('m') || this.flags.multiline,
      dotAll: disabled.includes('s')
        ? false
        : enabled.includes('s') || this.flags.dotAll,
    };
  }

  private readGroupName(): string {
    const start = this.index;
    while (this.index < this.source.length && this.peek() !== '>') {
      this.index++;
    }
    const name = this.source.slice(start, this.index);
    if (!this.take('>') || !/^[A-Za-z][A-Za-z0-9]*$/u.test(name)) {
      syntax('Invalid named capture group');
    }
    return name;
  }

  private characterClass(): Node {
    const negate = this.take('^');
    const values: Predicate[] = [];
    const ranges: [number, number][] = [];
    let first = true;
    let closed = false;
    while (this.index < this.source.length) {
      if (this.peek() === '[') {
        syntax('Nested character classes are not supported');
      }
      if (this.peek() === '&' && this.source[this.index + 1] === '&') {
        syntax('Character class intersections are not supported');
      }
      if (this.peek() === ']' && !first) {
        this.index++;
        closed = true;
        break;
      }
      const left = this.classAtom(first);
      first = false;
      if (left.literal !== undefined && this.peek() === '-' &&
        this.source[this.index + 1] !== ']') {
        this.index++;
        const right = this.classAtom(false);
        if (right.literal === undefined) {
          syntax('Character class range must end with a literal');
        }
        if (right.literal < left.literal) {
          syntax('Character class range is reversed');
        }
        ranges.push([left.literal, right.literal]);
      } else if (left.test) {
        values.push(left.test);
      } else if (left.literal !== undefined) {
        ranges.push([left.literal, left.literal]);
      }
    }
    if (!closed) {
      syntax('Unclosed character class');
    }
    return {
      kind: 'character',
      test: classPredicate(
        values, ranges, negate, this.flags.ignoreCase, this.flags.unicodeCase,
      ),
    };
  }

  private classAtom(first: boolean): ClassAtom {
    const reader = new RegexEscapeParser(this.source, this.index, this.flags);
    const atom = reader.classAtom(first);
    this.index = reader.position;
    return atom;
  }

}

