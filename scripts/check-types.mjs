import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { lintDiagnostics } from './lint-diagnostics.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const files = ts.sys.readDirectory(
  root,
  ['.ts', '.tsx', '.mts', '.cts'],
  ['**/node_modules/**'],
  ['src/**/*', 'test/**/*', 'benchmarks/**/*'],
);
const { report, finish } = lintDiagnostics('types');

function configError(diagnostic) {
  throw new Error(
    ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
  );
}

const configPath = fileURLToPath(
  new URL('../tsconfig.check.json', import.meta.url),
);
const config = ts.getParsedCommandLineOfConfigFile(
  configPath,
  {},
  {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: configError,
  },
);
if (!config) {
  throw new Error('Could not read tsconfig.check.json');
}
for (const diagnostic of config.errors) {
  configError(diagnostic);
}
const program = ts.createProgram(config.fileNames, config.options);
for (const diagnostic of ts.getPreEmitDiagnostics(program)) {
  const { file, start, code, messageText } = diagnostic;
  const message = ts.flattenDiagnosticMessageText(messageText, '\n');
  if (!file || start === undefined) {
    configError(diagnostic);
  }
  const { line, character } = file.getLineAndCharacterOfPosition(start);
  report(
    relative(root, file.fileName), line + 1, character + 1, `TS${code}`,
    message,
  );
}
const checker = program.getTypeChecker();
const iteratorTypes = new Map([
  ['AsyncGenerator', 3],
  ['AsyncIterable', 3],
  ['AsyncIterator', 3],
  ['AsyncIterableIterator', 3],
  ['Generator', 3],
  ['Iterable', 3],
  ['Iterator', 3],
  ['IterableIterator', 3],
  ['IteratorResult', 2],
]);
const checkedContainers = new Set([
  ...iteratorTypes.keys(),
  'Array',
  'ReadonlyArray',
  'Promise',
  'PromiseLike',
  'Map',
  'ReadonlyMap',
  'Set',
  'ReadonlySet',
  'AsyncIteratorObject',
  'IteratorObject',
]);

function isUncheckedAny(type) {
  return (
    Boolean(type.flags & ts.TypeFlags.Any) && type.intrinsicName !== 'error'
  );
}

function containsAny(type, seen = new Set()) {
  if (seen.has(type)) {
    return false;
  }
  seen.add(type);
  if (type.flags & ts.TypeFlags.Any) {
    return isUncheckedAny(type);
  }
  if (type.isUnionOrIntersection()) {
    return type.types.some((part) => containsAny(part, seen));
  }
  if (
    type.objectFlags & ts.ObjectFlags.Reference &&
    (checker.isTupleType(type) || checkedContainers.has(type.symbol?.name))
  ) {
    return checker
      .getTypeArguments(type)
      .some((argument) => containsAny(argument, seen));
  }
  return false;
}

