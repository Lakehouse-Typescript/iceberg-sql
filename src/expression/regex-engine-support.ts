import { unicodeCodePoint } from '../shared/unicode-constants.ts';
import { requireValue } from '../shared/require-value.ts';

export interface RegexFlags {
  readonly ignoreCase: boolean;
  readonly unicodeCase: boolean;
  readonly multiline: boolean;
  readonly dotAll: boolean;
}

export interface RegexMatch extends Array<string | undefined> {
  index?: number;
  groups?: Record<string, string | undefined>;
}

export type Predicate = (codePoint: number) => boolean;

export type Assertion =
  | 'start'
  | 'end'
  | 'absolute-end'
  | 'line-start'
  | 'line-end'
  | 'word-boundary'
  | 'not-word-boundary';

export type Node =
  | { readonly kind: 'empty' }
  | { readonly kind: 'character'; readonly test: Predicate }
  | { readonly kind: 'assert'; readonly assertion: Assertion }
  | { readonly kind: 'sequence'; readonly nodes: readonly Node[] }
  | { readonly kind: 'alternate'; readonly nodes: readonly Node[] }
  | { readonly kind: 'group'; readonly index: number; readonly node: Node }
  | {
      readonly kind: 'repeat';
      readonly node: Node;
      readonly minimum: number;
      readonly maximum: number | undefined;
      readonly greedy: boolean;
    };

export type Instruction =
  | { readonly op: 'character'; readonly test: Predicate; out: number }
  | { readonly op: 'assert'; readonly assertion: Assertion; out: number }
  | { readonly op: 'save'; readonly slot: number; out: number }
  | { readonly op: 'jump'; out: number }
  | { readonly op: 'split'; out: number; alternate: number }
  | { readonly op: 'match' };

export interface Patch {
  readonly instruction: number;
  readonly field: 'out' | 'alternate';
}

export interface Fragment {
  readonly start: number;
  readonly outs: Patch[];
}

export interface Thread {
  readonly instruction: number;
  readonly start: number;
  readonly captures: CaptureState | undefined;
}

export interface CaptureState {
  readonly slot: number;
  readonly position: number;
  readonly parent: CaptureState | undefined;
}

export interface Candidate {
  readonly start: number;
  readonly captures: CaptureState | undefined;
  readonly end: number;
}

export interface MatchBudget {
  readonly limit: number;
  used: number;
}

export const maximumPatternLength = 4_096;
export const maximumInstructions = 16_384;
export const maximumRepetition = 1_024;
export const maximumMatchSteps = 25_000_000;
export const maximumGroupDepth = 128;
export const minimumMatchStepBudget = 10_000;
export const inputStepsPerInstruction = 8;

const unicodeCaseGroups: readonly (readonly number[])[] = [
  // These single-codepoint folds need a transitive equivalence class.
  [0x0049, 0x0069, 0x0130, 0x0131],
  [0x0053, 0x0073, 0x017f],
  [0x03a3, 0x03c2, 0x03c3],
  [0x004b, 0x006b, 0x212a],
  [0x01c4, 0x01c5, 0x01c6],
];
const unicodeCaseGroupEntries: [number, readonly number[]][] = [];
for (const group of unicodeCaseGroups) {
  for (const codePoint of group) {
    unicodeCaseGroupEntries.push([codePoint, group]);
  }
}
const unicodeCaseGroupByCodePoint = new Map(unicodeCaseGroupEntries);

export function syntax(message: string): never {
  throw new SyntaxError(message);
}

export class RegexParserCursor {
  protected readonly source: string;
  protected index: number;

  constructor(source: string, index = 0) {
    this.source = source;
    this.index = index;
  }

  protected peek(): string | undefined {
    return this.source[this.index];
  }

  protected take(expected: string): boolean {
    if (this.peek() !== expected) {
      return false;
    }
    this.index++;
    return true;
  }
}

export function lineTerminator(codePoint: number | undefined): boolean {
  return codePoint === unicodeCodePoint.lineFeed ||
    codePoint === unicodeCodePoint.carriageReturn ||
    codePoint === unicodeCodePoint.nextLine ||
    codePoint === unicodeCodePoint.lineSeparator ||
    codePoint === unicodeCodePoint.paragraphSeparator;
}

