import { invalidArgument, SqlError } from '../shared/errors.ts';
import {
  arity,
  requireType,
  strict,
  stringArgumentTypes,
} from './scalar-signature.ts';
import type { ScalarCall } from './scalar-signature.ts';
import { requireValue } from '../shared/require-value.ts';
import {
  isIntervalType,
} from '../values/interval.ts';
import {
  maximumDecimalPrecision, maximumSigned64, minimumSigned64, signed32Bits,
  signed64LimitNumber,
} from '../values/constants.ts';
import {
  arithmetic,
  arithmeticType,
  castInteger,
  compare,
  decimal,
  equal,
  isDecimal,
  isList,
  power10,
  promoteValue,
  sqlNumber,
  sqlString,
} from '../values/values.ts';
import { castFloating } from '../values/values-string.ts';
import type { SqlType, SqlValue } from '../values/values.ts';
import type { DecimalType } from '../values/decimal-type.ts';
import { regexCall } from './spark-regex.ts';
import { stringCall } from './spark-string.ts';
import { sparkHashCall } from './spark-hash.ts';
import { sparkDateScalar } from './spark-scalar-date.ts';
import {
  sparkIntegerTypes,
  sparkNumericTypes,
} from './spark-scalar-types.ts';
import { sequenceCall } from './spark-sequence.ts';
import type { IcebergFieldType } from '../table-source/source.ts';

const numericOrInterval = new Set<SqlType>([
  ...sparkNumericTypes,
  'calendar_interval',
  'interval year', 'interval year to month', 'interval month',
  'interval day', 'interval day to hour', 'interval day to minute',
  'interval day to second', 'interval hour', 'interval hour to minute',
  'interval hour to second', 'interval minute', 'interval minute to second',
  'interval second',
]);
const arrayTypes = new Set<SqlType>(['list', 'unknown']);
function collectionCall(
  name: string,
  args: readonly SqlType[],
  argumentNames?: readonly string[],
): ScalarCall | undefined {
  if (name === 'array') {
    return {
      type: 'list',
      evaluate: (values) => ({ kind: 'list', elements: values }),
    };
  }
  if (name === 'struct') {
    return {
      type: 'struct',
      evaluate: (values) => ({
        kind: 'struct',
        fields: Object.fromEntries(
          values.map((value, index) => [
            argumentNames?.[index] ?? `col${index + 1}`,
            value,
          ]),
        ),
      }),
    };
  }
  if (name === 'named_struct') {
    arity(name, args, 2, Number.MAX_SAFE_INTEGER);
    if (args.length % 2 !== 0) {
      throw invalidArgument('NAMED_STRUCT expects name/value pairs');
    }
    requireType(
      name,
      args.filter((_, index) => index % 2 === 0),
      stringArgumentTypes,
      'string field names',
    );
    return {
      type: 'struct',
      evaluate(values) {
        const names = new Set<string>();
        const entries: [string, SqlValue][] = [];
        for (let index = 0; index < values.length; index += 2) {
          const name = values[index];
          if (typeof name !== 'string') {
            throw invalidArgument('NAMED_STRUCT field names must be strings');
          }
          if (names.has(name)) {
            throw invalidArgument('NAMED_STRUCT field names must be unique');
          }
          names.add(name);
          entries.push([name, values[index + 1] ?? null]);
        }
        return { kind: 'struct', fields: Object.fromEntries(entries) };
      },
    };
  }
  if (name === 'map') {
    if (args.length % 2 !== 0) {
      throw invalidArgument('MAP expects key/value pairs');
    }
    return {
      type: 'map',
      evaluate(values) {
        const entries: [SqlValue, SqlValue][] = [];
        for (let index = 0; index < values.length; index += 2) {
          const key = values[index];
          if (key === null || key === undefined) {
            throw invalidArgument('MAP keys cannot be NULL');
          }
          if (entries.some(([existing]) => equal(existing, key) === true)) {
            throw invalidArgument('MAP keys must be unique');
          }
          entries.push([key, values[index + 1] ?? null]);
        }
        return { kind: 'map', entries };
      },
    };
  }
  if (name === 'array_remove') {
    arity(name, args, 2);
    requireType(
      name, args.slice(0, 1), arrayTypes, 'array',
    );
    return strict('list', ([array, sought]) => {
      const input = requireValue(array, 'Missing ARRAY_REMOVE array');
      const value = requireValue(sought, 'Missing ARRAY_REMOVE value');
      if (!isList(input)) {
        throw invalidArgument('ARRAY_REMOVE expects an array');
      }
      return {
        kind: 'list',
        elements: input.elements.filter((element) =>
          equal(element, value) !== true,
        ),
      };
    });
  }
  if (name === 'array_contains') {
    arity(name, args, 2);
    requireType(name, args.slice(0, 1), arrayTypes, 'array');
    return strict('boolean', ([array, sought]) => {
      const arrayValue = requireValue(array, 'Missing array argument');
      const soughtValue = requireValue(sought, 'Missing sought value');
      if (!isList(arrayValue)) {
        throw invalidArgument('ARRAY_CONTAINS expects an array');
      }
      let containsNull = false;
      for (const item of arrayValue.elements) {
        if (item === null) {
          containsNull = true;
        } else if (equal(item, soughtValue) === true) {
          return true;
        }
      }
      return containsNull ? null : false;
    });
  }
}

