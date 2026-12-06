import { maximumInstructions, syntax } from './regex-engine-support.ts';
import { requireValue } from '../shared/require-value.ts';
import type {
  Fragment,
  Instruction,
  Node,
  Patch,
} from './regex-engine-support.ts';

export class Compiler {
  private readonly instructions: Instruction[] = [];

  compile(node: Node): {
    instructions: readonly Instruction[];
    start: number;
  } {
    const body = this.node(node);
    const match = this.emit({ op: 'match' });
    const end = this.emit({ op: 'save', slot: 1, out: match });
    this.patch(body.outs, end);
    const start = this.emit({
      op: 'save',
      slot: 0,
      out: body.start,
    });
    return { instructions: this.instructions, start };
  }

  private emit(instruction: Instruction): number {
    if (this.instructions.length >= maximumInstructions) {
      syntax(`Regular expression exceeds ${maximumInstructions} states`);
    }
    this.instructions.push(instruction);
    return this.instructions.length - 1;
  }

  private patch(patches: readonly Patch[], target: number): void {
    for (const { instruction, field } of patches) {
      const current = requireValue(
        this.instructions[instruction],
        'Missing regular expression patch instruction',
      );
      if (current.op === 'match') {
        syntax('Cannot patch a regular expression match instruction');
      }
      if (field === 'out') {
        current.out = target;
      } else {
        if (current.op !== 'split') {
          syntax('Cannot patch an alternate regular expression instruction');
        }
        current.alternate = target;
      }
    }
  }

  private node(node: Node): Fragment {
    switch (node.kind) {
      case 'empty': {
        const start = this.emit({ op: 'jump', out: -1 });
        return { start, outs: [{ instruction: start, field: 'out' }] };
      }
      case 'character': {
        const start = this.emit({
          op: 'character', test: node.test, out: -1,
        });
        return { start, outs: [{ instruction: start, field: 'out' }] };
      }
      case 'assert': {
        const start = this.emit({
          op: 'assert', assertion: node.assertion, out: -1,
        });
        return { start, outs: [{ instruction: start, field: 'out' }] };
      }
      case 'sequence': {
        const [first, ...rest] = node.nodes;
        let result = this.node(first ?? { kind: 'empty' });
        for (const child of rest) {
          result = this.concatenate(result, this.node(child));
        }
        return result;
      }
      case 'alternate': {
        const [first, ...rest] = node.nodes;
        let result = this.node(
          requireValue(first, 'Missing regular expression alternative'),
        );
        for (const child of rest) {
          const next = this.node(child);
          const start = this.emit({
            op: 'split', out: result.start, alternate: next.start,
          });
          result = {
            start,
            outs: [...result.outs, ...next.outs],
          };
        }
        return result;
      }
      case 'group': {
        const body = this.node(node.node);
        const end = this.emit({
          op: 'save', slot: node.index * 2 + 1, out: -1,
        });
        this.patch(body.outs, end);
        const start = this.emit({
          op: 'save', slot: node.index * 2, out: body.start,
        });
        return { start, outs: [{ instruction: end, field: 'out' }] };
      }
      case 'repeat':
        return this.repeat(node);
    }
  }

  private concatenate(left: Fragment, right: Fragment): Fragment {
    this.patch(left.outs, right.start);
    return { start: left.start, outs: right.outs };
  }

  private split(start: number, greedy: boolean): number {
    return this.emit({
      op: 'split',
      out: greedy ? start : -1,
      alternate: greedy ? -1 : start,
    });
  }

  private optional(node: Node, greedy: boolean): Fragment {
    const body = this.node(node);
    const split = this.split(body.start, greedy);
    return {
      start: split,
      outs: [
        ...body.outs,
        { instruction: split, field: greedy ? 'alternate' : 'out' },
      ],
    };
  }

  private star(node: Node, greedy: boolean): Fragment {
    const body = this.node(node);
    const split = this.split(body.start, greedy);
    this.patch(body.outs, split);
    return {
      start: split,
      outs: [{ instruction: split, field: greedy ? 'alternate' : 'out' }],
    };
  }

  private repeat(node: Extract<Node, { kind: 'repeat' }>): Fragment {
    let result = this.node({ kind: 'empty' });
    for (let index = 0; index < node.minimum; index++) {
      result = this.concatenate(result, this.node(node.node));
    }
    if (node.maximum === undefined) {
      result = this.concatenate(result, this.star(node.node, node.greedy));
    } else {
      for (let index = node.minimum; index < node.maximum; index++) {
        result = this.concatenate(
          result, this.optional(node.node, node.greedy),
        );
      }
    }
    return result;
  }
}

