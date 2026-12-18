// TypeScript declarations for what a script can call, generated from the same
// zod parameters the tools validate with and the record kinds the workspace
// has, so what cobblr_types says and what a call accepts cannot drift.

import type { KindRec, WorkspaceTool } from "@cobblr/workspace-tools";
import type { z } from "zod";

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const key = (k: string) => (IDENT.test(k) ? k : JSON.stringify(k));

/** One-line or block doc comment, indented. Empty text, no comment. */
function doc(text: string | undefined, indent: string): string {
  const t = (text ?? "").replace(/\*\//g, "* /").trim();
  if (!t) return "";
  const lines = t.split("\n").map((l) => l.trim());
  return lines.length === 1 ? `${indent}/** ${lines[0]} */\n` : `${indent}/**\n${lines.map((l) => `${indent} * ${l}`).join("\n")}\n${indent} */\n`;
}

/** The TypeScript type a zod type accepts. A type it cannot name is `unknown`,
 *  which says "anything" and so never refuses a call the tool would take. */
export function tsTypeOf(t: z.ZodTypeAny, indent = ""): string {
  const def = t._def as { typeName?: string } & Record<string, unknown>;
  switch (def.typeName) {
    case "ZodString":
      return "string";
    case "ZodNumber":
      return "number";
    case "ZodBoolean":
      return "boolean";
    case "ZodNull":
      return "null";
    case "ZodAny":
    case "ZodUnknown":
      return "unknown";
    case "ZodLiteral":
      return JSON.stringify(def.value);
    case "ZodEnum":
      return (def.values as string[]).map((v) => JSON.stringify(v)).join(" | ");
    case "ZodOptional":
    case "ZodDefault":
      return tsTypeOf(def.innerType as z.ZodTypeAny, indent);
    case "ZodNullable":
      return `${tsTypeOf(def.innerType as z.ZodTypeAny, indent)} | null`;
    case "ZodArray": {
      const inner = tsTypeOf(def.type as z.ZodTypeAny, indent);
      return /[|&]/.test(inner) ? `Array<${inner}>` : `${inner}[]`;
    }
    case "ZodUnion":
      return (def.options as z.ZodTypeAny[]).map((o) => tsTypeOf(o, indent)).join(" | ");
    case "ZodRecord":
      return `Record<string, ${tsTypeOf(def.valueType as z.ZodTypeAny, indent)}>`;
    case "ZodObject":
      return objectType((t as z.AnyZodObject).shape, indent);
    default:
      return "unknown";
  }
}

function isOptional(t: z.ZodTypeAny): boolean {
  const n = (t._def as { typeName?: string }).typeName;
  return n === "ZodOptional" || n === "ZodDefault";
}

/** `{ field?: type; ... }`, a doc comment over each field that has a description. */
export function objectType(shape: z.ZodRawShape, indent = ""): string {
  const entries = Object.entries(shape);
  if (!entries.length) return "{}";
  const inner = `${indent}  `;
  const lines = entries.map(([k, v]) => `${doc((v as z.ZodTypeAny).description, inner)}${inner}${key(k)}${isOptional(v as z.ZodTypeAny) ? "?" : ""}: ${tsTypeOf(v as z.ZodTypeAny, inner)};`);
  return `{\n${lines.join("\n")}\n${indent}}`;
}

/** The module a tool belongs to, as cobblr_types names it. */
export const moduleOf = (t: Pick<WorkspaceTool, "module">): string => t.module ?? "kernel";

/** One tool as a declaration: its description as the doc comment, its
 *  parameters as the one argument. Results are not typed: a tool answers
 *  with the data it found, whose shape the kind declarations describe. */
export function toolDeclaration(t: WorkspaceTool): string {
  const needsArgs = Object.values(t.params).some((p) => !isOptional(p as z.ZodTypeAny));
  const arg = Object.keys(t.params).length ? `args${needsArgs ? "" : "?"}: ${objectType(t.params, "  ")}` : "";
  return `${doc(t.description, "  ")}  ${t.name}(${arg}): Promise<any>;`;
}

/** The declarations for a set of tools, as the one `cobblr` object a script has. */
export function toolsDeclaration(tools: WorkspaceTool[]): string {
  return `declare const cobblr: {\n${tools.map(toolDeclaration).join("\n\n")}\n};`;
}

function fieldType(f: { type?: string; choices?: string[]; money?: string }): string {
  if (f.choices?.length) return f.choices.map((c) => JSON.stringify(c)).join(" | ");
  switch ((f.type ?? "").toLowerCase()) {
    case "number":
    case "integer":
    case "int":
    case "float":
    case "decimal":
    case "money":
    case "currency":
      return "number";
    case "boolean":
    case "bool":
    case "checkbox":
      return "boolean";
    case "json":
    case "object":
      return "Record<string, unknown>";
    case "":
      return "unknown";
    default:
      return "string";
  }
}

/** The camel-case name a kind's interface carries: projects:task is ProjectsTask. */
export function interfaceNameOf(kindId: string): string {
  return kindId
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join("");
}

/** One record kind as an interface: every declared field, then the
 *  workspace's own fields on it, each with what it means. */
export function kindDeclaration(k: KindRec): string {
  const lines: string[] = [];
  for (const f of k.fields ?? []) {
    const meaning = [f.label && f.label !== f.name ? `shown as "${f.label}"` : "", f.money ? `money, held as ${f.money === "cents" ? "whole cents" : "an amount"}` : "", f.readOnly ? "read only" : ""].filter(Boolean).join("; ");
    lines.push(`${doc(meaning, "  ")}  ${key(f.name)}${f.required ? "" : "?"}: ${fieldType(f)};`);
  }
  for (const f of k.custom_fields ?? []) {
    const meaning = [f.label && f.label !== f.name ? `shown as "${f.label}"` : "", f.unit ? `in ${f.unit}` : "", f.help ?? "", "this workspace's own field"].filter(Boolean).join("; ");
    lines.push(`${doc(meaning, "  ")}  ${key(f.name)}${f.required ? "" : "?"}: ${fieldType(f)};`);
  }
  const head = [k.display_name ?? k.id, k.module_name ? `(module ${k.module_name})` : "", k.count_field ? `one record stands for the number in ${k.count_field}` : ""].filter(Boolean).join(" ");
  return `${doc(`${head}. Kind id: ${k.id}. The fields a record of this kind has, as list_records, get_record and search_records return them.`, "")}interface ${interfaceNameOf(k.id)} {\n  id: string;\n${lines.join("\n")}\n}`;
}
