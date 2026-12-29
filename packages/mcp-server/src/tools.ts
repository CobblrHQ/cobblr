// Tool registration for the Cobblr MCP server.
//
// Each tool maps onto exactly one Cobblr REST endpoint (see client.ts). The
// descriptions are written for the *driving model* (a local Claude Code /
// Desktop), so they explain the build loop, not just the parameters.
//
// Two build loops, both ending at the same validate→apply gate:
//
// A) FROM A TEMPLATE (cheapest, prefer this — most asks are a diff of a near template):
//   1. cobblr_list_workspaces            → pick a slug (or rely on the default)
//   2. cobblr_list_templates             → pick the template nearest the user's ask
//   3. cobblr_authoring_compile          → task="customize-template", base_template_id=<picked>
//   4. (the model edits that template's manifest for the user's intent)
//   5. cobblr_authoring_candidate        → submit; kernel validates
//   6. if invalid → cobblr_authoring_repair_prompt, fix, resubmit (5)
//   7. cobblr_authoring_apply            → install
//
// B) FROM SCRATCH (when no template is close):
//   2. cobblr_authoring_context          → see entity kinds + wireable actions
//   3. cobblr_authoring_compile          → task="create-bundle" (default)
//   4–7. same as above.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CODE_MODE_TOOLS, codeDoorHeaders, mcpAnswerOf, progressTeller } from "@cobblr/code-mode";
import { WORKSPACE_TOOLS, stdioRegistryTool, stdioToolOf } from "@cobblr/workspace-tools";
import { CobblrApiError, type CobblrClient } from "./client.js";
import { FULL_GRANT, offersOwnTool, offersWorkspaceTool, type TokenGrant } from "./offers.js";
import { OWN_TOOL_WORDS, workspaceArg } from "./own-tool-words.js";

