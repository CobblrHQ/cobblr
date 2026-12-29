import ts from "typescript";

export interface UnkeptProducer { line: number; event: string }

/** Conservative admission: a direct bus call needs a durable delivery or a
 * local explanation. This also catches autocommit writes and callback emits,
 * without guessing where a helper's transaction ends. */
export function unkeptProducers(file: string, source: string): UnkeptProducer[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const result: UnkeptProducer[] = [];
  const emitNames = new Set<string>();
  const namespaces = new Set<string>(["events"]);
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || !/(^|\/)events(?:\.[jt]s)?$/.test(statement.moduleSpecifier.text)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) for (const element of bindings.elements) {
      if ((element.propertyName ?? element.name).text === "emit") emitNames.add(element.name.text);
    }
  }
  const busOwner = (owner: ts.Expression): boolean => (ts.isIdentifier(owner) && namespaces.has(owner.text)) || (ts.isPropertyAccessExpression(owner) && owner.name.text === "events");
  const busMethod = (expression: ts.Expression): boolean => (ts.isPropertyAccessExpression(expression) && expression.name.text === "emit" && (busOwner(expression.expression) || (ts.isIdentifier(expression.expression) && expression.expression.text === "ctx")))
    || (ts.isElementAccessExpression(expression) && ts.isStringLiteral(expression.argumentExpression) && expression.argumentExpression.text === "emit" && busOwner(expression.expression));
  function aliases(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (ts.isIdentifier(node.name) && busMethod(node.initializer)) emitNames.add(node.name.text);
      if (ts.isObjectBindingPattern(node.name) && busOwner(node.initializer)) for (const element of node.name.elements) {
        if (ts.isIdentifier(element.name) && (element.propertyName?.getText(tree) ?? element.name.text) === "emit") emitNames.add(element.name.text);
      }
    }
    ts.forEachChild(node, aliases);
  }
  aliases(tree);
  function explained(node: ts.Node, line: number): boolean {
    for (let owner: ts.Node | undefined = node; owner && !ts.isSourceFile(owner); owner = owner.parent) {
      const comments = [...(ts.getLeadingCommentRanges(source, owner.getFullStart()) ?? []), ...(ts.getTrailingCommentRanges(source, owner.getEnd()) ?? [])];
      if (comments.some((comment: ts.CommentRange) => {
        const at = tree.getLineAndCharacterOfPosition(comment.pos).line;
        return comment.kind === ts.SyntaxKind.SingleLineCommentTrivia && (at === line || at === line - 1)
          && /^\/\/\s*event-loss-ok:\s*\S.{15,}$/.test(source.slice(comment.pos, comment.end));
      })) return true;
    }
    return false;
  }
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && (busMethod(node.expression) || (ts.isIdentifier(node.expression) && emitNames.has(node.expression.text)))) {
      const third = node.arguments[2];
      const durable = third && third.kind !== ts.SyntaxKind.NullKeyword && !ts.isVoidExpression(third) && !(ts.isIdentifier(third) && third.text === "undefined");
      if (!durable) {
        const start = node.getStart(tree);
        const line = tree.getLineAndCharacterOfPosition(start).line;
        if (!explained(node, line)) {
          result.push({ line: line + 1, event: node.arguments[0]?.getText(tree) ?? "missing event" });
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return result;
}
