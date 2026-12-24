// Reading the CLI's stream, one line at a time.
//
// `--output-format stream-json --include-partial-messages` emits
// newline-delimited frames: hook chatter, an init block, Anthropic's own delta
// shapes, then a final envelope with usage. Only the text deltas matter to
// somebody watching words appear, and everything else has to be skipped
// WITHOUT breaking the reply — a frame type we have never seen must not stop
// the stream, because the CLI adds them.
//
// The bridge used to await the whole answer and then emit it as a single
// chunk: a stream in shape only, so a ninety-second reply showed nothing for
// ninety seconds and then everything at once.

import { describe, it, expect } from "vitest";
import { textDeltaOf, streamUsageOf } from "./bridge.mjs";

const frame = (o) => JSON.stringify(o);

describe("pulling text out of the stream", () => {
  it("reads a text delta", () => {
    expect(
      textDeltaOf(frame({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "hello" } } })),
    ).toBe("hello");
  });

  it("keeps whitespace exactly, because it is part of the answer", () => {
    expect(
      textDeltaOf(frame({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "\n\n" } } })),
    ).toBe("\n\n");
  });

  it("ignores every other frame the CLI emits", () => {
    for (const f of [
      frame({ type: "system", subtype: "init", tools: [] }),
      frame({ type: "system", subtype: "hook_started" }),
      frame({ type: "stream_event", event: { type: "message_start", message: {} } }),
      frame({ type: "stream_event", event: { type: "content_block_stop", index: 0 } }),
      frame({ type: "assistant", message: { content: [{ type: "text", text: "whole" }] } }),
      frame({ type: "rate_limit_event", rate_limit_info: {} }),
    ]) {
      expect(textDeltaOf(f), f.slice(0, 40)).toBeNull();
    }
  });

  it("survives a frame type nobody has seen yet", () => {
    // The CLI adds these. A new one must be skipped, never thrown on.
    expect(textDeltaOf(frame({ type: "something_new", event: { type: "who_knows" } }))).toBeNull();
  });

  it("survives a half-written line, which is how a chunk boundary looks", () => {
    expect(textDeltaOf('{"type":"stream_event","event":{"type":"content_bl')).toBeNull();
    expect(textDeltaOf("")).toBeNull();
    expect(textDeltaOf("not json at all")).toBeNull();
  });

  it("ignores a non-text delta, so a tool call is never shown as prose", () => {
    expect(
      textDeltaOf(frame({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "input_json_delta", partial_json: '{"a":' } } })),
    ).toBeNull();
  });
});

describe("the closing envelope", () => {
  it("is recognised by its usage, so the accounting survives streaming", () => {
    const env = streamUsageOf(frame({ is_error: false, result: "done", usage: { input_tokens: 5, output_tokens: 9 } }));
    expect(env?.usage?.output_tokens).toBe(9);
  });

  it("is not confused with a delta frame", () => {
    expect(streamUsageOf(frame({ type: "stream_event", event: { type: "message_stop" } }))).toBeNull();
    expect(streamUsageOf("garbage")).toBeNull();
  });
});
