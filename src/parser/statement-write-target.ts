import type { QName } from './ast.ts';
import { qualified } from './token-parser.ts';

export function writeTarget(name: QName): { target: QName; branch?: string } {
  const parts = [
    ...(name.path ?? (name.schema === undefined ? [] : [name.schema])),
    name.name,
  ];
  const suffix = parts.at(-1);
  if (
    parts.length < 2 || suffix === undefined ||
    !suffix.toLowerCase().startsWith('branch_')
  ) {
    return { target: name };
  }
  const branch = suffix.slice('branch_'.length);
  if (!branch) {return { target: name };}
  parts.pop();
  return { target: qualified(parts), branch };
}
