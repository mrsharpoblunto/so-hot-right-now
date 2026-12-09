import { READ, WRITE } from "./helpers.mjs";
import { resolveOptions } from "./options.mjs";
import { createSyntax } from "./syntax.mjs";

// Map project interface and type members to the class members, object properties, and
// forwarded interface contracts that implement them.
export function buildImplementations(analysis, syntax, sourceFiles, isProjectSource) {
  const { ts, checker } = analysis;
  const found = new Map();
  const storedMembers = new Map();
  const forwarded = new Map();

  const signature = (decl) =>
    (ts.isPropertySignature(decl) || ts.isMethodSignature(decl)) &&
    isProjectSource(decl.getSourceFile());

  const supplied = (member) =>
    ts.isShorthandPropertyAssignment(member)
      ? checker.getShorthandAssignmentValueSymbol(member)?.valueDeclaration
      : member;

  const add = (type, name, implementation, site) => {
    if (!implementation) return;
    const target = syntax.bodyOf(implementation);
    const parameter =
      !target &&
      site &&
      (ts.isParameter(implementation)
        ? implementation
        : syntax.forwardedParameter(implementation.initializer));
    if (!target && !parameter) return;
    for (const member of type.getProperty(name)?.declarations ?? [])
      if (!syntax.bodyOf(member) && signature(member)) {
        if (parameter) {
          if (!storedMembers.has(member)) storedMembers.set(member, []);
          storedMembers.get(member).push({ site, parameter });
        } else {
          if (!found.has(member)) found.set(member, new Set());
          found.get(member).add(target);
        }
      }
  };

  // A value can acquire an interface at a call or assignment without an implements clause.
  const pairs = new Map();
  const bind = (actual, expected) => {
    if (expected.isUnion() || expected.isIntersection()) {
      for (const part of expected.types) bind(actual, part);
      return;
    }
    if (actual.isUnion()) {
      for (const part of actual.types) bind(part, expected);
      return;
    }
    if (
      actual === expected ||
      !(expected.flags & ts.TypeFlags.Object) ||
      !actual
        .getSymbol()
        ?.declarations?.some(
          (decl) =>
            isProjectSource(decl.getSourceFile()) &&
            (ts.isClassLike(decl) ||
              ts.isObjectLiteralExpression(decl) ||
              ts.isInterfaceDeclaration(decl) ||
              ts.isTypeLiteralNode(decl)),
        )
    )
      return;
    let seen = pairs.get(actual);
    if (!seen) pairs.set(actual, (seen = new Set()));
    if (seen.has(expected)) return;
    seen.add(expected);
    let compatible;
    for (const contract of expected.getProperties()) {
      const targets = contract.declarations?.filter(signature);
      if (!targets?.length) continue;
      const name = contract.getName();
      for (const member of actual.getProperty(name)?.declarations ?? []) {
        if (targets.includes(member)) continue;
        const implementation = supplied(member);
        if (!implementation || !(syntax.bodyOf(implementation) || signature(member))) continue;
        compatible ??= checker.isTypeAssignableTo(actual, expected);
        if (!compatible) return;
        if (signature(member)) {
          for (const target of targets) {
            if (!forwarded.has(target)) forwarded.set(target, new Set());
            forwarded.get(target).add(member);
          }
        } else {
          add(expected, name, implementation);
        }
      }
    }
  };

  const bindExpression = (value) => {
    if (ts.isConditionalExpression(value)) {
      bindExpression(value.whenTrue);
      bindExpression(value.whenFalse);
    } else if (ts.isParenthesizedExpression(value)) {
      bindExpression(value.expression);
    } else if (
      ts.isIdentifier(value) ||
      ts.isPropertyAccessExpression(value) ||
      ts.isElementAccessExpression(value) ||
      ts.isNewExpression(value) ||
      ts.isCallExpression(value) ||
      ts.isObjectLiteralExpression(value)
    ) {
      const expected = checker.getContextualType(value);
      if (expected) bind(checker.getTypeAtLocation(value), expected);
    }
  };

  const visit = (node) => {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      for (const argument of node.arguments ?? []) bindExpression(argument);
    } else if (
      (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) &&
      node.type &&
      node.initializer
    ) {
      bindExpression(node.initializer);
    } else if (ts.isReturnStatement(node) && node.expression) {
      bindExpression(node.expression);
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      bindExpression(node.right);
    } else if (ts.isPropertyAssignment(node)) {
      bindExpression(node.initializer);
    } else if (ts.isArrayLiteralExpression(node)) {
      for (const element of node.elements) bindExpression(element);
    }
    if (ts.isObjectLiteralExpression(node)) {
      const type = checker.getContextualType(node);
      if (type)
        for (const property of node.properties) {
          if (!property.name || !ts.isIdentifier(property.name)) continue;
          add(type, property.name.text, supplied(property), node);
        }
    }
    if (ts.isClassLike(node))
      for (const clause of node.heritageClauses ?? [])
        for (const heritage of clause.types) {
          const type = checker.getTypeAtLocation(heritage);
          for (const member of node.members)
            if (member.name && ts.isIdentifier(member.name)) add(type, member.name.text, member);
        }
    ts.forEachChild(node, visit);
  };

  for (const sourceFile of sourceFiles) if (isProjectSource(sourceFile)) visit(sourceFile);

  // Propagate implementations across forwarded interface-to-interface contracts.
  for (const [target, sources] of forwarded) {
    const visited = new Set([target]);
    const pending = [...sources];
    const bodies = new Set(found.get(target));
    const stored = new Set(storedMembers.get(target));
    while (pending.length) {
      const member = pending.pop();
      if (visited.has(member)) continue;
      visited.add(member);
      for (const body of found.get(member) ?? []) bodies.add(body);
      for (const parameter of storedMembers.get(member) ?? []) stored.add(parameter);
      for (const next of forwarded.get(member) ?? []) pending.push(next);
    }
    if (bodies.size) found.set(target, bodies);
    if (stored.size) storedMembers.set(target, [...stored]);
  }

  return { implemented: found, storedMembers };
}

