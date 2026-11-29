// A streamed Anthropic Messages reply, read back into the shape an unstreamed
// one has (#9770), so the cut-off check, the pricing and the content parser
// read both the same way. Every hosted chat and plan call streams so a model
// that took the call and is stuck can be told from one that is thinking.
// A tool call's input arrives as pieces of JSON and is parsed only once the
// block is whole; text is handed on as it arrives only when the caller asked.
//
// An error the API sends mid-stream (an "overloaded_error" after the 200) is
// the provider's own answer, so it is read like an error body: busy, not an
// empty reply.

export interface AnthropicReply {
  content: Array<{ type: string; text?: string; id?: string; name?: string; input?: unknown }>;
  usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null };
  model?: unknown;
  stop_reason?: string | null;
}

export interface AnthropicStreamReader {
  push(chunk: string): void;
  /** Whether any event came: a body that is one JSON object was not streamed. */
  readonly sawEvent: boolean;
  /** The error the stream ended with, as the API said it, or null. */
  readonly error: string | null;
  reply(): AnthropicReply;
}

type Block = { type: string; text?: string; id?: string; name?: string; input?: unknown; json?: string };

export function anthropicStreamReader(onText?: (piece: string) => void): AnthropicStreamReader {
  let tail = "";
  let sawEvent = false;
  let error: string | null = null;
  let model: unknown;
  let stop: string | null = null;
  const usage: AnthropicReply["usage"] = { input_tokens: 0, output_tokens: 0 };
  const blocks: Block[] = [];
  return {
    push(chunk) {
      tail += chunk;
      const lines = tail.split("\n");
      tail = lines.pop() ?? "";
      for (const line of lines) {
        const t = line.trim();
        if (!t.startsWith("data:")) continue;
        const payload = t.slice(5).trim();
        if (!payload) continue;
        let ev: {
          type?: string;
          index?: number;
          message?: { model?: unknown; usage?: Partial<AnthropicReply["usage"]> };
          content_block?: Block;
          delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string | null };
          usage?: Partial<AnthropicReply["usage"]>;
          error?: unknown;
        };
        try {
          ev = JSON.parse(payload);
        } catch {
          continue;
        }
        sawEvent = true;
        switch (ev.type) {
          case "message_start":
            model = ev.message?.model;
            Object.assign(usage, ev.message?.usage ?? {});
            break;
          case "content_block_start":
            if (typeof ev.index === "number" && ev.content_block) blocks[ev.index] = { ...ev.content_block, ...(ev.content_block.type === "tool_use" ? { json: "" } : {}) };
            break;
          case "content_block_delta": {
            const b = typeof ev.index === "number" ? blocks[ev.index] : undefined;
            if (!b || !ev.delta) break;
            if (ev.delta.type === "text_delta" && typeof ev.delta.text === "string") {
              b.text = (b.text ?? "") + ev.delta.text;
              if (b.type === "text") onText?.(ev.delta.text);
            } else if (ev.delta.type === "input_json_delta" && typeof ev.delta.partial_json === "string") {
              b.json = (b.json ?? "") + ev.delta.partial_json;
            }
            break;
          }
          case "message_delta":
            if (ev.delta?.stop_reason) stop = ev.delta.stop_reason;
            if (typeof ev.usage?.output_tokens === "number") usage.output_tokens = ev.usage.output_tokens;
            break;
          case "error":
            error = JSON.stringify(ev.error ?? ev);
            break;
        }
      }
    },
    get sawEvent() {
      return sawEvent;
    },
    get error() {
      return error;
    },
    reply() {
      const content = blocks.filter(Boolean).map(({ json, ...b }) => {
        if (json === undefined) return b;
        let input: unknown = b.input ?? {};
        if (json.trim()) {
          try {
            input = JSON.parse(json);
          } catch {
            input = {};
          }
        }
        return { ...b, input };
      });
      return { content, usage, model, stop_reason: stop };
    },
  };
}
