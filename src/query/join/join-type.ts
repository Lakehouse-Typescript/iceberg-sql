import type { PartitionJoinMode } from 'spark-typescript/execution';
import type { JoinType } from '../../parser/ast.ts';

export function isLeftOnlyJoin(type: JoinType | undefined): boolean {
  return type === 'SEMI JOIN' || type === 'ANTI JOIN';
}

export function nullExtendsLeftInput(type: JoinType): boolean {
  return type === 'RIGHT JOIN' || type === 'FULL JOIN';
}

export function nullExtendsRightInput(type: JoinType): boolean {
  return type === 'LEFT JOIN' || type === 'FULL JOIN';
}

export const joinModes: Record<JoinType, PartitionJoinMode> = {
  'INNER JOIN': 'inner',
  'CROSS JOIN': 'inner',
  'LEFT JOIN': 'left',
  'RIGHT JOIN': 'right',
  'FULL JOIN': 'full',
  'SEMI JOIN': 'semi',
  'ANTI JOIN': 'anti',
};