function floating(value: Exclude<SqlValue, null>): number {
  return typeof value === 'string' ? castFloating(value) : sqlNumber(value);
}

function scaleFloorOrCeil(
  value: Exclude<SqlValue, null>,
  ceil: boolean,
  places: number,
): SqlValue {
  const input = isDecimal(value) ? value : decimal(sqlString(value));
  if (places >= input.scale) {
    return input;
  }
  if (places < -maximumDecimalPrecision) {
    if (
      (ceil && input.coefficient > 0n) ||
      (!ceil && input.coefficient < 0n)
    ) {
      throw new SqlError(
        'NUMERIC_OUT_OF_RANGE',
        'Decimal exceeds target precision',
      );
    }
    return decimal(0n);
  }
  const unit = power10(input.scale - places);
  const remainder = input.coefficient % unit;
  let rounded = input.coefficient / unit;
  if (ceil && remainder > 0n) {
    rounded++;
  }
  if (!ceil && remainder < 0n) {
    rounded--;
  }
  return places < 0
    ? decimal(rounded * power10(-places))
    : decimal(rounded, places);
}

function floorOrCeil(
  value: Exclude<SqlValue, null>,
  ceil: boolean,
): SqlValue {
  if (isDecimal(value)) {
    const divisor = power10(value.scale);
    const remainder = value.coefficient % divisor;
    let adjustment = 0n;
    if (ceil && remainder > 0n) {
      adjustment = 1n;
    } else if (!ceil && remainder < 0n) {
      adjustment = -1n;
    }
    return decimal(value.coefficient / divisor + adjustment);
  }
  if (typeof value === 'bigint') {
    return value;
  }
  const result = (ceil ? Math.ceil : Math.floor)(floating(value));
  if (Number.isNaN(result)) {
    return 0n;
  }
  if (result >= signed64LimitNumber) {
    return maximumSigned64;
  }
  return result <= Number(minimumSigned64) ? minimumSigned64 : BigInt(result);
}

function pmodCall(args: readonly SqlType[]): ScalarCall {
  arity('pmod', args, 2);
  requireType('pmod', args, sparkNumericTypes, 'numeric');
  const leftType = requireValue(args[0], 'Missing first pmod type');
  const rightType = requireValue(args[1], 'Missing second pmod type');
  const type = arithmeticType('%', leftType, rightType);
  return strict(type, ([left, right]) => {
    const dividend = promoteValue(
      requireValue(left, 'Missing first pmod value'),
      type,
    );
    const divisor = promoteValue(
      requireValue(right, 'Missing second pmod value'),
      type,
    );
    const remainder = arithmetic('%', dividend, divisor, type);
    if (remainder === null) {
      return null;
    }
    if (compare(remainder, 0) >= 0 || compare(divisor, 0) < 0) {
      return remainder;
    }
    return arithmetic('+', remainder, divisor, type);
  });
}

