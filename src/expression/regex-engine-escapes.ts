import {
  digit,
  horizontalWhitespace,
  literal,
  syntax,
  whitespace,
  verticalWhitespace,
  wordCharacter,
} from './regex-engine-support.ts';
import type {
  Assertion,
  Node,
  Predicate,
  RegexFlags,
} from './regex-engine-support.ts';
import {
  hexadecimalRadix,
  octalRadix,
} from '../shared/numeric-constants.ts';
import {
  fixedHexEscapeDigits,
  highSurrogateMaximum,
  highSurrogateMinimum,
  lowSurrogateMaximum,
  lowSurrogateMinimum,
  maximumBmpCodePoint,
  maximumOctalDigitsWithLargeLead,
  maximumOctalDigitsWithSmallLead,
  maximumUnicodeCodePoint,
  maximumUnicodeHexDigits,
  supplementaryCodePointBase,
  supplementaryCodePointUtf16Length,
  unicodeEscapeDigits,
  unicodeEscapeSequenceLength,
  unicodeCodePoint,
  asciiControlCodeModulus,
} from '../shared/unicode-constants.ts';

const unicodeLowSurrogateEscape = new RegExp(
  String.raw`^\\u([\da-f]{${unicodeEscapeDigits}})`,
  'iu',
);

export interface ClassAtom {
  readonly literal?: number;
  readonly test?: Predicate;
}

const invalidClassEscapes = new Set(['A', 'B', 'R', 'Z', 'z']);

export class RegexEscapeParser {
  private readonly source: string;
  private readonly flags: RegexFlags;
  private index: number;

  constructor(
    source: string,
    index: number,
    flags: RegexFlags,
  ) {
    this.source = source;
    this.index = index;
    this.flags = flags;
  }

