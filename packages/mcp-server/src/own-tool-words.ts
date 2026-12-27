// What the model is told about each of this server's own tools, with nothing
// else in the file: the server registers them from here, and the lint that
// counts what every turn sends reads the same words without loading the
// server (scripts/lint-tool-descriptions.ts, #9933). A tool written anywhere
// else is refused by that lint.
import { z } from "zod";

export const workspaceArg = {
  workspace: z.string().optional().describe("Workspace slug (cobblr_list_workspaces). Optional when COBBLR_ORG_SLUG is set."),
};

export const OWN_TOOL_WORDS = {
  cobblr_list_workspaces: {
    title: "List Cobblr workspaces",
    description:
      "List the workspaces (orgs) this API token can access, with their slugs and your role. Call this first if you don't know which workspace slug to use.",
    inputSchema: {},
  },
  cobblr_list_templates: {
    title: "List flagship templates",
    description:
      "List the curated starting templates (home inventory, collection+maintenance, garden, lego, …) with their use_case phrases and required modules. PREFER starting from one: pick the nearest to the user's ask, then cobblr_authoring_compile with task='customize-template' and base_template_id.",
    inputSchema: { ...workspaceArg },
  },
  cobblr_match_template: {
    title: "Match an intent to the nearest template (server-side)",
    description:
      "Ask Cobblr's own cheap AI which template best fits a plain-English idea, returning {template_id, confidence, reason, ai}. Optional: you can read cobblr_list_templates and pick yourself (free, no server inference). `ai:false` means no AI provider is configured server-side, so fall back to listing templates.",
    inputSchema: {
      ...workspaceArg,
      intent: z.string().min(1).max(4000).describe("Plain-English description of the app the user wants."),
    },
  },
  cobblr_get_template: {
    title: "Get a template",
    description:
      "Fetch one template's full detail, including its starting bundle manifest. Use this to see exactly what you'll be editing when customizing.",
    inputSchema: {
      ...workspaceArg,
      template_id: z.string().describe("Template id from cobblr_list_templates (e.g. 'home-inventory')."),
    },
  },
  cobblr_authoring_context: {
    title: "Inspect buildable context",
    description:
      "Show the entity kinds (with their fields) and the actions those kinds can be wired to, in this workspace. This is the 'minimal sufficient context' for building a bundle, read it before composing a manifest so you only reference ids that exist. Optionally narrow to specific kinds.",
    inputSchema: {
      ...workspaceArg,
      selected_kinds: z
        .array(z.string())
        .optional()
        .describe("Entity-kind ids to focus on, e.g. ['inventory:part']. Omit for all enabled kinds."),
    },
  },
  cobblr_authoring_compile: {
    title: "Compile intent into a build draft",
    description:
      "Turn a plain-English description of what the user wants into a persisted draft and a compiled prompt. The prompt tells you exactly what bundle manifest to produce (from scratch) or how to edit a template. After this, YOU produce the manifest, then submit it with cobblr_authoring_candidate. PREFER task='customize-template' with a base_template_id (cheaper, higher quality); use the default 'create-bundle' only when no template is close.",
    inputSchema: {
      ...workspaceArg,
      intent: z
        .string()
        .min(1)
        .max(4000)
        .describe("Plain-English description of the app change the user wants."),
      selected_kinds: z
        .array(z.string())
        .optional()
        .describe("Entity-kind ids to scope the build to (keeps context minimal). Optional; defaults to the template's kinds for customize-template."),
      task: z
        .string()
        .optional()
        .describe("'create-bundle' (default, from scratch) or 'customize-template' (preferred)."),
      base_template_id: z
        .string()
        .optional()
        .describe("Required for 'customize-template': a template id from cobblr_list_templates."),
    },
  },
  cobblr_authoring_candidate: {
    title: "Submit a candidate bundle manifest",
    description:
      "Submit the bundle manifest you produced (from the compiled prompt) for a draft. The Cobblr kernel validates it (structure + that every referenced kind/action/module exists + collisions) and returns { valid, errors, preview }. NOTHING is applied yet. If valid:false, call cobblr_authoring_repair_prompt, fix the manifest, and resubmit.",
    inputSchema: {
      ...workspaceArg,
      draft_id: z.string().describe("The draft_id returned by cobblr_authoring_compile."),
      manifest: z
        .record(z.unknown())
        .describe("The bundle manifest object (id, version, name, requires[], field_defs[], wires[])."),
    },
  },
  cobblr_authoring_repair_prompt: {
    title: "Get a repair prompt for a rejected draft",
    description:
      "When a submitted candidate was invalid, get a prompt that restates the original ask plus the rejected manifest and the validation errors, so you can produce a corrected manifest and resubmit with cobblr_authoring_candidate.",
    inputSchema: {
      ...workspaceArg,
      draft_id: z.string().describe("The draft_id whose candidate failed validation."),
    },
  },
  cobblr_authoring_apply: {
    title: "Apply a validated bundle",
    description:
      "Install the validated candidate for a draft into the workspace (adds the custom fields + wires). This is the only step that MUTATES the app. Re-validates before applying. Only call after cobblr_authoring_candidate returned valid:true and the user has confirmed they want it applied.",
    inputSchema: {
      ...workspaceArg,
      draft_id: z.string().describe("The draft_id whose candidate is valid and should be applied."),
      confirm: z
        .boolean()
        .optional()
        .describe("Auto-enable any required-but-disabled modules. Defaults to true."),
    },
  },
  cobblr_authoring_list_drafts: {
    title: "List build drafts",
    description: "List recent build drafts in this workspace (history + status).",
    inputSchema: { ...workspaceArg },
  },
  cobblr_authoring_get_draft: {
    title: "Get a build draft",
    description: "Fetch one draft's full detail (intent, compiled prompt, candidate, validation).",
    inputSchema: {
      ...workspaceArg,
      draft_id: z.string().describe("The draft_id to fetch."),
    },
  },
  cobblr_validate_bundle: {
    title: "Validate a hand-written bundle",
    description:
      "Validate a bundle manifest directly (without going through a draft). Returns { valid, errors, preview }. Use this when you already have a manifest and just want to check it. Applies nothing.",
    inputSchema: {
      ...workspaceArg,
      manifest: z.record(z.unknown()).describe("The bundle manifest object to validate."),
      auto_enable: z
        .boolean()
        .optional()
        .describe("Treat required-but-disabled modules as enable-able when previewing."),
    },
  },
  cobblr_install_bundle: {
    title: "Install a hand-written bundle",
    description:
      "Validate and install a bundle manifest directly (without a draft). MUTATES the app. Prefer the draft flow (compile → candidate → apply) for AI-built bundles; use this for a manifest you already trust.",
    inputSchema: {
      ...workspaceArg,
      manifest: z.record(z.unknown()).describe("The bundle manifest object to install."),
      confirm: z
        .boolean()
        .optional()
        .describe("Auto-enable any required-but-disabled modules. Defaults to true."),
    },
  },
  cobblr_drive_request_window: {
    title: "Ask to drive the user's open window",
    description:
      "Ask Cobblr to prompt the user to pick which open browser tab you may drive. Returns { tabs } (how many of the user's tabs got the prompt). The user taps 'use this window' in ONE tab; after that, cobblr_drive_navigate will move that window. If tabs:0 the user has no Cobblr tab open in this workspace, or browser driving is off (turn it on at /me/drive).",
    inputSchema: { ...workspaceArg },
  },
  cobblr_drive_navigate: {
    title: "Navigate the user's driven window",
    description:
      "Open a page in the window the user chose. Returns { ok, delivered }; delivered:false means no window is currently bound, call cobblr_drive_request_window first. This is a shared session: the user can still act; just open the page and let them continue.",
    inputSchema: {
      ...workspaceArg,
      path: z
        .string()
        .min(1)
        .max(2000)
        .describe("App-relative path starting with '/', e.g. '/inventory?filter=red' or '/app/intake'. Never an absolute URL."),
    },
  },
  cobblr_drive_point: {
    title: "Point at something in the driven window",
    description:
      "Show the user WHERE you're pointing: a cursor (optional click ripple and label) on the bound window. Give a CSS selector (preferred) OR x/y viewport coordinates. Returns { ok, delivered }; delivered:false means no window is bound. Use this to say 'I'm clicking here' / 'look at this' as you narrate.",
    inputSchema: {
      ...workspaceArg,
      selector: z.string().max(400).optional().describe("A CSS selector to point at (scrolled into view). Prefer this over x/y."),
      x: z.number().optional().describe("Viewport X (px), when no selector."),
      y: z.number().optional().describe("Viewport Y (px), when no selector."),
      label: z.string().max(120).optional().describe("A short caption shown next to the cursor, e.g. 'click here'."),
      ripple: z.boolean().optional().describe("Show a click-ripple animation at the point."),
    },
  },
  cobblr_drive_observe: {
    title: "See what the user just did",
    description:
      "Drain the buffered user actions (clicks + page changes) the user took in the driven window since your last call, so you can follow along in a shared session. Returns { events:[…] } (oldest first) and clears the buffer. Requires the user's grant to be 'navigate + observe'; returns an observe_off error otherwise. Poll this between your own moves.",
    inputSchema: { ...workspaceArg },
  },
} satisfies Record<string, { title: string; description: string; inputSchema: z.ZodRawShape }>;
