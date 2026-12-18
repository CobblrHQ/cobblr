// Fakes the tests share: a transport that records what reached it, and tools
// that answer from a table.

import type { WorkspaceApi, WorkspaceApiResponse, WorkspaceTool } from "@cobblr/workspace-tools";
import { z } from "zod";

export interface Recorded {
  method: string;
  path: string;
}

/** A transport that records every request and answers from `answer`. */
export function fakeApi(answer: (method: string, path: string, body?: unknown) => WorkspaceApiResponse = () => ({ status: 200, body: {} })): WorkspaceApi & { seen: Recorded[] } {
  const seen: Recorded[] = [];
  return {
    seen,
    request: async (method, path, body) => {
      seen.push({ method, path });
      return answer(method, path, body);
    },
  };
}

/** A read tool that answers with `data`, for the table of a test. */
export function readTool(name: string, params: z.ZodRawShape, run: (args: Record<string, unknown>) => unknown, module?: string): WorkspaceTool {
  return {
    name,
    description: `Fake ${name}.`,
    mode: "read",
    paging: { by: "one-call", why: "a fake" },
    params,
    ...(module ? { module } : {}),
    execute: async (_api, args) => ({ ok: true, data: run(args) }),
  };
}
