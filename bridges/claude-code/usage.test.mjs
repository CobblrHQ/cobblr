import { describe, expect, it } from "vitest";
import { parseClaudeOutput, usageFields } from "./bridge.mjs";

describe("parseClaudeOutput — read what the CLI actually reports", () => {
  // The bridge ran `claude -p` with plain-text output, learned nothing, and
  // then hardcoded prompt_eval_count: 0 / eval_count: 0 on every reply. Cobblr
  // logged that as "0/0 tokens", which reads as a measured zero. A subscription
  // means no per-token BILL; the tokens are still counted.
  const envelope = (usage, result = "hello") =>
    JSON.stringify({ type: "result", subtype: "success", result, usage });

  it("pulls the text and the usage out of the envelope", () => {
    const r = parseClaudeOutput(envelope({ input_tokens: 1200, output_tokens: 340 }));
    expect(r.text).toBe("hello");
    expect(r.usage).toEqual({ input_tokens: 1200, output_tokens: 340 });
  });

  // Cache reads are input the model still processed. Dropping them made a
  // cache-heavy call look near-free when it was not.
  it("counts cache-read and cache-creation input", () => {
    const r = parseClaudeOutput(
      envelope({
        input_tokens: 10,
        cache_read_input_tokens: 900,
        cache_creation_input_tokens: 90,
        output_tokens: 5,
      }),
    );
    expect(r.usage).toEqual({ input_tokens: 1000, output_tokens: 5 });
  });

  // An older `claude` predates --output-format json. The bridge must keep
  // answering rather than break on a CLI upgrade it does not control.
  it("falls back to plain text when the output is not the envelope", () => {
    expect(parseClaudeOutput("just some prose")).toEqual({ text: "just some prose", usage: null });
    expect(parseClaudeOutput("{not json")).toEqual({ text: "{not json", usage: null });
    expect(parseClaudeOutput("")).toEqual({ text: "", usage: null });
  });

  // A model reply that IS json must not be mistaken for the envelope.
  it("does not treat a bare JSON answer as an envelope", () => {
    const r = parseClaudeOutput('{"chosen_tile": 3}');
    expect(r.text).toBe('{"chosen_tile": 3}');
    expect(r.usage).toBeNull();
  });

  it("reports null usage when the envelope carries none", () => {
    expect(parseClaudeOutput(envelope(undefined)).usage).toBeNull();
  });
});

describe("usageFields — omit rather than invent", () => {
  it("emits nothing when usage is unknown", () => {
    expect(usageFields(null)).toEqual({});
  });
  it("emits the Ollama-shaped fields when it is known", () => {
    expect(usageFields({ input_tokens: 7, output_tokens: 2 })).toEqual({
      prompt_eval_count: 7,
      eval_count: 2,
    });
  });
});
