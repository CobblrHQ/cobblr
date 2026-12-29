#!/usr/bin/env tsx
// Automatic writes explain their decision or name where it is explained.
//
// THE BUG THIS PREVENTS. A loaded printer slot left no account of why a message did not arrive.
//
// THE RULE. Registration callbacks and their local helpers must explain
// writes or carry SAYS-WHY naming the implementation that does so.
// Imported helpers need that location at their registration.
//
// THE BOUNDARY. The printer pump's discovery subscriber only updates its
// own watched set, whereas spool following changes records and asks people.
// A local callback is followed into named helpers. Imported implementations
// must name their explanation at the registration; that boundary is reviewed
// with a SAYS-WHY reason, never an exemption list.
// Red cases live in automatic-work-does-not-silently-change-a-record.test.ts.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";
import { onlyChanged } from "./lib/lint-only-files.ts";

interface Violation { file: string; line: number; what: string }
const ROOTS = ["api/src", "modules"];
function* walk(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (name.startsWith(".") || /^(node_modules|dist|ui|web)$/.test(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* walk(path);
    else if (/\.ts$/.test(name) && !/\.(test|spec)\.ts$/.test(name)) yield path;
  }
}

const asked = new Map<string, boolean>();
/** Whether a helper another file exports is that file's own way to register a
 *  person's action, and nothing automatic. */
function registersAnAction(file: string, symbol: string): boolean {
  const key = `${file}#${symbol}`;
  const known = asked.get(key);
  if (known !== undefined) return known;
  const tree = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const made = tree.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === symbol)?.getText(tree) ?? "";
  const answer = /\.actions\.registerHandler\b/.test(made) && !/(?:sweeps\.register|registerHealPass|events\.on)\b/.test(made);
  asked.set(key, answer);
  return answer;
}

/** Follow local named callbacks and helpers as well as inline callbacks. A
 * reference to imported work needs a SAYS-WHY location at the registration:
 * a module boundary must say which implementation owns its explanation. */