export function wordCharacter(codePoint: number | undefined): boolean {
  return codePoint !== undefined && (
    codePoint === unicodeCodePoint.underscore ||
    (codePoint >= unicodeCodePoint.digitStart &&
      codePoint <= unicodeCodePoint.digitEnd) ||
    (codePoint >= unicodeCodePoint.uppercaseStart &&
      codePoint <= unicodeCodePoint.uppercaseEnd) ||
    (codePoint >= unicodeCodePoint.lowercaseStart &&
      codePoint <= unicodeCodePoint.lowercaseEnd)
  );
}

export function caseVariants(
  codePoint: number,
  unicodeCase: boolean,
): number[] {
  if (!unicodeCase) {
    if (
      codePoint >= unicodeCodePoint.uppercaseStart &&
      codePoint <= unicodeCodePoint.uppercaseEnd
    ) {
      return [codePoint, codePoint + unicodeCodePoint.asciiCaseOffset];
    }
    if (
      codePoint >= unicodeCodePoint.lowercaseStart &&
      codePoint <= unicodeCodePoint.lowercaseEnd
    ) {
      return [codePoint, codePoint - unicodeCodePoint.asciiCaseOffset];
    }
    return [codePoint];
  }
  const text = String.fromCodePoint(codePoint);
  const variants = new Set([codePoint]);
  for (const value of [text.toLowerCase(), text.toUpperCase()]) {
    if ([...value].length === 1) {
      variants.add(
        requireValue(value.codePointAt(0), 'Missing Unicode case variant'),
      );
    }
  }
  for (const variant of unicodeCaseGroupByCodePoint.get(codePoint) ?? []) {
    variants.add(variant);
  }
  return [...variants];
}

export function literal(
  codePoint: number,
  ignoreCase: boolean,
  unicodeCase: boolean,
): Predicate {
  const variants = ignoreCase
    ? new Set(caseVariants(codePoint, unicodeCase))
    : undefined;
  return (value) => variants ? variants.has(value) : value === codePoint;
}

export function digit(codePoint: number): boolean {
  return codePoint >= unicodeCodePoint.digitStart &&
    codePoint <= unicodeCodePoint.digitEnd;
}

export function whitespace(codePoint: number): boolean {
  return codePoint === unicodeCodePoint.space ||
    codePoint === unicodeCodePoint.horizontalTab ||
    codePoint === unicodeCodePoint.lineFeed ||
    codePoint === unicodeCodePoint.verticalTab ||
    codePoint === unicodeCodePoint.formFeed ||
    codePoint === unicodeCodePoint.carriageReturn;
}

export function horizontalWhitespace(codePoint: number): boolean {
  return codePoint === unicodeCodePoint.space ||
    codePoint === unicodeCodePoint.horizontalTab ||
    codePoint === unicodeCodePoint.noBreakSpace ||
    codePoint === unicodeCodePoint.oghamSpace ||
    codePoint === unicodeCodePoint.mongolianVowelSeparator ||
    (codePoint >= unicodeCodePoint.generalPunctuationSpaceStart &&
      codePoint <= unicodeCodePoint.generalPunctuationSpaceEnd) ||
    codePoint === unicodeCodePoint.narrowNoBreakSpace ||
    codePoint === unicodeCodePoint.mediumMathematicalSpace ||
    codePoint === unicodeCodePoint.ideographicSpace;
}

export function verticalWhitespace(codePoint: number): boolean {
  return codePoint === unicodeCodePoint.lineFeed ||
    codePoint === unicodeCodePoint.verticalTab ||
    codePoint === unicodeCodePoint.formFeed ||
    codePoint === unicodeCodePoint.carriageReturn ||
    codePoint === unicodeCodePoint.nextLine ||
    codePoint === unicodeCodePoint.lineSeparator ||
    codePoint === unicodeCodePoint.paragraphSeparator;
}

export function classPredicate(
  values: readonly Predicate[],
  ranges: readonly (readonly [number, number])[],
  negate: boolean,
  ignoreCase: boolean,
  unicodeCase: boolean,
): Predicate {
  const matches = (codePoint: number) =>
    ranges.some(([lower, upper]) =>
      codePoint >= lower && codePoint <= upper
    ) || values.some((test) => test(codePoint));
  return (codePoint) => {
    const found = ignoreCase
      ? caseVariants(codePoint, unicodeCase).some(matches)
      : matches(codePoint);
    return negate ? !found : found;
  };
}

