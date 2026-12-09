import { afterAll, describe, expect, it } from "vitest";

import { checkHotPaths, createCallGraph } from "@thestraylight/so-hot-right-now";

import { BACKENDS, closeTestAnalyses, createTestAnalysis } from "./program.mjs";

const baseOptions = { root: "/project" };

describe.each(BACKENDS)("%s backend call graph and extensions", (backend) => {
  afterAll(closeTestAnalyses);

  it("follows class construction, base classes, field initializers, structural interfaces, and forwarded contracts", () => {
    const construction = `
function initialize() { return [81]; }
class Parent {
  field = [82];
  constructor() { initialize(); }
  later() { return [83]; }
}
class Device extends Parent {
  static setup = [84];
  scratch = [85];
  callback = () => [86];
}
class Named extends Device {
  constructor() { super(); const extra = [87]; }
}
class Cold { constructor() { const idle = [88]; } }
new Cold();
const Alias = Named;
/** @hot Test root. */
export function build() { return new Alias(); }

interface Button { readonly version?: number; activate(): void }
type Action = Button | (() => void);
const buttons: Action[] = [];
function attach(action: Action) { buttons.push(action); }
class Save {
  get version() { const measured = [89]; return measured[0]; }
  activate() { const saved = [90]; }
  unused() { return [91]; }
}
class Other { activate() { const closed = [92]; } }
const unopened = new Other();
const form = { command: new Save() };
attach(form.command);
const row = { activate() { const picked = [93]; } };
attach(row);
function namedButton() { return [94]; }
const shorthand = { activate: namedButton };
attach(shorthand);
interface RowAction { activate(): void }
function addRow(action: RowAction) { attach(action); }
class SelectRow { activate() { return [95]; } }
addRow(new SelectRow());
function activate() { return [96]; }
attach({ activate });
/** @hot Test root. */
export function press() {
  const action = buttons[0];
  if (typeof action !== "function" && action.version !== -1) action.activate();
}
`;
    const analysis = createTestAnalysis({ "src/construction.ts": construction }, backend);
    const problems = checkHotPaths(analysis, baseOptions);
    const lines = construction.split("\n");
    const arrayLines = problems
      .filter((problem) => problem.messageId === "array")
      .map((problem) => lines[problem.line - 1]);

    for (const id of [81, 82, 85, 87, 89, 90, 93, 94, 95, 96])
      expect(arrayLines.some((line) => line.includes(`[${id}]`))).toBe(true);
    for (const id of [83, 84, 86, 88, 91, 92])
      expect(arrayLines.some((line) => line.includes(`[${id}]`))).toBe(false);
    expect(
      problems.some(
        (problem) =>
          problem.messageId === "closure" && lines[problem.line - 1].includes("callback = () =>"),
      ),
    ).toBe(true);
  });

  it("follows callbacks stored in typed object fields across wrapper functions", () => {
    const stored = `
declare const FLAG: boolean;
type Handler = () => number[];
type Decoder = { decode: Handler };
type Passive = { decode: Handler };
const active: Decoder[] = [];
const passive: Passive[] = [];
function attach(decode: Handler) { active.push({ decode }); }
function setup(handler: Handler) { attach(handler); }
function displayOnly(decode: Handler) { passive.push({ decode }); }
function savedField() { return [70]; }
setup(savedField);
setup(() => [71]);
setup(
  FLAG
    ? () => [73]
    : () => [74],
);
displayOnly(() => [72]);
/** @hot Test root. */
export function run() {
  for (const binding of active) binding.decode();
}
`;
    const flagPlugin = {
      name: "flag-prune",
      create(analysis) {
        const { ts } = analysis;
        return {
          skipChild(node) {
            if (
              ts.isConditionalExpression(node) &&
              ts.isIdentifier(node.condition) &&
              node.condition.text === "FLAG"
            )
              return node.whenTrue;
            return null;
          },
        };
      },
    };
    const analysis = createTestAnalysis({ "src/stored.ts": stored }, backend);
    const problems = checkHotPaths(analysis, { ...baseOptions, plugins: [flagPlugin] });
    const lines = stored.split("\n");
    const arrayLines = problems
      .filter((problem) => problem.messageId === "array")
      .map((problem) => lines[problem.line - 1]);

    expect(arrayLines.some((line) => line.includes("[70]"))).toBe(true);
    expect(arrayLines.some((line) => line.includes("[71]"))).toBe(true);
    expect(arrayLines.some((line) => line.includes("[72]"))).toBe(false);
    expect(arrayLines.some((line) => line.includes("[73]"))).toBe(false);
    expect(arrayLines.filter((line) => line.includes("[74]"))).toHaveLength(1);
  });

  it("keeps @hot on helpers reachable beneath @hotIgnore while flagging truly unused @hot", () => {
    const source = `
/** @hotIgnore Runs only when a panel opens. */
function opened() { reachableHelper(); return [1]; }
/** @hot */
function reachableHelper() { return 42; }
/** @hot */
function unusedHelper() { return 42; }
/** @hot Test root. */
export function frame(flag: boolean) {
  if (flag) opened();
}
`;
    const analysis = createTestAnalysis({ "src/guarded.ts": source }, backend);
    const problems = checkHotPaths(analysis, baseOptions);
    const stale = problems
      .filter((problem) => problem.messageId === "staleHot")
      .map((problem) => problem.chain);
    expect(stale).toContain("unusedHelper");
    expect(stale).not.toContain("reachableHelper");
  });

  it("supports plugin scopes, skipChild, collectRoots, and context.enqueue", () => {
    const files = {
      "src/release.ts": `
declare const DEV: boolean;
declare function onOverlay(draw: () => void): void;
function drawOverlay() { return [1]; }
/** @hot */
export function render() {
  if (DEV) { const ignored = [2]; }
  onOverlay(drawOverlay);
}
`,
      "src/editor.ts": `
/** @hot Editor-only root. */
export function editorOnly() { return [3]; }
`,
    };
    const scopedPlugin = {
      name: "scoped",
      create(analysis) {
        const { ts, helpers } = analysis;
        return {
          defineScopes({ sourceFiles, defineScope }) {
            const releaseFiles = new Set(
              sourceFiles.filter((file) => file.fileName.endsWith("/src/release.ts")),
            );
            defineScope("release", { files: releaseFiles });
          },
          rootScope(_fn, label) {
            return label === "tagged" ? "release" : "default";
          },
          skipChild(node, scopeName) {
            if (
              scopeName === "release" &&
              ts.isIfStatement(node) &&
              ts.isIdentifier(node.expression) &&
              node.expression.text === "DEV"
            )
              return node.thenStatement;
            return null;
          },
          collectRoots({ sourceFiles, addRoot }) {
            for (const file of sourceFiles)
              if (file.fileName.endsWith("/src/release.ts"))
                for (const statement of file.statements)
                  if (ts.isFunctionDeclaration(statement) && statement.name?.text === "render")
                    addRoot(statement, "frame", "release");
          },
          checkNode(node, context) {
            if (
              ts.isCallExpression(node) &&
              ts.isIdentifier(node.expression) &&
              node.expression.text === "onOverlay" &&
              node.arguments[0]
            ) {
              const symbol = helpers.symbolAt(node.arguments[0]);
              const decl = symbol?.valueDeclaration;
              if (decl) context.enqueue(decl);
            }
          },
        };
      },
    };

    const analysis = createTestAnalysis(files, backend);
    const problems = checkHotPaths(analysis, { ...baseOptions, plugins: [scopedPlugin] });
    expect(
      problems.some(
        (problem) => problem.file === "src/release.ts" && problem.messageId === "array",
      ),
    ).toBe(true);
    expect(
      problems.filter(
        (problem) => problem.file === "src/release.ts" && problem.messageId === "array",
      ),
    ).toHaveLength(1);
    expect(problems.find((problem) => problem.file === "src/editor.ts")?.messageId).toBe(
      "staleHot",
    );
  });

  it("exposes createCallGraph for standalone call resolution", () => {
    const source = `
interface Runner { step(): number }
class Concrete { step() { return 1; } }
function run(runner: Runner) { return runner.step(); }
export function entry() { return run(new Concrete()); }
`;
    const analysis = createTestAnalysis({ "src/graph.ts": source }, backend);
    const targetsOf = createCallGraph(analysis, baseOptions);
    const file = analysis.sourceFiles((name) => name.endsWith("/src/graph.ts"))[0];
    const foundNames = [];
    const visit = (node) => {
      for (const target of targetsOf(node)) foundNames.push(target.name?.text ?? "anon");
      analysis.ts.forEachChild(node, visit);
    };
    visit(file);
    expect(foundNames).toContain("run");
    expect(foundNames).toContain("step");
  });
});