export function check(file: string, src: string): Violation[] {
  const tree = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
  const declarations = new Map<string, ts.Node>();
  const collect = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name) declarations.set(node.name.text, node);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) declarations.set(node.name.text, node.initializer);
    ts.forEachChild(node, collect);
  };
  collect(tree);
  const imported = new Map<string, { file: string; symbol: string }>();
  for (const statement of tree.statements) if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
    const spec = statement.moduleSpecifier.text;
    let target = spec.startsWith(".") ? resolve(dirname(file), spec).replace(/\.js$/, ".ts") : "";
    const shared = /^@cobblr\/platform-contract\/(.+)$/.exec(spec);
    if (shared) target = resolve("packages/platform-contract/src", shared[1] + ".ts");
    if (!target || !target.startsWith(process.cwd() + "/") || !existsSync(target)) continue;
    const defaultName = statement.importClause?.name;
    if (defaultName) imported.set(defaultName.text, { file: target, symbol: "default" });
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) imported.set(bindings.name.text, { file: target, symbol: "*" });
    if (bindings && ts.isNamedImports(bindings)) for (const element of bindings.elements) imported.set(element.name.text, { file: target, symbol: element.propertyName?.text ?? element.name.text });
  }
  const isRegistration = (expression: ts.Node, seen = new Set<string>()): boolean => {
    // A person's action is not automatic: `const on = platform().actions.registerHandler…` is no subscriber.
    const named = ts.isIdentifier(expression) ? declarations.get(expression.text) : undefined;
    if (named && /\.actions\.registerHandler\b/.test(named.getText(tree))) return false;
    const lent = expression.getText(tree) === "on" ? imported.get("on") : undefined;
    if (lent && registersAnAction(lent.file, lent.symbol)) return false;
    if (/(?:sweeps\.register|registerHealPass|events\.on|^on)$/.test(expression.getText(tree))) return true;
    if (!ts.isIdentifier(expression) || seen.has(expression.text)) return false;
    seen.add(expression.text);
    const from = imported.get(expression.text);
    if (from?.symbol === "registerHealPass" || from?.symbol === "on" && from.file.endsWith("/events.ts")) return true;
    const alias = declarations.get(expression.text);
    return !!alias && isRegistration(alias, seen);
  };
  const out: Violation[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isRegistration(node.expression)) {
      const seen = new Set<ts.Node>();
      let writes = false, explained = false, delegated = false;
      const mutations: ts.Node[] = [];
      const transactionExplains = (call: ts.CallExpression): boolean => {
        if (!/activity\.transaction$/.test(call.expression.getText(tree))) return false;
        const callback = call.arguments.find((arg): arg is ts.ArrowFunction | ts.FunctionExpression => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg));
        const logger = callback?.parameters[1]?.name;
        if (!callback || !logger || !ts.isIdentifier(logger)) return false;
        const usesLogger = (part: ts.Node): boolean => {
          if (ts.isCallExpression(part) && (ts.isIdentifier(part.expression) && part.expression.text === logger.text || part.arguments.some((arg) => ts.isIdentifier(arg) && arg.text === logger.text))) return true;
          return ts.forEachChild(part, (child) => usesLogger(child) || undefined) === true;
        };
        return usesLogger(callback.body);
      };
      const isExplanation = (call: ts.CallExpression) => /(?:^|\.)(?:explain|explainRepair|reasonForChange|logActivity|stockWrite)$/.test(call.expression.getText(tree)) || /(?:activity\.log|notifications\.dispatch)$/.test(call.expression.getText(tree)) || transactionExplains(call);
      const directlyExplains = (part: ts.Node): boolean => {
        if (ts.isCallExpression(part) && isExplanation(part)) return true;
        if (ts.isIfStatement(part) || ts.isSwitchStatement(part) || ts.isFunctionLike(part)) return false;
        return ts.forEachChild(part, (child) => directlyExplains(child) || undefined) === true;
      };
      const covered = (write: ts.Node): boolean => {
        for (let parent = write.parent; parent; parent = parent.parent) {
          if (ts.isCallExpression(parent) && transactionExplains(parent)) return true;
          if (ts.isBlock(parent) && parent.statements.some(directlyExplains)) return true;
          if (ts.isFunctionLike(parent)) {
            if (ts.isCallExpression(parent.parent) && transactionExplains(parent.parent)) return true;
            break;
          }
        }
        return false;
      };
      const inspect = (part: ts.Node): void => {
        if (seen.has(part)) return;
        seen.add(part);
        if (/SAYS-WHY:\s*\S[^\n]+/.test(part.getFullText(tree).slice(0, part.getLeadingTriviaWidth(tree)))) explained = true;
        if (ts.isTaggedTemplateExpression(part)) {
          const text = ts.isNoSubstitutionTemplateLiteral(part.template) ? part.template.text : part.template.head.text;
          if (/^\s*(?:update|insert|delete)\b/i.test(text)) { writes = true; mutations.push(part); }
        }
        if (ts.isPropertyAccessExpression(part) && ts.isIdentifier(part.expression) && imported.has(part.expression.text)) delegated = true;
        if (ts.isCallExpression(part)) {
          const call = part.expression.getText(tree);
          if (isExplanation(part)) explained = true;
          if (/(?:^|\.)(insertInto|updateTable|deleteFrom|dispatch|send|command|runCommand|runControl|invoke|invokeConnector|place|returnHome|adjust|consume|executeAction|mergeMetadata|create|update|write|retire|restore)$/.test(call)) { writes = true; mutations.push(part); }
          if (ts.isIdentifier(part.expression)) {
            const target = declarations.get(part.expression.text);
            if (target) inspect(target);
            else if (imported.has(part.expression.text)) {
              delegated = true;
            }
          }
        }
        if (ts.isIdentifier(part)) {
          const target = declarations.get(part.text);
          if (target) inspect(target);
          else if (imported.has(part.text)) {
            if (ts.isPropertyAssignment(part.parent) && part.parent.initializer === part || ts.isCallExpression(part.parent) && part.parent.arguments.includes(part)) delegated = true;
          }
        }
        ts.forEachChild(part, inspect);
      };
      for (const arg of node.arguments) inspect(arg);
      const start = node.getStart(tree);
      const line = tree.getLineAndCharacterOfPosition(start).line;
      const near = src.split("\n").slice(Math.max(0, line - 3), line + 1).join("\n");
      if ((!explained || mutations.some((write) => !covered(write))) && !/SAYS-WHY:\s*\S[^\n]+/.test(near) && (writes || delegated)) {
        out.push({ file, line: line + 1, what: "Automatic work must explain its decision or name its explanation with SAYS-WHY." });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return out;
}

if (process.argv[1]?.endsWith("lint-automatic-says-why.ts")) {
  const violations: Violation[] = [];
  for (const root of ROOTS) for (const file of walk(root)) if (onlyChanged(file)) violations.push(...check(file, readFileSync(file, "utf8")));
  for (const v of violations) console.error(`${v.file}:${v.line} ${v.what}`);
  if (violations.length) process.exitCode = 1;
  else console.log("lint:automatic-says-why OK");
}
