import { membershipInput } from '../query-plan/cte-membership.ts';
import { filterCteGroups } from '../query-plan/cte-group-filter.ts';
import { invalidArgument } from '../shared/errors.ts';
import {
  addUniqueIdentifier,
  identifierKey,
} from '../parser/identifiers.ts';
import type { SelectStatement, WithStatement } from '../parser/ast.ts';
import type { Relation } from '../query-plan/plan.ts';
import type { SqlRow } from '../values/values.ts';
import { recursiveRelation, recursiveTerms } from './recursive-cte.ts';
import {
  recursiveReferences,
  tableReferenceCount,
} from './table-references.ts';
import { rename, reuse } from './session-relations.ts';
import type { ResolvedSqlLimits } from '../runtime/limits.ts';

type CommonTables = ReadonlyMap<string, Relation>;
type CteBinding = WithStatement['bind'][number];
type PlanStatement = (
  statement: SelectStatement,
  parameters: SqlRow,
  tables: CommonTables,
) => Relation;

interface RecursiveCteCache {
  readonly name: string;
  readonly dependentNames: Set<string>;
}

export class SessionCtePlanner {
  readonly #plan: PlanStatement;
  readonly #limits: ResolvedSqlLimits;
  readonly #recursiveCteCaches: RecursiveCteCache[] = [];
  readonly #recursiveCteRelations = new WeakMap<object, Relation>();

  constructor(plan: PlanStatement, limits: ResolvedSqlLimits) {
    this.#plan = plan;
    this.#limits = limits;
  }

  plan(
    statement: WithStatement,
    parameters: SqlRow,
    tables: CommonTables,
  ): Relation {
    const scoped = new Map(tables);
    const current = new Set<string>();
    for (const [index, binding] of statement.bind.entries()) {
      const { alias, statement: query } = binding;
      const key = identifierKey(alias.name);
      if (!addUniqueIdentifier(current, alias.name)) {
        throw invalidArgument('Duplicate CTE: ' + alias.name);
      }
      const recursive =
        statement.recursive && recursiveTerms(query, alias.name);
      if (recursive) {
        scoped.set(
          key,
          this.#recursiveCte(
            binding,
            key,
            new Map(scoped),
            recursive,
            parameters,
          ),
        );
      } else {
        scoped.set(
          key,
          this.#commonTable(statement, index, binding, parameters, scoped),
        );
      }
    }
    return this.#plan(statement.in, parameters, scoped);
  }

  #recursiveCte(
    binding: CteBinding,
    key: string,
    prior: Map<string, Relation>,
    terms: NonNullable<ReturnType<typeof recursiveTerms>>,
    parameters: SqlRow,
  ): Relation {
    const { alias, columns, maxRecursionLevel } = binding;
    const dependsOnRecursion = this.#recursiveCteCaches.some((cache) => {
      const dependent = recursiveReferences(terms.anchor, cache.name).found ||
        recursiveReferences(terms.step, cache.name).found ||
        [...cache.dependentNames].some(
          (name) =>
            tableReferenceCount(terms.anchor, name) !== 0 ||
            tableReferenceCount(terms.step, name) !== 0,
        );
      if (dependent) {
        cache.dependentNames.add(alias.name);
      }
      return dependent;
    });
    const cached = !dependsOnRecursion && this.#recursiveCteCaches.length
      ? this.#recursiveCteRelations.get(binding)
      : undefined;
    if (cached) {
      return cached;
    }
    const cache = { name: alias.name, dependentNames: new Set<string>() };
    this.#recursiveCteCaches.push(cache);
    let anchor: Relation;
    try {
      anchor = rename(
        this.#plan(terms.anchor, parameters, prior), alias.name, columns,
      );
    } finally {
      this.#recursiveCteCaches.pop();
    }
    if (columns && columns.length !== anchor.columns.length) {
      throw invalidArgument(
        `Recursive CTE ${alias.name} requires one alias per output column`,
      );
    }
    const planStep = (previous: Relation) => {
      this.#recursiveCteCaches.push(cache);
      try {
        return this.#plan(
          terms.step,
          parameters,
          new Map(prior).set(key, previous),
        );
      } finally {
        this.#recursiveCteCaches.pop();
      }
    };
    const relation = recursiveRelation(
      alias.name,
      anchor,
      planStep,
      this.#limits,
      maxRecursionLevel,
      terms.all,
    );
    const persistent =
      !dependsOnRecursion && this.#recursiveCteCaches.length > 0;
    const reusable = persistent ? reuse(relation, false, true) : relation;
    if (persistent) {
      this.#recursiveCteRelations.set(binding, reusable);
    }
    return reusable;
  }

  #commonTable(
    statement: WithStatement,
    index: number,
    binding: CteBinding,
    parameters: SqlRow,
    scoped: Map<string, Relation>,
  ): Relation {
    const { alias, columns, statement: query } = binding;
    const dependsOnRecursion = this.#recursiveCteCaches.some((cache) => {
      const dependent = recursiveReferences(query, cache.name).found ||
        [...cache.dependentNames].some(
          (name) => tableReferenceCount(query, name) !== 0,
        );
      if (dependent) {
        cache.dependentNames.add(alias.name);
      }
      return dependent;
    });
    const cached = !dependsOnRecursion && this.#recursiveCteCaches.length
      ? this.#recursiveCteRelations.get(binding)
      : undefined;
    const relation = cached ?? rename(
      this.#plan(query, parameters, scoped), alias.name, columns,
    );
    const references = tableReferenceCount(statement.in, alias.name) +
      statement.bind.slice(index + 1).reduce(
        (count, next) =>
          count + tableReferenceCount(next.statement, alias.name),
        0,
      );
    const usedInRecursiveStep = statement.recursive &&
      statement.bind.slice(index + 1).some((next) => {
        const terms = recursiveTerms(next.statement, next.alias.name);
        return terms !== undefined &&
          tableReferenceCount(terms.step, alias.name) !== 0;
      });
    const recursiveCache =
      !dependsOnRecursion && this.#recursiveCteCaches.length > 0;
    const persistent = recursiveCache || usedInRecursiveStep;
    let reusable: Relation;
    if (persistent) {
      reusable = cached ?? reuse(relation, false, true);
    } else if (references === 1) {
      reusable = relation;
    } else if (statement.recursive || references === 0) {
      reusable = reuse(relation);
    } else {
      const filtered = filterCteGroups(
        query, statement.in, alias.name, references, relation.columns,
      );
      const input = filtered
        ? rename(this.#plan(filtered, parameters, scoped), alias.name, columns)
        : membershipInput(relation, statement.in, alias.name, references);
      reusable = reuse(input);
    }
    if (recursiveCache && !cached) {
      this.#recursiveCteRelations.set(binding, reusable);
    }
    return reusable;
  }
}
