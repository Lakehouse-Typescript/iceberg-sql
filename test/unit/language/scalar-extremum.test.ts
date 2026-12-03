import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  greatestLeastCall,
} from '../../../src/expression/scalar-extremum.ts';

test('validates greatest and least arity and orderable types', () => {
  assert.throws(
    () => greatestLeastCall('greatest', ['integer']),
    /GREATEST expects at least two arguments/,
  );
  assert.throws(
    () => greatestLeastCall('least', ['map', 'map']),
    /LEAST expects orderable arguments/,
  );
});
