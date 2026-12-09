import { buildImplementations, buildTargetsResolver } from "./callGraph.mjs";
import { normalize } from "./helpers.mjs";
import { resolveOptions } from "./options.mjs";
import { createSyntax } from "./syntax.mjs";

// The walk owns these messages. The plugins own the rest.
export const walkerMessages = {
  closure: "Do not create a closure in a hot path. Use a loop or a method on a long-lived object.",
  reason:
    "Give a reason after `@hotIgnore`: say when the function runs or why it may break the rules.",
  untagged:
    "This function runs in a hot path. Read it, then tag it `@hot` if it is fast, or `@hotIgnore <reason>` if it is not.",
  staleHot:
    "No hot path calls this function. Remove `@hot`, or name its caller after `@hot` if it is a root.",
  staleIgnore: "No hot path calls this function. Remove `@hotIgnore`.",
  misplaced:
    "Put `@hot` and `@hotIgnore` on a function, or on the declaration that holds a function.",
  allow: "Give a reason after `hot-path: allow`: name the API that must allocate.",
};

// `// hot-path: allow <reason>` on the line above a problem accepts it. The reason is necessary.
function allowance(sourceFile, node) {
  const text = sourceFile.text;
  const lineStart = text.lastIndexOf("\n", node.getStart(sourceFile) - 1) + 1;
  if (lineStart === 0) return null;
  const previous = text.slice(text.lastIndexOf("\n", lineStart - 2) + 1, lineStart).trim();
  const match = /^\/\/ hot-path: allow\b(.*)$/.exec(previous);
  return match ? match[1].trim() : null;
}

function collectSkipped(hooks, node, scopeName, target) {
  for (const hook of hooks) {
    const skipped = hook.skipChild?.(node, scopeName);
    if (!skipped) continue;
    if (Array.isArray(skipped)) {
      for (const child of skipped) if (child) target.add(child);
    } else target.add(skipped);
  }
}

