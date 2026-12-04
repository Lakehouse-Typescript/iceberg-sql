import { invalidArgument } from '../shared/errors.ts';
import { requireValue } from '../shared/require-value.ts';
import {
  lineTerminator,
  inputStepsPerInstruction,
  maximumMatchSteps,
  minimumMatchStepBudget,
  syntax,
  wordCharacter,
} from './regex-engine-support.ts';
import type {
  Assertion,
  CaptureState,
  Candidate,
  Instruction,
  MatchBudget,
  RegexMatch,
  Thread,
} from './regex-engine-support.ts';
import { unicodeCodePoint } from '../shared/unicode-constants.ts';

function codePoints(input: string): number[] {
  return Array.from(
    input,
    (character) => requireValue(
      character.codePointAt(0),
      'Missing regular expression code point',
    ),
  );
}

function lineStart(position: number, input: readonly number[]): boolean {
  const previous = input[position - 1];
  return position === 0 || (
    position < input.length &&
    lineTerminator(previous) &&
    !(previous === unicodeCodePoint.carriageReturn &&
      input[position] === unicodeCodePoint.lineFeed)
  );
}

function lineEnd(position: number, input: readonly number[]): boolean {
  const current = input[position];
  return position === input.length || (
    lineTerminator(current) &&
    !(current === unicodeCodePoint.lineFeed &&
      input[position - 1] === unicodeCodePoint.carriageReturn)
  );
}

function assertionMatches(
  assertion: Assertion,
  position: number,
  input: readonly number[],
): boolean {
  switch (assertion) {
    case 'start':
      return position === 0;
    case 'end': {
      if (position === input.length) {
        return true;
      }
      if (position === input.length - 1) {
        return lineTerminator(input[position]) &&
          !(input[position] === unicodeCodePoint.lineFeed &&
            input[position - 1] === unicodeCodePoint.carriageReturn);
      }
      return position === input.length - 2 &&
        input[position] === unicodeCodePoint.carriageReturn &&
        input[position + 1] === unicodeCodePoint.lineFeed;
    }
    case 'absolute-end':
      return position === input.length;
    case 'line-start':
      return lineStart(position, input);
    case 'line-end':
      return lineEnd(position, input);
    case 'word-boundary':
    case 'not-word-boundary': {
      const boundary = wordCharacter(input[position - 1]) !==
        wordCharacter(input[position]);
      return assertion === 'word-boundary' ? boundary : !boundary;
    }
  }
}

function step(budget: MatchBudget): void {
  if (++budget.used > budget.limit) {
    throw invalidArgument('Regular expression exceeded its execution limit');
  }
}

function addThreads(
  target: Thread[],
  visited: Set<number>,
  instruction: number,
  start: number,
  captures: CaptureState | undefined,
  position: number,
  input: readonly number[],
  program: readonly Instruction[],
  budget: MatchBudget,
): void {
  const pending: Thread[] = [{ instruction, start, captures }];
  while (pending.length) {
    const thread = requireValue(
      pending.pop(),
      'Missing regular expression thread',
    );
    if (visited.has(thread.instruction)) {
      continue;
    }
    step(budget);
    visited.add(thread.instruction);
    const current = program[thread.instruction];
    if (!current) {
      syntax('Invalid compiled regular expression');
    }
    switch (current.op) {
      case 'jump':
        pending.push({
          instruction: current.out,
          start: thread.start,
          captures: thread.captures,
        });
        break;
      case 'split':
        pending.push({
          instruction: current.alternate,
          start: thread.start,
          captures: thread.captures,
        });
        pending.push({
          instruction: current.out,
          start: thread.start,
          captures: thread.captures,
        });
        break;
      case 'save': {
        const saved: CaptureState = {
          slot: current.slot,
          position,
          parent: thread.captures,
        };
        pending.push({
          instruction: current.out,
          start: thread.start,
          captures: saved,
        });
        break;
      }
      case 'assert':
        if (assertionMatches(
          current.assertion, position, input,
        )) {
          pending.push({
            instruction: current.out,
            start: thread.start,
            captures: thread.captures,
          });
        }
        break;
      case 'character':
      case 'match':
        target.push(thread);
        break;
    }
  }
}

function offsets(input: readonly number[]): number[] {
  const result = [0];
  let offset = 0;
  for (const codePoint of input) {
    offset += String.fromCodePoint(codePoint).length;
    result.push(offset);
  }
  return result;
}

function captureValues(
  state: CaptureState | undefined,
  slotCount: number,
  budget: MatchBudget,
): number[] {
  const values = Array.from({ length: slotCount }, () => -1);
  const seen = new Set<number>();
  while (state && seen.size < slotCount) {
    step(budget);
    if (!seen.has(state.slot)) {
      values[state.slot] = state.position;
      seen.add(state.slot);
    }
    state = state.parent;
  }
  return values;
}

