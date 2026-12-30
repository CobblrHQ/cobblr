import ts from "typescript";

/** Sentence builders must name their colour before interpolating it. Storage,
 * search keys and CSS are data rather than sentences. */
export function bareColourMessages(source: string): number[] {
  const file = ts.createSourceFile("messages.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const lines = new Set<number>();
  const rawColour = (node: ts.Node): boolean => {
    if (ts.isCallExpression(node) && /(?:^|\.)nameColour$/.test(node.expression.getText(file))) return false;
    if (ts.isIdentifier(node)) return /^(colou?r|tray_color|color_hex)$/.test(node.text);
    if (ts.isPropertyAccessExpression(node)) return /^(colou?r|tray_color|color_hex)$/.test(node.name.text);
    if (ts.isConditionalExpression(node)) return rawColour(node.whenTrue) || rawColour(node.whenFalse);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return rawColour(node.right);
    let raw = false;
    ts.forEachChild(node, (child) => { if (rawColour(child)) raw = true; });
    return raw;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isTaggedTemplateExpression(node)) return;
    if (ts.isTemplateExpression(node) || ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const parent = node.parent;
      const sentenceField = ts.isPropertyAssignment(parent) && /^(message|body|heading|text|summary|description)$/.test(parent.name.getText(file));
      const parts = ts.isTemplateExpression(node) ? [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join(" ") : node.text;
      const sentence = sentenceField || /\b(slot|spool|filament|loaded|needs|printer|set to)\b/i.test(parts);
      if (sentence) {
        const literalHex = /#[0-9a-f]{3,8}\b/i.test(parts);
        const interpolatesColour = ts.isTemplateExpression(node) && node.templateSpans.some(({ expression }) => rawColour(expression));
        if (literalHex || interpolatesColour) lines.add(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return [...lines];
}
