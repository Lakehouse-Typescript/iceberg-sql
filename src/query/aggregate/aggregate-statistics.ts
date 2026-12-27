import {
  bivariateKernel,
  isUnivariateStatistic,
  univariateKernel,
  type StatisticsName,
} from 'spark-typescript/execution';
import { SqlError } from '../../shared/errors.ts';
import { sqlNumber } from '../../values/values.ts';
import {
  eraseAggregateState, type AggregateKernel,
} from './aggregate-functions.ts';

export {
  isStatisticsName, statisticsArity, type StatisticsName,
} from 'spark-typescript/execution';

export function statisticsKernel(
  name: StatisticsName): AggregateKernel<object> {
  if (isUnivariateStatistic(name)) {
    const kernel = univariateKernel(name);
    return eraseAggregateState({
      ...kernel,
      add(state, value) {
        if (value !== null) {kernel.add(state, sqlNumber(value));}
      },
    });
  }
  const kernel = bivariateKernel(name, () => {
    throw new SqlError('DIVISION_BY_ZERO', 'Division by zero');
  });
  return eraseAggregateState({
    ...kernel,
    add(state, value, other) {
      if (value === null || other === null) {return;}
      const x = sqlNumber(other);
      kernel.add(state, sqlNumber(value), x);
    },
  });
}