  get position(): number {
    return this.index;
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

  private nextCodePoint(): number {
    const value = this.source.codePointAt(this.index);
    if (value === undefined) {
      syntax('Unexpected end of regular expression');
    }
    this.index +=
      value > maximumBmpCodePoint ? supplementaryCodePointUtf16Length : 1;
    return value;
  }

  classAtom(first: boolean): ClassAtom {
    if (this.take('\\')) {
      const escaped = this.peek();
      if (escaped === undefined) {
        syntax('Trailing escape in character class');
      }
      this.index++;
      if (escaped === 'b') {
        return { literal: unicodeCodePoint.backspace };
      }
      if (invalidClassEscapes.has(escaped)) {
        syntax(`\\${escaped} is not valid in a character class`);
      }
      if (escaped === 'p' || escaped === 'P') {
        const property = this.property();
        return {
          test: escaped === 'P'
            ? (codePoint) => !property(codePoint)
            : property,
        };
      }
      if (escaped === 'd' || escaped === 'D' || escaped === 's' ||
        escaped === 'S' || escaped === 'w' || escaped === 'W' ||
        escaped === 'h' || escaped === 'H' || escaped === 'v' ||
        escaped === 'V') {
        const test = this.characterEscape(escaped);
        return { test };
      }
      if (escaped >= '1' && escaped <= '9') {
        syntax('Octal escapes must start with \\0');
      }
      return { literal: this.escapedLiteral(escaped) };
    }
    if (this.peek() === ']' && first) {
      this.index++;
      return { literal: unicodeCodePoint.rightSquareBracket };
    }
    return { literal: this.nextCodePoint() };
  }

  parseEscape(): Node {
    const escaped = this.peek();
    if (escaped === undefined) {
      syntax('Trailing escape in regular expression');
    }
    this.index++;
    const anchors: Partial<Record<string, Assertion>> = {
      A: 'start',
      z: 'absolute-end',
      Z: 'end',
      b: 'word-boundary',
      B: 'not-word-boundary',
    };
    const assertion = anchors[escaped];
    if (assertion) {
      return { kind: 'assert', assertion };
    }
    if (escaped === 'Q') {
      return this.quotedLiterals();
    }
    if (escaped === 'R') {
      return this.lineBreak();
    }
    if (escaped >= '1' && escaped <= '9' || escaped === 'k') {
      syntax('Backreferences are not supported');
    }
    if (escaped === 'p' || escaped === 'P') {
      const property = this.property();
      return {
        kind: 'character',
        test: escaped === 'P'
          ? (codePoint) => !property(codePoint)
          : property,
      };
    }
    if (escaped === 'd' || escaped === 'D' || escaped === 's' ||
      escaped === 'S' || escaped === 'w' || escaped === 'W' ||
      escaped === 'h' || escaped === 'H' || escaped === 'v' ||
      escaped === 'V') {
      return { kind: 'character', test: this.characterEscape(escaped) };
    }
    const codePoint = this.escapedLiteral(escaped);
    return {
      kind: 'character',
      test: literal(
        codePoint, this.flags.ignoreCase, this.flags.unicodeCase,
      ),
    };
  }

  private characterEscape(escaped: string): Predicate {
    let base: Predicate;
    switch (escaped.toLowerCase()) {
      case 'd':
        base = digit;
        break;
      case 's':
        base = whitespace;
        break;
      case 'h':
        base = horizontalWhitespace;
        break;
      case 'v':
        base = verticalWhitespace;
        break;
      default:
        base = wordCharacter;
    }
    const negate = escaped !== escaped.toLowerCase();
    return (codePoint) => negate !== base(codePoint);
  }

  private escapedLiteral(escaped: string): number {
    switch (escaped) {
      case 't':
        return unicodeCodePoint.horizontalTab;
      case 'n':
        return unicodeCodePoint.lineFeed;
      case 'r':
        return unicodeCodePoint.carriageReturn;
      case 'f':
        return unicodeCodePoint.formFeed;
      case '0':
        return this.octalEscape();
      case 'a':
        return unicodeCodePoint.bell;
      case 'e':
        return unicodeCodePoint.escape;
      case 'x':
        return this.hexEscape(fixedHexEscapeDigits);
      case 'u':
        return this.unicodeEscape();
      case 'c': {
        const control = this.peek();
        if (!control || !/[A-Za-z]/u.test(control)) {
          syntax('Invalid control character escape');
        }
        this.index++;
        return control.toUpperCase().charCodeAt(0) %
          asciiControlCodeModulus;
      }
      default:
        if (/^\p{L}$/u.test(escaped)) {
          syntax(`Illegal or unsupported escape sequence \\${escaped}`);
        }
        const codePoint = escaped.codePointAt(0);
        if (codePoint === undefined) {
          syntax('Expected a regular expression escape character');
        }
        return codePoint;
    }
  }

  private octalEscape(): number {
    const first = this.peek();
    if (first === undefined || first < '0' || first > '7') {
      return 0;
    }
    let value = Number(first);
    this.index++;
    const maximumDigits = first <= '3'
      ? maximumOctalDigitsWithSmallLead
      : maximumOctalDigitsWithLargeLead;
    for (let digits = 1; digits < maximumDigits; digits++) {
      const next = this.peek();
      if (next === undefined || next < '0' || next > '7') {
        break;
      }
      value = value * octalRadix + Number(next);
      this.index++;
    }
    return value;
  }

  private lineBreak(): Node {
    return {
      kind: 'alternate',
      nodes: [
        {
          kind: 'sequence',
          nodes: [
            {
              kind: 'character',
              test: (codePoint) =>
                codePoint === unicodeCodePoint.carriageReturn,
            },
            {
              kind: 'character',
              test: (codePoint) => codePoint === unicodeCodePoint.lineFeed,
            },
          ],
        },
        { kind: 'character', test: verticalWhitespace },
      ],
    };
  }

  private hexEscape(width: number): number {
    if (this.take('{')) {
      const value = this.readHexDigits();
      if (!this.take('}') || value > maximumUnicodeCodePoint) {
        syntax('Invalid Unicode escape');
      }
      return value;
    }
    const digits = this.source.slice(this.index, this.index + width);
    if (digits.length !== width || !/^[\da-f]+$/iu.test(digits)) {
      syntax('Invalid hexadecimal escape');
    }
    this.index += width;
    return Number.parseInt(digits, hexadecimalRadix);
  }

  private unicodeEscape(): number {
    if (this.peek() === '{') {
      this.index++;
      const value = this.readHexDigits();
      if (!this.take('}') || value > maximumUnicodeCodePoint) {
        syntax('Invalid Unicode escape');
      }
      return value;
    }
    const high = this.hexEscape(unicodeEscapeDigits);
    if (
      high < highSurrogateMinimum ||
      high > highSurrogateMaximum
    ) {
      return high;
    }
    const lowDigits = unicodeLowSurrogateEscape.exec(
      this.source.slice(this.index),
    )?.[1];
    const low = lowDigits
      ? Number.parseInt(lowDigits, hexadecimalRadix)
      : -1;
    if (low < lowSurrogateMinimum || low > lowSurrogateMaximum) {
      return high;
    }
    this.index += unicodeEscapeSequenceLength;
    return supplementaryCodePointBase +
      ((high - highSurrogateMinimum) << 10) +
      (low - lowSurrogateMinimum);
  }

  private readHexDigits(): number {
    const start = this.index;
    while (/^[\da-f]$/iu.test(this.peek() ?? '')) {
      this.index++;
    }
    const digits = this.source.slice(start, this.index);
    if (!digits || digits.length > maximumUnicodeHexDigits) {
      syntax('Invalid hexadecimal escape');
    }
    return Number.parseInt(digits, hexadecimalRadix);
  }

  private property(): Predicate {
    if (!this.take('{')) {
      syntax('Unicode property escape requires braces');
    }
    const start = this.index;
    while (this.index < this.source.length && this.peek() !== '}') {
      this.index++;
    }
    const name = this.source.slice(start, this.index);
    if (!this.take('}') || !name) {
      syntax('Invalid Unicode property escape');
    }
    let test: RegExp;
    try {
      test = new RegExp(`^\\p{${name}}$`, 'u');
    } catch {
      syntax(`Unknown Unicode property '${name}'`);
    }
    return (codePoint) => test.test(String.fromCodePoint(codePoint));
  }

  private quotedLiterals(): Node {
    const nodes: Node[] = [];
    while (this.index < this.source.length) {
      if (this.peek() === '\\' && this.source[this.index + 1] === 'E') {
        this.index += 2;
        break;
      }
      const codePoint = this.nextCodePoint();
      nodes.push({
        kind: 'character',
        test: literal(
          codePoint, this.flags.ignoreCase, this.flags.unicodeCase,
        ),
      });
    }
    if (nodes.length === 1) {
      return nodes[0] ?? syntax('Missing quoted regular expression node');
    }
    return { kind: 'sequence', nodes };
  }
}