export class CompiledRegex {
  private readonly instructions: readonly Instruction[];
  private readonly start: number;
  private readonly groupCount: number;
  private readonly groupNames: ReadonlyMap<string, number>;

  constructor(
    instructions: readonly Instruction[],
    start: number,
    groupCount: number,
    groupNames: ReadonlyMap<string, number>,
  ) {
    this.instructions = instructions;
    this.start = start;
    this.groupCount = groupCount;
    this.groupNames = groupNames;
  }

  get stateCount(): number {
    return this.instructions.length;
  }

  test(input: string): boolean {
    const points = codePoints(input);
    const budget = this.budget(points.length);
    return this.find(points, 0, budget) !== undefined;
  }

  matchAll(input: string): Generator<RegexMatch, void, unknown> {
    const points = codePoints(input);
    const charOffsets = offsets(points);
    const budget = this.budget(points.length);
    const find = this.find.bind(this);
    const makeMatch = this.makeMatch.bind(this);
    return (function* (): Generator<RegexMatch, void, unknown> {
      let cursor = 0;
      while (cursor <= points.length) {
        const candidate = find(points, cursor, budget);
        if (!candidate) {
          return;
        }
        yield makeMatch(input, charOffsets, candidate, budget);
        const start = candidate.start;
        const end = candidate.end;
        if (end > start) {
          cursor = end;
        } else if (start < points.length) {
          cursor = start + 1;
        } else {
          return;
        }
      }
    })();
  }

  count(input: string): number {
    const points = codePoints(input);
    const budget = this.budget(points.length);
    let cursor = 0;
    let count = 0;
    for (;;) {
      const candidate = this.find(points, cursor, budget);
      if (!candidate) {
        return count;
      }
      count++;
      if (candidate.end > candidate.start) {
        cursor = candidate.end;
      } else if (candidate.start < points.length) {
        cursor = candidate.start + 1;
      } else {
        return count;
      }
    }
  }

  private budget(inputLength: number): MatchBudget {
    const expected =
      (inputLength + 1) ** 2 *
      (this.instructions.length + 1) *
      inputStepsPerInstruction;
    return {
      limit: Math.min(
        maximumMatchSteps,
        Math.max(minimumMatchStepBudget, expected),
      ),
      used: 0,
    };
  }

  private find(
    input: readonly number[],
    startAt: number,
    budget: MatchBudget,
  ): Candidate | undefined {
    let active: Thread[] = [];
    let saved: Candidate | undefined;
    for (let position = startAt; position <= input.length; position++) {
      const visited = new Set(active.map(({ instruction }) => instruction));
      if (!saved) {
        addThreads(
          active, visited, this.start, position, undefined, position, input,
          this.instructions, budget,
        );
      }
      const matchIndex = active.findIndex(({ instruction }) =>
        this.instructions[instruction]?.op === 'match'
      );
      if (matchIndex >= 0) {
        const match = active[matchIndex];
        if (match) {
          saved = {
            start: match.start,
            captures: match.captures,
            end: position,
          };
        }
        active = active.slice(0, matchIndex);
        if (!active.length) {
          return saved;
        }
      }
      if (position === input.length) {
        return saved;
      }
      const next: Thread[] = [];
      const nextVisited = new Set<number>();
      const codePoint = input[position];
      for (const thread of active) {
        step(budget);
        const instruction = this.instructions[thread.instruction];
        if (
          instruction?.op === 'character' && codePoint !== undefined &&
          instruction.test(codePoint)
        ) {
          addThreads(
            next, nextVisited, instruction.out, thread.start, thread.captures,
            position + 1, input, this.instructions, budget,
          );
        }
      }
      active = next;
      if (!active.length && saved) {
        return saved;
      }
    }
    return saved;
  }

  private makeMatch(
    input: string,
    charOffsets: readonly number[],
    candidate: Candidate,
    budget: MatchBudget,
  ): RegexMatch {
    const result: RegexMatch = [];
    const captures = captureValues(
      candidate.captures, (this.groupCount + 1) * 2, budget,
    );
    const start = candidate.start;
    for (let index = 0; index <= this.groupCount; index++) {
      const from = captures[index * 2];
      const to = captures[index * 2 + 1];
      if (from === undefined || to === undefined || from < 0 || to < 0) {
        result.push(undefined);
      } else {
        const startOffset = requireValue(
          charOffsets[from],
          'Missing regular expression start offset',
        );
        const endOffset = requireValue(
          charOffsets[to],
          'Missing regular expression end offset',
        );
        result.push(input.slice(startOffset, endOffset));
      }
    }
    result.index = requireValue(
      charOffsets[start],
      'Missing regular expression match offset',
    );
    if (this.groupNames.size) {
      const groups = Object.fromEntries(
        Array.from(this.groupNames, ([name, group]) => [name, result[group]]),
      );
      result.groups = groups;
    }
    return result;
  }
}