function ok(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

function fail(e: unknown) {
  const msg =
    e instanceof CobblrApiError
      ? JSON.stringify(
          { error: { code: e.code, message: e.message, status: e.status, details: e.details } },
          null,
          2,
        )
      : `Unexpected error: ${e instanceof Error ? e.message : String(e)}`;
  return { content: [{ type: "text" as const, text: msg }], isError: true };
}

/** Register the tools this token can run, and only those (offers.ts). */
export function registerTools(server: McpServer, client: CobblrClient, grant: TokenGrant = FULL_GRANT): void {
  const own = {
    registerTool: ((name: string, ...rest: unknown[]) => {
      if (!offersOwnTool(name, grant, client.defaultSlug)) return;
      (server.registerTool as (...a: unknown[]) => unknown)(name, ...rest);
    }) as McpServer["registerTool"],
  };

  own.registerTool("cobblr_list_workspaces", OWN_TOOL_WORDS.cobblr_list_workspaces, async () => {
    try {
      return ok(await client.listOrgs());
    } catch (e) {
      return fail(e);
    }
  });

  own.registerTool("cobblr_list_templates", OWN_TOOL_WORDS.cobblr_list_templates, async ({ workspace }) => {
    try {
      const slug = client.resolveSlug(workspace);
      return ok(await client.listTemplates(slug));
    } catch (e) {
      return fail(e);
    }
  });

  own.registerTool("cobblr_match_template", OWN_TOOL_WORDS.cobblr_match_template, async ({ workspace, intent }) => {
    try {
      const slug = client.resolveSlug(workspace);
      return ok(await client.matchTemplate(slug, intent));
    } catch (e) {
      return fail(e);
    }
  });

  own.registerTool("cobblr_get_template", OWN_TOOL_WORDS.cobblr_get_template, async ({ workspace, template_id }) => {
    try {
      const slug = client.resolveSlug(workspace);
      return ok(await client.getTemplate(slug, template_id));
    } catch (e) {
      return fail(e);
    }
  });

  own.registerTool("cobblr_authoring_context", OWN_TOOL_WORDS.cobblr_authoring_context, async ({ workspace, selected_kinds }) => {
    try {
      const slug = client.resolveSlug(workspace);
      return ok(await client.authoringContext(slug, selected_kinds));
    } catch (e) {
      return fail(e);
    }
  });

  own.registerTool("cobblr_authoring_compile", OWN_TOOL_WORDS.cobblr_authoring_compile, async ({ workspace, intent, selected_kinds, task, base_template_id }) => {
    try {
      const slug = client.resolveSlug(workspace);
      return ok(await client.authoringCompile(slug, intent, selected_kinds, task, base_template_id));
    } catch (e) {
      return fail(e);
    }
  });

  own.registerTool("cobblr_authoring_candidate", OWN_TOOL_WORDS.cobblr_authoring_candidate, async ({ workspace, draft_id, manifest }) => {
    try {
      const slug = client.resolveSlug(workspace);
      return ok(await client.authoringCandidate(slug, draft_id, manifest));
    } catch (e) {
      return fail(e);
    }
  });

  own.registerTool("cobblr_authoring_repair_prompt", OWN_TOOL_WORDS.cobblr_authoring_repair_prompt, async ({ workspace, draft_id }) => {
    try {
      const slug = client.resolveSlug(workspace);
      return ok(await client.authoringRepairPrompt(slug, draft_id));
    } catch (e) {
      return fail(e);
    }
  });

  own.registerTool("cobblr_authoring_apply", OWN_TOOL_WORDS.cobblr_authoring_apply, async ({ workspace, draft_id, confirm }) => {
    try {
      const slug = client.resolveSlug(workspace);
      return ok(await client.authoringApply(slug, draft_id, confirm ?? true));
    } catch (e) {
      return fail(e);
    }
  });

  own.registerTool("cobblr_authoring_list_drafts", OWN_TOOL_WORDS.cobblr_authoring_list_drafts, async ({ workspace }) => {
    try {
      const slug = client.resolveSlug(workspace);
      return ok(await client.authoringListDrafts(slug));
    } catch (e) {
      return fail(e);
    }
  });

  own.registerTool("cobblr_authoring_get_draft", OWN_TOOL_WORDS.cobblr_authoring_get_draft, async ({ workspace, draft_id }) => {
    try {
      const slug = client.resolveSlug(workspace);
      return ok(await client.authoringGetDraft(slug, draft_id));
    } catch (e) {
      return fail(e);
    }
  });

  own.registerTool("cobblr_validate_bundle", OWN_TOOL_WORDS.cobblr_validate_bundle, async ({ workspace, manifest, auto_enable }) => {
    try {
      const slug = client.resolveSlug(workspace);
      return ok(await client.validateBundle(slug, manifest, auto_enable));
    } catch (e) {
      return fail(e);
    }
  });

  own.registerTool("cobblr_install_bundle", OWN_TOOL_WORDS.cobblr_install_bundle, async ({ workspace, manifest, confirm }) => {
    try {
      const slug = client.resolveSlug(workspace);
      return ok(await client.installBundle(slug, manifest, confirm ?? true));
    } catch (e) {
      return fail(e);
    }
  });

  // ── Browser driving (Feature 3) — drive the tab the user has open ──
  // Gated server-side by the user's per-workspace drive grant (off by default);
  // these tools no-op with a clear error when it's off. Drive is navigate-only —
  // it never reads or writes workspace data.
  own.registerTool("cobblr_drive_request_window", OWN_TOOL_WORDS.cobblr_drive_request_window, async ({ workspace }) => {
    try {
      const slug = client.resolveSlug(workspace);
      return ok(await client.driveRequestWindow(slug));
    } catch (e) {
      return fail(e);
    }
  });

  own.registerTool("cobblr_drive_navigate", OWN_TOOL_WORDS.cobblr_drive_navigate, async ({ workspace, path }) => {
    try {
      const slug = client.resolveSlug(workspace);
      return ok(await client.driveNavigate(slug, path));
    } catch (e) {
      return fail(e);
    }
  });

  own.registerTool("cobblr_drive_point", OWN_TOOL_WORDS.cobblr_drive_point, async ({ workspace, selector, x, y, label, ripple }) => {
    try {
      const slug = client.resolveSlug(workspace);
      return ok(await client.drivePresent(slug, { selector, x, y, label, ripple }));
    } catch (e) {
      return fail(e);
    }
  });

  own.registerTool("cobblr_drive_observe", OWN_TOOL_WORDS.cobblr_drive_observe, async ({ workspace }) => {
    try {
      const slug = client.resolveSlug(workspace);
      return ok(await client.driveObserve(slug));
    } catch (e) {
      return fail(e);
    }
  });

  // ──────────────────────────────────────────────────────────────────────
  // OPERATE — read + act on the data of ANY app in the workspace.
  //
  // Registered FROM the shared @cobblr/workspace-tools registry — the same
  // tool set the in-app Ask Cobb chat calls, so the two surfaces stay
  // capability-identical by construction. Adding a workspace-operating tool =
  // one entry in the registry, never a hand-written registration here.
  // (Reads: kinds/records/search/actions. Writes: create/update/delete/
  // invoke-action — direct here, permission-checked server-side; the in-app
  // chat routes the same writes through its user-confirm gate instead.)
  // ──────────────────────────────────────────────────────────────────────

  // Code mode, from the one package the hosted endpoint registers it from. A
  // script changes nothing itself, so a token that can only look is offered it
  // too, with no write tool inside and no plan to apply; each request a script
  // makes carries the door mark that tells the api it is a script's.
  for (const codeTool of CODE_MODE_TOOLS) {
    if (codeTool.changes && grant.access === "look") continue;
    const spec = stdioToolOf(codeTool, workspaceArg);
    server.registerTool(
      spec.name,
      spec.config,
      async (args: Record<string, unknown>, extra) => {
        try {
          const slug = client.resolveSlug(args.workspace as string | undefined);
          const api = client.workspaceApi(slug, codeDoorHeaders());
          const onEvent = progressTeller(extra?._meta?.progressToken, (params) => {
            extra.sendNotification({ method: "notifications/progress", params }).catch(() => {});
          });
          const answer = await codeTool.run(
            {
              api,
              slug,
              lookOnly: grant.access === "look",
              readerKey: api.readerScope ?? slug,
              offers: (t) => offersWorkspaceTool(t, grant),
              showInActivity: true,
              ...(onEvent ? { onEvent } : {}),
            },
            args,
          );
          return mcpAnswerOf(answer);
        } catch (e) {
          return fail(e);
        }
      },
    );
  }

  for (const tool of WORKSPACE_TOOLS) {
    if (!offersWorkspaceTool(tool, grant)) continue;
    const spec = stdioRegistryTool(tool, workspaceArg);
    server.registerTool(
      spec.name,
      spec.config,
      async (args: Record<string, unknown>) => {
        try {
          const slug = client.resolveSlug(args.workspace as string | undefined);
          const result = await tool.execute(client.workspaceApi(slug), args);
          if (!result.ok) {
            return { content: [{ type: "text" as const, text: `Error: ${result.error}` }], isError: true };
          }
          return ok(result.data);
        } catch (e) {
          return fail(e);
        }
      },
    );
  }
}
