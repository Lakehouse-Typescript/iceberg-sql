import { Parser } from './regex-engine-parser.ts';
import { Compiler } from './regex-engine-compiler.ts';
import { CompiledRegex } from './regex-engine-runtime.ts';
import type { RegexFlags } from './regex-engine-support.ts';

export { CompiledRegex } from './regex-engine-runtime.ts';
export type { RegexFlags, RegexMatch } from './regex-engine-support.ts';

interface CachedRegex {
  readonly regex: CompiledRegex;
  readonly states: number;
}

const maximumCachedEntries = 64;
const maximumCachedStates = 32_768;
const regexCache = new Map<string, CachedRegex>();
let cachedStates = 0;

export function compileRegex(
  source: string,
  flags: RegexFlags = {
    ignoreCase: false,
    unicodeCase: false,
    multiline: false,
    dotAll: false,
  },
): CompiledRegex {
  const mode = [
    flags.ignoreCase,
    flags.unicodeCase,
    flags.multiline,
    flags.dotAll,
  ].map((enabled) => enabled ? '1' : '0').join('');
  const key = `${mode}\u0000${source}`;
  const cached = regexCache.get(key);
  if (cached) {
    regexCache.delete(key);
    regexCache.set(key, cached);
    return cached.regex;
  }
  const parser = new Parser(source, flags);
  const { node, groupCount } = parser.parse();
  const compiler = new Compiler();
  const { instructions, start } = compiler.compile(node);
  const compiled = new CompiledRegex(
    instructions, start, groupCount, parser.groupNames,
  );
  if (compiled.stateCount > maximumCachedStates) {
    return compiled;
  }
  while (
    regexCache.size >= maximumCachedEntries ||
    cachedStates > maximumCachedStates - compiled.stateCount
  ) {
    const oldestKey = regexCache.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    const oldest = regexCache.get(oldestKey);
    if (oldest) {
      cachedStates -= oldest.states;
    }
    regexCache.delete(oldestKey);
  }
  regexCache.set(key, { regex: compiled, states: compiled.stateCount });
  cachedStates += compiled.stateCount;
  return compiled;
}
