// A streamed OpenAI-shaped chat completion, read back into the shape an
// unstreamed one has, so one parser reads both (#9770). Every hosted chat and
// plan call streams, tools or not, so a model that took the call and is stuck
// can be told from one that is thinking; what it said is then read exactly as
// before. Text is handed on as it arrives only when the caller asked; a tool
// call is collected whole and read at the end, never shown half-written.

type StreamedCall = { id?: string; type?: string; function: { name?: string; arguments: string } } & Record<string, unknown>;

export interface OpenAiCompletion {
  choices: Array<{
    finish_reason?: string | null;
    message: { role: string; content: string | null; tool_calls?: StreamedCall[] };
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number } & Record<string, unknown>;
  model?: unknown;
}

export interface OpenAiStreamReader {
  /** Feed each chunk of the body as it arrives. */
  push(chunk: string): void;
  /** Whether any SSE frame came: a server that ignores `stream` answers with
   *  one JSON body, which is read the unstreamed way. */
  readonly sawFrame: boolean;
  /** What the stream said, as an unstreamed completion. */
  completion(): OpenAiCompletion;
}

export function openAiStreamReader(onText?: (piece: string) => void): OpenAiStreamReader {
  // SSE arrives in chunks that do not respect line boundaries, so a partial
  // line is held until the rest of it turns up.
  let tail = "";
  let text = "";
  let model: unknown;
  let usage: OpenAiCompletion["usage"];
  let finish: string | null = null;
  let sawFrame = false;
  // The first delta of a tool call names it (and carries the id and any
  // provider fields: Gemini's thought signature); the rest append to its
  // arguments. Gemini sends each whole, with no index.
  const calls: StreamedCall[] = [];
  return {
    push(chunk) {
      tail += chunk;
      const lines = tail.split("\n");
      tail = lines.pop() ?? "";
      for (const line of lines) {
        const t = line.trim();
        if (!t.startsWith("data:")) continue;
        const payload = t.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        sawFrame = true;
        let frame: {
          choices?: Array<{
            delta?: { content?: string; tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } } & Record<string, unknown>> };
            finish_reason?: string | null;
          }>;
          model?: unknown;
          usage?: OpenAiCompletion["usage"];
        };
        try {
          frame = JSON.parse(payload);
        } catch {
          continue; // a frame we cannot read is a frame we do not need
        }
        // Every frame names the model answering; the first one that does is kept.
        model ??= frame.model;
        if (frame.usage) usage = frame.usage;
        const choice = frame.choices?.[0];
        if (choice?.finish_reason) finish = choice.finish_reason;
        for (const d of choice?.delta?.tool_calls ?? []) {
          const { index, function: fn, ...rest } = d;
          const at = typeof index === "number" ? index : d.id || fn?.name ? calls.length : calls.length - 1;
          const call = (calls[Math.max(0, at)] ??= { function: { arguments: "" } });
          for (const [k, v] of Object.entries(rest)) if (v !== undefined) call[k] = v;
          if (fn?.name) call.function.name = fn.name;
          if (typeof fn?.arguments === "string") call.function.arguments += fn.arguments;
        }
        const piece = choice?.delta?.content;
        if (typeof piece === "string" && piece) {
          text += piece;
          onText?.(piece);
        }
      }
    },
    get sawFrame() {
      return sawFrame;
    },
    completion() {
      const toolCalls = calls.filter(Boolean);
      return {
        choices: [{ finish_reason: finish, message: { role: "assistant", content: text, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) } }],
        ...(usage ? { usage } : {}),
        model,
      };
    },
  };
}
