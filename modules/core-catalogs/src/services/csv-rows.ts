// The CSV a catalog import reads: what Excel and a European locale write, and
// one entry per id however many rows repeat it.

/** The delimiter the header line uses: the one of , ; tab that appears most
 *  outside quotes, a comma when none does. */
export function sniffDelimiter(text: string): string {
  const counts: Record<string, number> = { ",": 0, ";": 0, "\t": 0 };
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && ch === "\n") break;
    else if (!inQuotes && ch in counts) counts[ch]!++;
  }
  const [best, n] = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]!;
  return n > 0 ? best : ",";
}

export function parseCsv(input: string): { headers: string[]; rows: string[][] } {
  // Minimal RFC-4180-ish parser: quoted fields with embedded delimiters and
  // newlines, doubled-quote escapes. A leading byte-order mark (Excel's
  // "CSV UTF-8") is not part of the first column's name.
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const delimiter = sniffDelimiter(text);
  const rows: string[][] = [];
  let cur: string[] = [];
  let field = "";
  let inQuotes = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      i += 1;
      continue;
    }
    if (ch === delimiter) {
      cur.push(field);
      field = "";
      i += 1;
      continue;
    }
    if (ch === "\r") {
      i += 1;
      continue;
    }
    if (ch === "\n") {
      cur.push(field);
      rows.push(cur);
      cur = [];
      field = "";
      i += 1;
      continue;
    }
    field += ch;
    i += 1;
  }
  if (field.length > 0 || cur.length > 0) {
    cur.push(field);
    rows.push(cur);
  }
  const headers = rows.shift() ?? [];
  return { headers, rows };
}

export interface ParsedRow {
  external_id: string;
  payload: Record<string, unknown>;
}

/** The entries a file makes: the last row of a repeated id wins (a statement
 *  naming one row twice cannot be run), and rows without an id are counted,
 *  not silently dropped. */
export function entriesOf(
  headers: string[],
  rows: string[][],
  idIdx: number,
): { entries: ParsedRow[]; skipped: number; repeated: number } {
  const byId = new Map<string, ParsedRow>();
  let skipped = 0;
  let repeated = 0;
  for (const row of rows) {
    const externalId = (row[idIdx] ?? "").trim();
    if (!externalId) {
      skipped++;
      continue;
    }
    const payload: Record<string, unknown> = {};
    for (let j = 0; j < headers.length; j++) {
      if (j === idIdx) continue;
      const v = row[j];
      if (v !== undefined && v !== "") payload[headers[j]!] = v;
    }
    if (byId.has(externalId)) repeated++;
    byId.set(externalId, { external_id: externalId, payload });
  }
  return { entries: [...byId.values()], skipped, repeated };
}
