import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SqlSession } from '../../../src/index.ts';

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
}

function evaluate(numbers: readonly number[], operators: readonly string[]) {
  let total = 0;
  let term = numbers[0] ?? 0;
  for (const [index, operator] of operators.entries()) {
    const next = numbers[index + 1] ?? 0;
    if (operator === '*') {
      term *= next;
    } else {
      total += term;
      term = next;
    }
  }
  return total + term;
}

test('generated integer expressions follow SQL arithmetic precedence', async () => {
  const random = seededRandom(0x51a7e);
  const cases = Array.from({ length: 128 }, () => {
    const count = 2 + random() % 6;
    const numbers = Array.from({ length: count }, () => random() % 10);
    const operators = Array.from(
      { length: count - 1 },
      () => (random() % 2 === 0 ? '+' : '*'),
    );
    return { numbers, operators };
  });
  const sql = 'VALUES ' + cases.map(({ numbers, operators }) => {
    const [first, ...rest] = numbers;
    const expression = rest.reduce(
      (result, value, index) =>
        `${result} ${operators[index] ?? '+'} ${value}`,
      String(first ?? 0),
    );
    return `(${expression})`;
  }).join(', ');

  const { rows } = await new SqlSession().query(sql);
  assert.deepEqual(
    rows,
    cases.map(({ numbers, operators }) => [evaluate(numbers, operators)]),
  );
});
