import { BUILTIN_UNITS, convertBetween, resolveUnitIn } from "@cobblr/platform-contract/unit-figure";

export interface NameOfferField { name: string; display_label: string; type: string; unit?: string | null; choices?: string[] | null }

export function fieldsOfferedByName(name: string, fields: readonly NameOfferField[], values: Record<string, unknown>) {
  return fields.flatMap(def => {
    if (values[def.name] != null && values[def.name] !== "") return [];
    const words = name.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const choices = (def.choices ?? []).filter(choice => {
      const tokens = choice.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
      return tokens.length > 0 && tokens.filter(token => (` ${words} `).includes(` ${token} `)).length >= Math.ceil(tokens.length / 2);
    });
    if (choices.length === 1) return [{ def, value: choices[0] as string | number }];
    const metric = name.match(/\b(M\d+(?:[.,]\d+)?)\s*[x×]\s*(\d+(?:[.,]\d+)?)\b/i);
    if (!metric) return [];
    if ((def.name === "thread" || /^thread(?: size)?$/i.test(def.display_label)) && def.type === "text") return [{ def, value: metric[1]!.toUpperCase() as string | number }];
    if (def.type === "number" && /length/i.test(`${def.name} ${def.display_label}`)) {
      const amount = Number(metric[2]!.replace(",", "."));
      const target = resolveUnitIn(def.unit, BUILTIN_UNITS);
      const value = target?.code === "millimeter" ? amount : convertBetween(amount, resolveUnitIn("mm", BUILTIN_UNITS), target);
      if (value !== null) return [{ def, value: value as string | number }];
    }
    return [];
  });

}
