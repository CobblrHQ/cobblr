// Code mode as the chat has it (#10145): the same cobblr_run and cobblr_types
// both MCP doors serve, run with the person's own sign-in, held to the tools
// this chat was sent and to what is left of the turn's reads. What a script
// asks to change becomes the turn's card (chat.ts planOfScript).

import { CHAT_CODE_TOOLS, DEFAULT_LIMITS, type KeptPlan } from "@cobblr/code-mode";
import type { PlannedCall } from "@cobblr/platform-contract/script-plan";
import type { WorkspaceApi } from "@cobblr/workspace-tools";
import type { AgentLoopDeps, AppliedWrite, ScriptInside } from "./agent-loop.js";

export interface ChatScriptsOptions {
  /** The person's own transport, every request marked a script's
   *  (codeDoorHeaders) and Cobb's read. */
  api: WorkspaceApi;
  slug: string;
  /** The tools this chat was sent. A module that is off is off inside a
   *  script too. */
  sent: ReadonlySet<string>;
  /** Changes is not off in this chat. */
  mayChange: boolean;
  /** What to do with the changes a script asked for; `applied` when Auto has
   *  already made them. */
  keepPlan(calls: PlannedCall[], mayApplyWrites: ScriptInside["mayApplyWrites"]): Promise<KeptPlan & { applied: AppliedWrite[] }>;
  /** Told each read a script made that came back, as the turn's own reads are. */
  onRead(name: string, args: Record<string, unknown>, result: unknown): void;
}

export function chatScripts(o: ChatScriptsOptions): NonNullable<AgentLoopDeps["codeMode"]> {
  const toolOf = (name: string) => CHAT_CODE_TOOLS.find((t) => t.name === name);
  return {
    has: (name) => o.sent.has(name) && !!toolOf(name),
    async run(name, args, inside) {
      let applied: AppliedWrite[] = [];
      const answer = await toolOf(name)!.run(
        {
          api: o.api,
          slug: o.slug,
          lookOnly: !o.mayChange,
          keepPlan: async (calls) => {
            const kept = await o.keepPlan(calls, inside.mayApplyWrites);
            applied = kept.applied;
            return kept;
          },
          readerKey: o.api.readerScope ?? `chat:${o.slug}`,
          offers: (t) => o.sent.has(t.name),
          limits: { maxCalls: Math.min(DEFAULT_LIMITS.maxCalls, inside.callsLeft) },
          onEvent: (ev) => {
            inside.tell(ev);
            if (ev.t === "result" && ev.ok && !ev.planned) o.onRead(ev.tool, ev.args, ev.result);
          },
        },
        args,
      );
      return { ...answer, planned: answer.planned === true && applied.length === 0, applied };
    },
  };
}
