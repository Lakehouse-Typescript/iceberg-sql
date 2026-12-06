import type { QName } from './ast.ts';
import { identifierKey } from './identifiers.ts';
import { qualified } from './token-parser.ts';

export function writeTarget(name: QName): { target: QName; branch?: string } {
  const parts = [
    ...(name.path ?? (name.schema === undefined ? [] : [name.schema])),
    name.name,
  ];
  const suffix = name.name;
  if (
    parts.length < 2 || !identifierKey(suffix).startsWith('branch_')
  ) {
    return { target: name };
  }
  const branch = suffix.slice('branch_'.length);
  if (!branch) {return { target: name };}
  parts.pop();
  return {
    target: {
      ...name,
      branchFallback: { target: qualified(parts), branch },
    },
    branch,
  };
}
