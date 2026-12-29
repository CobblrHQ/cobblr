export {
  CHAT_CODE_TOOLS,
  CODE_MODE_TOOLS,
  codeModeTool,
  describeTypes,
  runCode,
  scriptTools,
  toolHostFor,
  answerOf,
  OUTPUT_MAX,
  RUN_PARAMS,
  TYPES_PARAMS,
  APPLY_PARAMS,
  type CodeModeAnswer,
  type CodeModeContext,
  type CodeModeTool,
} from "./tools.js";
export { DEFAULT_LIMITS, runScript, headingsIn, type LimitName, type RunEvent, type RunLimits, type RunOutcome, type ToolHost } from "./sandbox.js";
export { mcpAnswerOf, progressTeller, RUN_META, type McpAnswer, type ProgressParams } from "./mcp-answer.js";
export { planKeeper, type KeptPlan } from "./plan-writer.js";
export { RunLimiter, type RunLimiterOptions } from "./run-limiter.js";
export { interfaceNameOf, kindDeclaration, toolsDeclaration } from "./declarations.js";

import { CODE_DOOR, DOOR_HEADER } from "@cobblr/platform-contract/ai-door";

/** The header every request a script makes carries, and so every transport
 *  that serves cobblr_run spreads into the requests it makes for one: the api
 *  then treats the request as an assistant's, at most as trusted as MCP. */
export function codeDoorHeaders(): Record<string, string> {
  return { [DOOR_HEADER]: CODE_DOOR };
}
