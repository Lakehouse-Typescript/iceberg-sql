import { profiled } from '../runtime/profile.ts';
import type { Relation } from './plan.ts';

export function singleRow(): Relation {
  return profiled({
    columns: [],
    estimatedRows: 1,
    plan: { operator: 'Values' },
    async *rows() {
      yield [];
    },
  });
}
