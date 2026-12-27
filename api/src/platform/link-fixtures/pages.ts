// Pages and answers for Save from a link's tests, written by hand to look like
// what a model site serves. Nothing here is fetched from, or copied out of, a
// real site: the tests hand these to link-intake as its fetch.
import type { Fetcher, LinkDeps } from "../link-intake.js";
import type { FileIntakeDecl } from "@cobblr/platform-contract";
import type { IntakeLineIn } from "../instance-file-intake.js";

export const PRINTABLES_URL = "https://www.printables.example/model/4821-wall-hook";
export const MAKERWORLD_URL = "https://makerworld.example/en/models/771234-wall-hook";

export const PRINTABLES_PAGE = `<!doctype html><html><head>
<title>Wall hook | Printables.example</title>
<meta property="og:title" content="Wall hook">
<meta property="og:site_name" content="Printables.example">
<meta property="og:description" content="A sturdy hook that screws to a wall &amp; holds a coat.">
<meta property="og:image" content="https://media.printables.example/hook-1.jpg">
<meta property="og:image" content="/media/hook-2.jpg">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"CreativeWork","name":"Wall hook","author":{"@type":"Person","name":"Mina Okafor"},"license":"https://creativecommons.org/licenses/by-nc/4.0/"}</script>
</head><body>
<a href="https://files.printables.example/hook/wall-hook.3mf">wall-hook.3mf</a>
<a href="https://files.printables.example/hook/assembly.pdf">Assembly</a>
<a href="/about">About</a>
</body></html>`;

export const MAKERWORLD_PAGE = `<!doctype html><html><head>
<title>Wall hook - MakerWorld</title>
<meta property="og:title" content="Wall hook">
<meta property="og:site_name" content="MakerWorld">
<meta property="og:image" content="https://cdn.makerworld.example/hook-cover.jpg">
<meta name="author" content="Lars Berg">
</head><body>
<a href="https://makerworld.example/files/wall-hook.3mf">Download</a>
</body></html>`;

export const LOGIN_PAGE = `<!doctype html><html><head><title>Sign in</title></head><body>Sign in to continue</body></html>`;

export const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);

export interface Answer {
  status?: number;
  type?: string;
  body: string | Uint8Array;
  url?: string;
  headers?: Record<string, string>;
}

/** A fetcher that answers from a table and records every address asked for. */
export function fixtureFetcher(answers: Record<string, Answer>): { fetcher: Fetcher; asked: string[] } {
  const asked: string[] = [];
  const fetcher: Fetcher = async (url) => {
    asked.push(url);
    const a = answers[url];
    if (!a) return new Response("not here", { status: 404, headers: { "content-type": "text/html" } });
    const res = new Response(a.body as ConstructorParameters<typeof Response>[0], { status: a.status ?? 200, headers: { "content-type": a.type ?? "text/html; charset=utf-8", ...(a.headers ?? {}) } });
    if (a.url) Object.defineProperty(res, "url", { value: a.url });
    return res;
  };
  return { fetcher, asked };
}

export const modelsDecl: FileIntakeDecl = {
  accept: ["model/3mf", "model/stl"],
  role: "model",
  group: "zip",
  companions: [
    { role: "instructions", accept: ["application/pdf"] },
    { role: "photo", accept: ["image/*"] },
  ],
  from_link: {
    fields: { designer: "designer", license: "license", url: "model_url", site: "model_source", description: "description" },
    sites: [
      {
        host: "makerworld.example",
        files: "never",
        reason: "MakerWorld gives its files to people in a browser.",
        guide: { title: "Getting a model out of MakerWorld", steps: ["Open the model, signed in.", "Download the 3MF.", "Drop the zip here."] },
      },
    ],
  },
};

export interface Recorder {
  deps: LinkDeps;
  stored: string[];
  intakeCalls: Array<{ lines: IntakeLineIn[]; record?: { title: string; description?: string; metadata?: Record<string, string>; existingId?: string | null } }>;
}

/** The doors a save reaches, standing in: files are "stored" in a list and the
 *  intake only records what it was asked to make. */
export function recorder(fetcher: Fetcher, over: Partial<LinkDeps> = {}): Recorder {
  const stored: string[] = [];
  const intakeCalls: Recorder["intakeCalls"] = [];
  const deps: LinkDeps = {
    fetcher,
    findExisting: async () => null,
    siteChoice: async () => null,
    maxBytes: () => 50 * 1024 * 1024,
    store: async (_b, filename, mime) => {
      stored.push(filename);
      return { fileId: `file-${stored.length}`, existed: false, mimeType: mime };
    },
    unzip: async () => ({ why: "no zips in this fixture" }),
    intake: (async (o: { lines: IntakeLineIn[]; record?: Recorder["intakeCalls"][number]["record"] }) => {
      intakeCalls.push({ lines: o.lines, record: o.record });
      return [{ filename: o.record?.title ?? "", path: "", outcome: "created" as const, record_id: "rec-1", title: o.record?.title }];
    }) as unknown as LinkDeps["intake"],
    ...over,
  };
  return { deps, stored, intakeCalls };
}

export const ctx = { orgId: "org-1", slug: "ws", userId: "user-1", instance: "models", decl: modelsDecl };