export function checkHotPaths(analysis, options) {
  const settings = resolveOptions(options, walkerMessages);
  const { ts, checker, helpers } = analysis;
  const { isFunctionLike, resolvedDeclaration, withoutParentheses } = helpers;
  const syntax = createSyntax(analysis, settings.functionHooks);
  const { classMember, heritageNames, isNested, memberName, tagText } = syntax;
  const hooks = settings.plugins.map((plugin) => plugin.create?.(analysis) ?? {});
  const hasSkipChild = hooks.some((hook) => typeof hook.skipChild === "function");
  const problems = [];
  const reported = new Map();
  const sourceFiles = analysis.sourceFiles((fileName) =>
    settings.isProjectFile(settings.relative(fileName)),
  );

  const ownerMatches = (classNode, owner) => {
    if (owner.implements !== undefined)
      return heritageNames(classNode, ts.SyntaxKind.ImplementsKeyword).includes(owner.implements);
    if (owner.extends !== undefined)
      return heritageNames(classNode, ts.SyntaxKind.ExtendsKeyword).includes(owner.extends);
    const name = classNode.name?.text ?? "";
    return owner.name instanceof RegExp ? owner.name.test(name) : owner.name === name;
  };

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
  const isStrict = (sourceFile) => settings.isStrictFile(settings.relative(sourceFile.fileName));

  const report = (sourceFile, node, messageId, chain) => {
    const message = settings.messages[messageId];
    if (message === undefined) throw new Error(`No plugin defines the message "${messageId}".`);
    let seen = reported.get(node);
    if (!seen) reported.set(node, (seen = new Set()));
    if (seen.has(messageId)) return;
    seen.add(messageId);
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    problems.push({
      fileName: normalize(sourceFile.fileName),
      file: settings.relative(sourceFile.fileName),
      line: line + 1,
      column: character + 1,
      messageId,
      message,
      chain,
      strict: isStrict(sourceFile),
    });
  };
  const reportAllowed = (sourceFile, node, messageId, chain) => {
    const allowed = allowance(sourceFile, node);
    if (allowed === null) report(sourceFile, node, messageId, chain);
    else if (allowed === "") report(sourceFile, node, "allow", chain);
  };

  const memberRoots = settings.roots.filter((root) => root.kind === "method");
  const callRoots = new Map();
  for (const root of settings.roots)
    if (root.kind !== "method") {
      if (!callRoots.has(root.callee)) callRoots.set(root.callee, []);
      callRoots.get(root.callee).push(root);
    }
  const memberRoot = (member) => {
    const owner = member.parent;
    if (!owner || !ts.isClassLike(owner)) return null;
    const name = memberName(member);
    for (const root of memberRoots)
      if (root.methods.includes(name) && ownerMatches(owner, root.owner)) return root;
    return null;
  };

  // Scope definitions control which source files and conditional branches a walk enters.
  const scopeConfigs = new Map([["default", { files: null }]]);
  const defineScope = (name, config = {}) => {
    scopeConfigs.set(name, { files: config.files ?? null });
  };

  // Collect direct call sites and object literal binding sites for stored callback tracking
  // and plugin root discovery.
  const calls = new Map();
  const bindingSites = new Set();
  const skippedInScopes = new Map();
  const discoveredRoots = [];

  const markSkipped = (node, skippedSet) => {
    if (skippedSet.size === 0) return;
    let existing = skippedInScopes.get(node);
    if (!existing) skippedInScopes.set(node, (existing = new Set()));
    for (const scopeName of skippedSet) existing.add(scopeName);
  };

  const isSkippedInScope = (node, scopeName) => skippedInScopes.get(node)?.has(scopeName) ?? false;

  const resolveScope = (node, label, defaultScope, skippedSet) => {
    for (const hook of hooks) {
      if (typeof hook.rootScope === "function") {
        const chosen = hook.rootScope(node, label, skippedSet);
        if (chosen !== undefined) return chosen;
      }
    }
    return defaultScope ?? "default";
  };

  const recordRoot = (node, label, scopeName) => {
    if (scopeName === null) return;
    discoveredRoots.push({ node, label, scopeName });
  };

  // Run source-file hooks before collecting scopes so plugins can prepare file sets if needed.
  for (const sourceFile of sourceFiles) {
    if (!isProjectSource(sourceFile)) continue;
    const context = {
      checker,
      isStrict: isStrict(sourceFile),
      report: (node, messageId) => reportAllowed(sourceFile, node, messageId, "module"),
    };
    for (const hook of hooks) hook.checkSourceFile?.(sourceFile, context);
  }

  // Let plugins define scopes before the file index records per-scope skipped branches.
  for (const hook of hooks) hook.defineScopes?.({ sourceFiles, defineScope });
  const scopeNames = [...scopeConfigs.keys()];

  const indexFile = (sourceFile) => {
    const strict = isStrict(sourceFile);
    const visit = (node, skippedSet) => {
      if (ts.isObjectLiteralExpression(node)) {
        bindingSites.add(node);
        markSkipped(node, skippedSet);
      }
      if (ts.isCallExpression(node)) {
        markSkipped(node, skippedSet);
        const decl = resolvedDeclaration(node);
        const body = decl && syntax.bodyOf(decl);
        if (body) {
          if (!calls.has(body)) calls.set(body, []);
          calls.get(body).push(node);
        }
        if (ts.isIdentifier(node.expression))
          for (const root of callRoots.get(node.expression.text) ?? []) {
            const argument = node.arguments[root.index];
            const target = argument && syntax.functionOf(argument);
            // A scheduler root is a callback that schedules itself again from its own body.
            if (
              target &&
              (root.kind === "argument" || ts.findAncestor(node, (current) => current === target))
            ) {
              const scopeName = resolveScope(target, root.label, root.scope, skippedSet);
              if (scopeName !== null && !skippedSet.has(scopeName))
                recordRoot(target, root.label, scopeName);
            }
          }
      }
      if (isFunctionLike(node)) {
        const ignore = syntax.findTag(node, "hotIgnore");
        if (ignore && !tagText(ignore))
          report(sourceFile, ignore, "reason", syntax.functionName(node));
      }
      // A root property such as `run = step` has the body of the function that it names.
      if (
        ts.isPropertyDeclaration(node) &&
        node.initializer &&
        ts.isIdentifier(withoutParentheses(node.initializer))
      ) {
        const root = memberRoot(node);
        const target = root && syntax.bodyOf(node);
        if (target) {
          const scopeName = resolveScope(target, root.label, root.scope, skippedSet);
          if (scopeName !== null && !skippedSet.has(scopeName))
            recordRoot(target, root.label, scopeName);
        }
      }
      if (isFunctionLike(node) && node.body) {
        const member = classMember(node);
        const root = member && memberRoot(member);
        const hot = syntax.findTag(node, "hot");
        // A root that names its caller, such as a worker message handler.
        const tagged = hot !== null && tagText(hot) !== "";
        if (root) {
          const scopeName = resolveScope(node, root.label, root.scope, skippedSet);
          if (scopeName !== null && !skippedSet.has(scopeName))
            recordRoot(node, root.label, scopeName);
        }
        if (tagged) {
          const scopeName = resolveScope(node, "tagged", "default", skippedSet);
          if (scopeName !== null && !skippedSet.has(scopeName))
            recordRoot(node, "tagged", scopeName);
        }
        if (
          !root &&
          !tagged &&
          strict &&
          !isNested(node) &&
          !ts.isConstructorDeclaration(node) &&
          !syntax.hasTag(node, "hotIgnore")
        ) {
          const scopeName = resolveScope(node, "strict", "default", skippedSet);
          if (scopeName !== null && !skippedSet.has(scopeName))
            recordRoot(node, "strict", scopeName);
        }
      }
      if (!hasSkipChild) {
        ts.forEachChild(node, (child) => visit(child, skippedSet));
        return;
      }
      let perChild;
      for (const scopeName of scopeNames) {
        if (skippedSet.has(scopeName)) continue;
        const skipped = new Set();
        collectSkipped(hooks, node, scopeName, skipped);
        for (const child of skipped) {
          perChild ??= new Map();
          let set = perChild.get(child);
          if (!set) perChild.set(child, (set = new Set()));
          set.add(scopeName);
        }
      }
      ts.forEachChild(node, (child) => {
        const extra = perChild?.get(child);
        if (!extra) visit(child, skippedSet);
        else {
          const next = new Set(skippedSet);
          for (const scopeName of extra) next.add(scopeName);
          visit(child, next);
        }
      });
    };
    visit(sourceFile, new Set());
  };

  for (const sourceFile of sourceFiles) if (isProjectSource(sourceFile)) indexFile(sourceFile);

  const rootContext = {
    sourceFiles: sourceFiles.filter(isProjectSource),
    syntax,
    calls,
    defineScope,
    isSkippedInScope,
    addRoot: (node, label, scopeName = "default") => recordRoot(node, label, scopeName),
    report: (sourceFile, node, messageId, path) => report(sourceFile, node, messageId, path),
  };
  for (const hook of hooks) hook.collectRoots?.(rootContext);

  const { implemented, storedMembers } = buildImplementations(
    analysis,
    syntax,
    sourceFiles,
    isProjectSource,
  );
  const targetsOf = buildTargetsResolver(analysis, syntax, implemented, storedMembers);

  const createStoredCallbacks = (scope) => {
    const cache = new Map();
    const available = (node) =>
      (!scope.files || scope.files.has(node.getSourceFile())) &&
      !isSkippedInScope(node, scope.name);
    const collect = (parameter, targets, visiting) => {
      if (visiting.has(parameter)) return;
      visiting.add(parameter);
      for (const call of calls.get(parameter.parent) ?? []) {
        if (!available(call)) continue;
        const arg = syntax.atCallSite(parameter, call);
        if (!arg) continue;
        collectArgument(withoutParentheses(arg), targets, visiting);
      }
    };
    const collectArgument = (expression, targets, visiting) => {
      if (ts.isConditionalExpression(expression)) {
        const skipped = new Set();
        if (hasSkipChild) collectSkipped(hooks, expression, scope.name, skipped);
        for (const choice of [expression.whenTrue, expression.whenFalse])
          if (!skipped.has(choice)) collectArgument(withoutParentheses(choice), targets, visiting);
        return;
      }
      const body = syntax.functionOf(expression);
      if (body) targets.add(body);
      else {
        const forwarded = syntax.forwardedParameter(expression);
        if (forwarded) collect(forwarded, targets, visiting);
      }
    };
    return (site, parameter) => {
      if (!bindingSites.has(site) || !available(site)) return [];
      let targets = cache.get(parameter);
      if (!targets) {
        targets = new Set();
        collect(parameter, targets, new Set());
        cache.set(parameter, targets);
      }
      return targets;
    };
  };

  const runWalk = (followIgnored) => {
    const allCallers = new Set();
    const ignoredCalls = new Set();
    const inlineClosures = new Set();
    const untagged = [];
    const queue = [];
    const scopes = new Map();

    const getScope = (name) => {
      let scope = scopes.get(name);
      if (!scope) {
        const config = scopeConfigs.get(name) ?? { files: null };
        scope = {
          name,
          files: config.files,
          callers: new Map(),
          callees: new Map(),
          roots: new Map(),
          storedCallbacks: null,
        };
        scope.storedCallbacks = createStoredCallbacks(scope);
        scopes.set(name, scope);
      }
      return scope;
    };

    const chain = (node, scope) => {
      const names = [];
      for (let current = node; current; current = scope.callers.get(current))
        names.push(syntax.functionName(current));
      return names.reverse().join(" > ");
    };

    const enqueue = (node, caller, scope) => {
      const file = node.getSourceFile();
      if (!isProjectSource(file) || (scope.files && !scope.files.has(file))) return false;
      if (caller) {
        if (!scope.callees.has(caller)) scope.callees.set(caller, new Set());
        scope.callees.get(caller).add(node);
      }
      if (!followIgnored && syntax.hasTag(node, "hotIgnore")) {
        ignoredCalls.add(node);
        return true;
      }
      if (!scope.callers.has(node)) {
        scope.callers.set(node, caller);
        allCallers.add(node);
        queue.push({ node, scope });
      }
      return true;
    };

    for (const { node, label, scopeName } of discoveredRoots) {
      const scope = getScope(scopeName);
      if (enqueue(node, null, scope)) {
        if (!scope.roots.has(label)) scope.roots.set(label, new Set());
        scope.roots.get(label).add(node);
      }
    }

    const enterClass = (expression, owner, scope) => {
      const type = checker.getTypeAtLocation(expression);
      for (const target of type.isUnion() ? type.types : [type])
        for (const declaration of target.getSymbol()?.declarations ?? [])
          if (ts.isClassLike(declaration)) enqueue(declaration, owner, scope);
    };

    const enterBase = (declaration, owner, scope) => {
      const base = declaration?.heritageClauses?.find(
        (clause) => clause.token === ts.SyntaxKind.ExtendsKeyword,
      )?.types[0];
      if (base) enterClass(base.expression, owner, scope);
    };

    const scan = (owner, scope) => {
      const sourceFile = owner.getSourceFile();
      const path = followIgnored ? "" : chain(owner, scope);
      const context = {
        checker,
        owner,
        chain: path,
        scope: scope.name,
        isStrict: isStrict(sourceFile),
        enqueue: (target) => enqueue(target, owner, scope),
        report: (node, messageId) => {
          if (!followIgnored) reportAllowed(sourceFile, node, messageId, path);
        },
      };

      if (!followIgnored) {
        analysis.prefetch(owner);
        if (!ts.isClassLike(owner) && !syntax.hasTag(owner, "hot")) untagged.push({ owner, scope });
        if (!ts.isClassLike(owner)) for (const hook of hooks) hook.checkFunction?.(owner, context);
      }

      const visit = (node) => {
        // A throw and a catch block run only on a failure.
        if (ts.isTypeNode(node) || ts.isThrowStatement(node) || ts.isCatchClause(node)) return;
        if (node !== owner && isFunctionLike(node)) {
          if (!followIgnored) context.report(node, "closure");
          inlineClosures.add(node);
          enqueue(node, owner, scope);
          return;
        }
        if (!followIgnored) for (const hook of hooks) hook.checkNode?.(node, context);
        if (ts.isNewExpression(node)) enterClass(node.expression, owner, scope);
        else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.SuperKeyword)
          enterBase(ts.findAncestor(node, ts.isClassLike), owner, scope);
        for (const target of targetsOf(node, scope.storedCallbacks)) enqueue(target, owner, scope);
        if (!hasSkipChild) {
          ts.forEachChild(node, visit);
          return;
        }
        const skipped = new Set();
        collectSkipped(hooks, node, scope.name, skipped);
        ts.forEachChild(node, (child) => {
          if (!skipped.has(child)) visit(child);
        });
      };

      if (ts.isClassLike(owner)) {
        const constructor = owner.members.find(
          (member) => ts.isConstructorDeclaration(member) && member.body,
        );
        if (constructor) enqueue(constructor, owner, scope);
        else enterBase(owner, owner, scope);
        for (const member of owner.members) {
          if (
            !ts.isPropertyDeclaration(member) ||
            !member.initializer ||
            member.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword)
          )
            continue;
          // Creating a function field allocates its closure. Calling it runs its body.
          if (isFunctionLike(member.initializer)) {
            if (!followIgnored) context.report(member.initializer, "closure");
          } else visit(member.initializer);
        }
        return;
      }

      for (const parameter of owner.parameters) visit(parameter);
      if (owner.body) visit(owner.body);
    };

    while (queue.length > 0) {
      const { node, scope } = queue.pop();
      scan(node, scope);
    }

    return { callers: allCallers, ignoredCalls, inlineClosures, untagged, scopes, chain };
  };

  const primary = runWalk(false);
  for (const { owner, scope } of primary.untagged)
    if (!primary.inlineClosures.has(owner))
      report(owner.getSourceFile(), owner.name ?? owner, "untagged", primary.chain(owner, scope));

  const mergedRoots = new Map();
  const mergedCallees = new Map();
  for (const scope of primary.scopes.values()) {
    for (const [label, set] of scope.roots) {
      if (!mergedRoots.has(label)) mergedRoots.set(label, new Set());
      for (const fn of set) mergedRoots.get(label).add(fn);
    }
    for (const [caller, set] of scope.callees) {
      if (!mergedCallees.has(caller)) mergedCallees.set(caller, new Set());
      for (const callee of set) mergedCallees.get(caller).add(callee);
    }
  }
  const graph = {
    roots: mergedRoots,
    callees: mergedCallees,
    scopes: primary.scopes,
    chain: (fn, scopeName) => {
      const scope = scopeName
        ? primary.scopes.get(scopeName)
        : [...primary.scopes.values()].find((candidate) => candidate.callers.has(fn));
      return scope ? primary.chain(fn, scope) : syntax.functionName(fn);
    },
  };
  const finishContext = {
    checker,
    isStrict,
    report: (node, messageId, path) => reportAllowed(node.getSourceFile(), node, messageId, path),
  };
  for (const hook of hooks) hook.finish?.(graph, finishContext);

  // The unguarded reachability walk runs lazily only when a `@hot` function is outside callers.
  let reachableCallers;
  for (const sourceFile of sourceFiles) {
    if (!isProjectSource(sourceFile)) continue;
    const strict = isStrict(sourceFile);
    const visit = (node) => {
      for (const doc of node.jsDoc ?? [])
        for (const tag of doc.tags ?? [])
          if (
            (tag.tagName.text === "hot" || tag.tagName.text === "hotIgnore") &&
            !syntax.tagsFunction(node)
          )
            report(sourceFile, tag, "misplaced", syntax.functionName(node));
      if (isFunctionLike(node) && node.body) {
        const hot = syntax.findTag(node, "hot");
        if (hot && !primary.callers.has(node)) {
          reachableCallers ??= runWalk(true).callers;
          if (!reachableCallers.has(node))
            report(sourceFile, hot, "staleHot", syntax.functionName(node));
        }
        // In a strict file, each function needs a tag, so no ignore tag is stale.
        const ignore = syntax.findTag(node, "hotIgnore");
        if (ignore && !strict && !primary.ignoredCalls.has(node))
          report(sourceFile, ignore, "staleIgnore", syntax.functionName(node));
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }

  return problems.sort(
    (first, second) =>
      first.file.localeCompare(second.file) ||
      first.line - second.line ||
      first.column - second.column,
  );
}