export function buildTargetsResolver(analysis, syntax, implemented, storedMembers) {
  const { ts, checker, helpers } = analysis;
  const { accessKind, isLibraryDeclaration, resolvedDeclaration, symbolAt } = helpers;

  const memberOf = (declaration) =>
    ts.isFunctionTypeNode(declaration) && ts.isPropertySignature(declaration.parent)
      ? declaration.parent
      : declaration;

  const calleeName = (expression) =>
    ts.isPropertyAccessExpression(expression)
      ? expression.name
      : ts.isElementAccessExpression(expression)
        ? expression.argumentExpression
        : expression;

  const isUnionReceiver = (expression) => checker.getTypeAtLocation(expression).isUnion();

  const addBodies = (declarations, targets, storedCallbacks) => {
    for (const declaration of declarations ?? []) {
      const target = syntax.bodyOf(declaration);
      if (target) targets.push(target);
      const member = memberOf(declaration);
      for (const implementation of implemented.get(member) ?? []) targets.push(implementation);
      if (storedCallbacks)
        for (const { site, parameter } of storedMembers.get(member) ?? [])
          for (const body of storedCallbacks(site, parameter)) targets.push(body);
    }
  };

  return (node, storedCallbacks) => {
    const targets = [];
    if (ts.isCallExpression(node)) {
      // A function that hot code passes to a call can run in the hot path.
      for (const argument of node.arguments)
        if (
          (ts.isIdentifier(argument) || ts.isPropertyAccessExpression(argument)) &&
          checker.getTypeAtLocation(argument).getCallSignatures().length > 0
        )
          addBodies(symbolAt(calleeName(argument))?.declarations, targets);
      const declaration = resolvedDeclaration(node);
      const callee = calleeName(node.expression);
      // An interface member such as `level.draw` reaches its implementations.
      if (declaration && !isLibraryDeclaration(declaration))
        addBodies([declaration], targets, storedCallbacks);
      if (
        !declaration ||
        isLibraryDeclaration(declaration) ||
        ts.isFunctionTypeNode(declaration) ||
        ts.isCallSignatureDeclaration(declaration) ||
        (callee !== node.expression && isUnionReceiver(node.expression.expression))
      )
        addBodies(symbolAt(callee)?.declarations, targets, storedCallbacks);
    } else if (
      ts.isPropertyAccessExpression(node) &&
      !(node.parent && ts.isCallExpression(node.parent) && node.parent.expression === node)
    ) {
      const access = accessKind(node);
      for (const declaration of symbolAt(node.name)?.declarations ?? [])
        for (const accessor of [declaration, ...(implemented.get(declaration) ?? [])])
          if (
            accessor.body &&
            ((access & READ && ts.isGetAccessorDeclaration(accessor)) ||
              (access & WRITE && ts.isSetAccessorDeclaration(accessor)))
          )
            targets.push(accessor);
    }
    return targets;
  };
}

// Standalone call-graph resolver for project tools that follow calls, interface
// implementations, and getters or setters without running the hot-path rules.
export function createCallGraph(analysis, options) {
  const settings = resolveOptions(options, {});
  const syntax = createSyntax(analysis, settings.functionHooks);
  const projectFiles = new Map();
  const isProjectSource = (sourceFile) => {
    let result = projectFiles.get(sourceFile);
    if (result === undefined) {
      result =
        !sourceFile.isDeclarationFile &&
        !analysis.isExternalLibrary(sourceFile) &&
        settings.isProjectFile(settings.relative(sourceFile.fileName));
      projectFiles.set(sourceFile, result);
    }
    return result;
  };
  const sourceFiles = analysis.sourceFiles((fileName) =>
    settings.isProjectFile(settings.relative(fileName)),
  );
  const { implemented, storedMembers } = buildImplementations(
    analysis,
    syntax,
    sourceFiles,
    isProjectSource,
  );
  return buildTargetsResolver(analysis, syntax, implemented, storedMembers);
}
