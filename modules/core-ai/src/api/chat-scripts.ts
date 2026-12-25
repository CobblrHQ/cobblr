// Code mode as the chat has it (#10145): the same cobblr_run and cobblr_types
// both MCP doors serve, run with the person's own sign-in, held to the tools
// this chat was sent and to what is left of the turn's reads.

import { codeModeTool, DEFAULT_LIMITS } from "@cobblr/code-mode";
import type { WorkspaceApi } from "@cobblr/workspace-tools";
import type { AgentLoopDeps } from "./agent-loop.js";

export interface ChatScriptsOptions {
  /** The person's own transport, every request marked a script's
   *  (codeDoorHeaders) and Cobb's read. */
  api: WorkspaceApi;
  slug: string;
  /** The tools this chat was sent. A module that is off is off inside a
   *  script too. */
  sent: ReadonlySet<string>;
  /** Told each read a script made that came back, as the turn's own reads are. */
  onRead(name: string, args: Record<string, unknown>, result: unknown): void;
}

export function chatScripts(o: ChatScriptsOptions): NonNullable<AgentLoopDeps["codeMode"]> {
  return {
    has: (name) => o.sent.has(name) && !!codeModeTool(name),
    run: (name, args, inside) =>
      codeModeTool(name)!.run(
        {
          api: o.api,
          slug: o.slug,
          lookOnly: true,
          readerKey: o.api.readerScope ?? `chat:${o.slug}`,
          offers: (t) => o.sent.has(t.name),
          limits: { maxCalls: Math.min(DEFAULT_LIMITS.maxCalls, inside.callsLeft) },
          onEvent: (ev) => {
            inside.tell(ev);
            if (ev.t === "result" && ev.ok) o.onRead(ev.tool, ev.args, ev.result);
          },
        },
        args,
      ),
  };
}
