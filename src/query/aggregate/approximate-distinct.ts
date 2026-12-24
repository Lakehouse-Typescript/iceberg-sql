import {
  approximateDistinctKernel as createKernel,
  type ApproximateDistinctState,
} from 'spark-typescript/execution';
import type { AggregateKernel } from './aggregate-functions.ts';
import { keyPart } from '../../values/values.ts';

export function approximateDistinctKernel(
  precomputedEstimate?: number,
): AggregateKernel<ApproximateDistinctState> {
  return createKernel(keyPart, precomputedEstimate);
}