for (const path of files.sort()) {
  const name = relative(root, path).replaceAll('\\', '/');
  const checkedSource = program.getSourceFile(path);
  const source =
    checkedSource ??
    ts.createSourceFile(
      name,
      readFileSync(path, 'utf8'),
      ts.ScriptTarget.Latest,
    );

  function reportRule(node, rule, message) {
    const { line, character } = source.getLineAndCharacterOfPosition(
      node.getStart(source),
    );
    report(name, line + 1, character + 1, rule, message);
  }

  function checkAnyTransfer(value, destination) {
    if (!isUncheckedAny(checker.getTypeAtLocation(value))) {
      return;
    }
    const type = destination
      ? checker.getTypeAtLocation(destination)
      : checker.getContextualType(value);
    if (type && !(type.flags & (ts.TypeFlags.Unknown | ts.TypeFlags.Any))) {
      reportRule(
        value, 'any-transfer',
        'Narrow any from unknown before using it as a concrete type',
      );
    }
  }

  function visit(node) {
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      reportRule(node, 'explicit-any', 'Explicit any is disallowed');
    }
    let typeName;
    if (ts.isTypeReferenceNode(node)) {
      typeName = node.typeName;
    } else if (ts.isExpressionWithTypeArguments(node)) {
      typeName = node.expression;
    } else {
      typeName = undefined;
    }
    if (typeName && ts.isIdentifier(typeName)) {
      const arity = iteratorTypes.get(typeName.text);
      if (arity !== undefined && (node.typeArguments?.length ?? 0) < arity) {
        reportRule(
          node, 'iterator-arguments',
          `Specify all ${typeName.text} type arguments`,
        );
      }
    }
    if (checkedSource) {
      let target;
      if (
        ts.isPropertyAccessExpression(node) ||
        ts.isElementAccessExpression(node) ||
        ts.isCallExpression(node) ||
        ts.isNewExpression(node)
      ) {
        target = node.expression;
      } else if (ts.isTaggedTemplateExpression(node)) {
        target = node.tag;
      } else {
        target = undefined;
      }
      if (target && isUncheckedAny(checker.getTypeAtLocation(target))) {
        reportRule(node, 'any-access', 'Member access or invocation uses any');
      }
      if (
        (ts.isSpreadAssignment(node) || ts.isSpreadElement(node)) &&
        containsAny(checker.getTypeAtLocation(node.expression))
      ) {
        reportRule(node, 'any-spread', 'Spread contains any');
      }
      let propertyValue;
      if (ts.isPropertyAssignment(node)) {
        propertyValue = node.initializer;
      } else if (ts.isShorthandPropertyAssignment(node)) {
        propertyValue = node.name;
      } else {
        propertyValue = undefined;
      }
      if (
        propertyValue &&
        containsAny(checker.getTypeAtLocation(propertyValue))
      ) {
        reportRule(
          propertyValue, 'any-property', 'Property value contains any',
        );
      }
      if (
        (ts.isVariableDeclaration(node) ||
          ts.isParameter(node) ||
          ts.isPropertyDeclaration(node)) &&
        node.initializer
      ) {
        checkAnyTransfer(node.initializer, node.name);
      }
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      ) {
        checkAnyTransfer(node.right, node.left);
      }
      if (ts.isReturnStatement(node) && node.expression) {
        checkAnyTransfer(node.expression);
      }
      if (ts.isArrowFunction(node) && !ts.isBlock(node.body)) {
        checkAnyTransfer(node.body);
      }
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        for (const argument of node.arguments ?? []) {
          checkAnyTransfer(argument);
        }
      }
      if (
        (ts.isVariableDeclaration(node) ||
          ts.isBindingElement(node) ||
          ts.isParameter(node) ||
          ts.isPropertyDeclaration(node)) &&
        ts.isIdentifier(node.name) &&
        containsAny(checker.getTypeAtLocation(node.name))
      ) {
        reportRule(node.name, 'any-binding', 'Binding contains any');
      }
      if (ts.isFunctionLike(node) && node.body) {
        const signature = checker.getSignatureFromDeclaration(node);
        if (
          signature &&
          containsAny(checker.getReturnTypeOfSignature(signature))
        ) {
          reportRule(
            node.name ?? node, 'any-return',
            'Function return type contains any',
          );
        }
      }
    }
    if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
      reportRule(node, 'type-assertion', 'Type assertions are disallowed');
    }
    if (ts.isNonNullExpression(node)) {
      reportRule(
        node, 'non-null-assertion', 'Non-null assertions are disallowed',
      );
    }
    if (
      (ts.isPropertyDeclaration(node) || ts.isVariableDeclaration(node)) &&
      node.exclamationToken
    ) {
      reportRule(
        node.exclamationToken, 'definite-assignment-assertion',
        'Definite assignment assertions are disallowed',
      );
    }
    ts.forEachChild(node, visit);
  }

  visit(source);
}

finish();