function tryDivideCall(
  args: readonly SqlType[],
  resultDecimal?: DecimalType,
): ScalarCall {
  arity('try_divide', args, 2);
  requireType(
    'try_divide', args.slice(0, 1), numericOrInterval, 'numeric or interval',
  );
  requireType(
    'try_divide', args.slice(1), sparkNumericTypes, 'numeric divisor',
  );
  const leftType = requireValue(args[0], 'Missing dividend type');
  const inputRightType = requireValue(args[1], 'Missing divisor type');
  const rightType = inputRightType === 'string' ? 'double' : inputRightType;
  const type = arithmeticType('/', leftType, rightType);
  return strict(type, ([left, right]) => {
    const dividend = isIntervalType(leftType)
      ? requireValue(left, 'Missing dividend')
      : promoteValue(requireValue(left, 'Missing dividend'), type);
    const divisor = promoteValue(
      requireValue(right, 'Missing divisor'), rightType,
    );
    if (
      (isDecimal(divisor) && divisor.coefficient === 0n) ||
      divisor === 0 || divisor === 0n
    ) {
      return null;
    }
    return arithmetic('/', dividend, divisor, type, resultDecimal);
  });
}

function floorCeilCall(
  name: string,
  args: readonly SqlType[],
): ScalarCall {
  arity(name, args, 1, 2);
  requireType(name, args.slice(0, 1), sparkNumericTypes, 'numeric');
  if (args.length === 2) {
    requireType(name, args.slice(1), sparkIntegerTypes, 'integer');
    return strict('decimal', ([value, scale]) => {
      const places = requireValue(scale, 'Missing rounding scale');
      const position = Number(castInteger(places, signed32Bits));
      return scaleFloorOrCeil(
        requireValue(value, 'Missing rounding operand'),
        name !== 'floor',
        position,
      );
    });
  }
  return strict(
    args[0] === 'decimal' ? 'decimal' : 'bigint',
    ([value]) =>
      floorOrCeil(
        requireValue(value, 'Missing rounding operand'),
        name !== 'floor',
      ),
  );
}


function signCall(name: string, args: readonly SqlType[]): ScalarCall {
  arity(name, args, 1);
  requireType(name, args, sparkNumericTypes, 'numeric');
  return strict('double', ([value]) => Math.sign(floating(
    requireValue(value, `Missing ${name} value`),
  )));
}

function isNanCall(args: readonly SqlType[]): ScalarCall {
  arity('isnan', args, 1);
  requireType('isnan', args, sparkNumericTypes, 'numeric');
  return strict('boolean', ([value]) => {
    const input = requireValue(value, 'Missing isnan argument');
    return Number.isNaN(
      typeof input === 'string' ? castFloating(input) : sqlNumber(input),
    );
  });
}

export function sparkScalar(
  name: string,
  args: readonly SqlType[],
  maxStringLength?: number,
  floatArguments?: readonly boolean[],
  decimalResultType?: DecimalType,
  argumentNames?: readonly string[],
  argumentFields?: readonly (IcebergFieldType | undefined)[],
): ScalarCall | undefined {
  const hash = sparkHashCall(name, args, argumentFields);
  if (hash) {
    return hash;
  }
  const collection = collectionCall(name, args, argumentNames);
  if (collection) {
    return collection;
  }
  const dateCall = sparkDateScalar(name, args);
  if (dateCall) {
    return dateCall;
  }
  switch (name) {
    case 'pmod':
      return pmodCall(args);
    case 'try_divide':
      return tryDivideCall(args, decimalResultType);
    case 'floor':
    case 'ceil':
    case 'ceiling':
      return floorCeilCall(name, args);
    case 'sqrt':
    case 'ln':
    case 'exp':
      arity(name, args, 1);
      requireType(name, args, sparkNumericTypes, 'numeric');
      return strict('double', ([value]) => {
        const number = floating(requireValue(value, `Missing ${name} value`));
        if (name === 'sqrt') {
          return Math.sqrt(number);
        }
        if (name === 'ln') {
          return number <= 0 ? null : Math.log(number);
        }
        return Math.exp(number);
      });
    case 'pow':
    case 'power':
      arity(name, args, 2);
      requireType(name, args, sparkNumericTypes, 'numeric');
      return strict('double', ([x, y]) =>
        Math.pow(
          floating(requireValue(x, 'Missing base')),
          floating(requireValue(y, 'Missing exponent')),
        ),
      );
    case 'sign':
    case 'signum':
      return signCall(name, args);
    case 'isnan':
      return isNanCall(args);
    case 'sequence':
      return sequenceCall(args);
    default:
      return stringCall(
        name, args, maxStringLength, floatArguments, argumentFields,
      ) ??
        regexCall(name, args, maxStringLength, floatArguments);
  }
}
