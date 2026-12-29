#!/usr/bin/env tsx
// A transaction must not await a second connection while holding its first.
// Pool acquisition times out while every caller holds a connection and waits
// for another. Inspect transaction and assemblyPreflight commit callbacks,
// including one same-file helper call. A helper
// receiving the transaction uses that connection; a reason immediately above
// an offending await documents a deliberate boundary or required redesign.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { isEmbeddedPayload } from "./lib/embedded-payloads.mjs";
import { onlyChanged } from "./lib/lint-only-files.ts";

export interface Violation { file: string; line: number; what: string }
const queries = new Set(["selectFrom", "insertInto", "updateTable", "deleteFrom", "transaction", "query", "with"]);
const doors = new Set(["actions.invoke", "entities.lookup", "entities.lookupMany", "entities.list", "entities.listAll", "entities.walkPairings", "pairings.create", "pairings.createMany", "services.invoke", "services.job", "services.connectionsFor", "money.currency", "devices.authorizeAtStation", "resolvables.resolve", "entities.mergeMetadata", "tenants.getDb", "events.emit", "blocks.on", "vault.file", "vault.link"]);
function unwrap(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node)) node = node.expression;
  return node;
}
function parts(node: ts.Expression): string[] {
  node = unwrap(node);
  if (ts.isIdentifier(node)) return [node.text];
  if (ts.isPropertyAccessExpression(node)) return [...parts(node.expression), node.name.text];
  if (ts.isCallExpression(node)) return parts(node.expression);
  return [];
}
function each(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, child => each(child, visit));
}
export function check(file: string, src: string): Violation[] {
  if (!src.includes("transaction") && !src.includes("assemblyPreflight")) return [];
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, file.endsWith("tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const lines = src.split("\n");
  const helpers = new Map<string, ts.FunctionLikeDeclaration>();
  each(sf, node => {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) helpers.set(node.name.text, node);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) helpers.set(node.name.text, node.initializer);
  });
  const out: Violation[] = [];
  const seen = new Set<number>();
  function reason(node: ts.Node): boolean {
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
    return /^\s*\/\/ SECOND-CONNECTION: \S.{19,}$/.test(lines[line - 1] ?? "");
  }
  function inspect(body: ts.Node, trx: string, bindings: Map<string, string>, depth: number, caller?: ts.Node): void {
    function bound(name: string): string { return bindings.get(name) ?? name; }
    function expressionNodes(node: ts.Node, visit: (node: ts.Node) => void): void {
      visit(node);
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken && ts.isIdentifier(node.left) && bound(node.left.text) === trx) return;
      ts.forEachChild(node, child => expressionNodes(child, visit));
    }
    function scan(node: ts.Node): void {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const value = unwrap(node.initializer);
        if (ts.isIdentifier(value) && bound(value.text) === trx) bindings.set(node.name.text, trx);
        if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken && ts.isIdentifier(value.left) && bound(value.left.text) === trx) bindings.set(node.name.text, trx);
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken && ts.isIdentifier(node.left) && bound(node.left.text) === trx) return;
      // Deferred callbacks do not execute merely because they are declared.
      if (node !== body && ts.isFunctionLike(node)) return;
      if (ts.isAwaitExpression(node) || (depth === 1 && ts.isReturnStatement(node) && node.expression)) {
        let risk: string | undefined;
        expressionNodes(node.expression!, child => {
          if (!ts.isCallExpression(child)) return;
          const path = parts(child.expression);
          const root = bound(path[0] ?? "");
          const last = path.at(-1) ?? "";
          const passedTrx = child.arguments.some(arg => ts.isIdentifier(unwrap(arg)) && bound(unwrap(arg).getText(sf)) === trx);
          if (!passedTrx && root === "platform" && doors.has(path.slice(-2).join("."))) risk = path.join(".");
          if (!passedTrx && queries.has(last) && root !== trx && (root === "db" || root === "meta" || /Db$|DB$/.test(root))) risk = `${root}.${last}`;
          if (!passedTrx && (last === "execute" || last === "executeTakeFirst" || last === "executeTakeFirstOrThrow") && child.arguments.some(arg => ts.isIdentifier(unwrap(arg)) && ["db", "meta"].includes(bound(unwrap(arg).getText(sf))))) risk = "query on the plain database";
          if (!passedTrx && ["fetch", "api"].includes(root)) risk = "call to an API";
          if (depth === 0 && ts.isIdentifier(child.expression)) {
            const helper = helpers.get(child.expression.text);
            if (helper?.body) {
              const mapped = new Map(bindings);
              helper.parameters.forEach((param, index) => {
                const arg = child.arguments[index];
                if (ts.isIdentifier(param.name) && arg && ts.isIdentifier(unwrap(arg))) mapped.set(param.name.text, bound(unwrap(arg).getText(sf)));
              });
              inspect(helper.body, trx, mapped, 1, node);
            }
          }
        });
        const site = caller ?? node;
        if (risk && !reason(node) && !reason(site) && !seen.has(site.getStart(sf))) {
          seen.add(site.getStart(sf));
          out.push({ file, line: sf.getLineAndCharacterOfPosition(site.getStart(sf)).line + 1, what: `${risk} while a transaction holds a connection${caller ? " (same-file helper)" : ""}` });
        }
      }
      ts.forEachChild(node, scan);
    }
    scan(body);
  }
  each(sf, node => {
    if (!ts.isCallExpression(node)) return;
    let callback: ts.Expression | undefined;
    if (ts.isIdentifier(node.expression) && node.expression.text === "assemblyPreflight") callback = node.arguments[3];
    else {
      if (!ts.isPropertyAccessExpression(node.expression) || node.expression.name.text !== "execute") return;
      const transaction = node.expression.expression;
      if (!ts.isCallExpression(transaction) || !ts.isPropertyAccessExpression(transaction.expression) || transaction.expression.name.text !== "transaction") return;
      callback = node.arguments[0];
    }
    if (!callback || !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) return;
    const param = callback.parameters[0];
    if (param && ts.isIdentifier(param.name)) inspect(callback.body, param.name.text, new Map(), 0);
  });
  return out;
}
function* walk(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (name.startsWith(".") || ["node_modules", "dist"].includes(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* walk(path);
    else if (/\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path) && !isEmbeddedPayload(path)) yield path;
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = process.argv[2] === "--fixture" ? process.argv.slice(3) : ["api/src", "modules"].flatMap(root => [...walk(root)].filter(onlyChanged));
  const violations = files.flatMap(file => check(file, readFileSync(file, "utf8")));
  for (const v of violations) console.error(`${v.file}:${v.line}: ${v.what}`);
  console.log(`lint:second-connection ${violations.length ? `${violations.length} violation(s)` : "OK"}`);
  if (violations.length) process.exitCode = 1;
}
