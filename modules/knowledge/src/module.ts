// knowledge — a Knowledge Base: rich Markdown entries (notes, references, SOPs,
// prompts, papers) with custom fields, tags, attachments, and the four views.
// A domain (a noun you manage): bare name, opt-in, its own nav entry + table.
// The entry BODY is a `richtext` field (Markdown editor), the field type shipped
// in KB phase 1. Categorise inside one vault via the `kind` choice + tags; the
// `pinned` flag surfaces an entry in the Quick Access drawer (a later phase).
//
// An entry can be put under revision control (work instructions, specs, SOPs,
// safety data sheets): drafted, approved, released, read and signed for, and
// attached to what it is for. docs/modules/knowledge.md.
//
// Spec: docs/design-decisions/knowledge-base.md. This is phase 2 (the domain);
// instanceability is `single` for now — one vault, categorised inside — with
// multi-instance (several named vaults) a documented fast-follow.

import { defineModule } from "@cobblr/platform-contract";

/** The records a person works to an instruction on, or to a customer's spec. A
 *  module with its own kind of job, operation or work centre adds it here. */
const WORKED_TO = ["inventory:part", "builds:build", "sales:order", "sales:customer", "projects:project", "machines:machine", "assets:asset", "core-locations:location"];

export default defineModule({
  name: "knowledge",
  version: "0.3.1",
  maturity: "beta",
  displayName: "Knowledge Base",
  description:
    "Notes, how-tos and references in one place, with the ones you use most pinned to the top. Work instructions and specs can be kept under revision control: approved before anyone uses them, and signed for by the people who have to read them.",
  icon: "book-open",
  band: "stock",
  autoEnable: false, // opt-in — "do you keep a knowledge base?"

  schema: {
    tablePrefix: "knowledge_",
    migrationsDir: "./migrations",
  },

  api: () => import("./api/index.js"),

  dependencies: [],
  operatesOn: [...new Set(WORKED_TO.map((kind) => kind.split(":")[0]!))],
  navKind: "collection",

  provides: {
    entityKinds: [
      {
        id: "knowledge:entry",
        displayName: "Entry",
        displayNamePlural: "Entries",
        icon: "book-open",
        profile: "digital-record",
        // These are the module's NATIVE columns (a manifest entity-kind field is
        // a simple typed column — no choices/renderer/richtext; those belong to
        // USER field-defs). The `body` is a plain text column that stores a
        // Markdown string; the knowledge UI renders + edits it with the shared
        // Markdown editor (KB phase 1). `kind`'s category choices live in the UI.
        fields: [
          { name: "title", type: "text", role: "title", required: true },
          { name: "body", type: "text" }, // Markdown string — rendered by the UI
          { name: "kind", type: "text", role: "subtitle" }, // in-vault category
          { name: "pinned", type: "boolean" }, // surfaced in Quick Access (later)
          { name: "code", type: "text" }, // owned code → barcode renderer (later)
          { name: "metadata", type: "object" },
          { name: "controlled", type: "boolean", readOnly: true },
          { name: "doc_status", type: "text", label: "Document status", readOnly: true },
          { name: "rev", type: "text", label: "Revision", readOnly: true },
          { name: "effective_date", type: "date", readOnly: true },
        ],
        exposableFields: ["title", "body", "kind", "pinned", "code", "metadata", "controlled", "doc_status", "rev", "effective_date"],
        detailRoute: "/knowledge/{id}",
        getEndpoint: "/entries/{id}",
        createEndpoint: "/entries",
        updateEndpoint: "/entries/{id}",
        deleteEndpoint: "/entries/{id}",
        deleteBy: "member",
      },
      {
        // AI-CRUD: created by knowledge:start-revision, which copies the text in force and picks the next label; edited and thrown away here only while it is a draft.
        id: "knowledge:revision",
        displayName: "Document revision",
        displayNamePlural: "Document revisions",
        icon: "file-clock",
        profile: "digital-record",
        fields: [
          { name: "title", type: "text", role: "title", required: true },
          { name: "rev", type: "text", label: "Revision", role: "subtitle" },
          { name: "status", type: "text", readOnly: true },
          { name: "body", type: "text" },
          { name: "change_notes", type: "text", role: "summary" },
          { name: "effective_date", type: "date" },
          { name: "read_again", type: "boolean", label: "Has to be read again" },
          { name: "entry_id", type: "text", readOnly: true },
          { name: "released_at", type: "date", readOnly: true },
          { name: "obsoleted_at", type: "date", readOnly: true },
        ],
        exposableFields: ["title", "rev", "status", "body", "change_notes", "effective_date", "read_again", "entry_id", "released_at", "obsoleted_at"],
        detailRoute: "/knowledge/revisions/{id}",
        getEndpoint: "/revisions/{id}",
        listEndpoint: "/revisions",
        updateEndpoint: "/revisions/{id}",
        deleteEndpoint: "/revisions/{id}",
        deleteBy: "member",
      },
    ],
  },

  contributes: {
    panels: [
      ...WORKED_TO.map((target) => ({ id: "knowledge:documents", surface: "entity-detail-panel" as const, target, title: "Instructions and specs", ...(target === "inventory:part" ? { appliesTo: { traits: ["physical" as const] } } : {}) })),
    ],
  },

  exposes: {
    notifications: [
      { eventType: "knowledge.review-asked", label: "Documents to approve", description: "A revision of a controlled document is waiting for approval." },
      { eventType: "knowledge.to-read", label: "Documents to read", description: "A document you have to read was released or changed." },
    ],
    events: [
      "knowledge.entry.created",
      "knowledge.entry.updated",
      "knowledge.entry.deleted",
      "knowledge.revision.submitted",
      "knowledge.revision.released",
      "knowledge.document.obsolete",
      "knowledge.document.acknowledged",
    ],
    eventPayloads: {
      "knowledge.revision.submitted": ["entryId", "revisionId", "title", "rev"],
      "knowledge.revision.released": ["entryId", "revisionId", "title", "rev", "code", "effectiveDate"],
      "knowledge.document.obsolete": ["entryId", "title", "rev", "reason"],
      "knowledge.document.acknowledged": ["entryId", "title", "rev", "reader"],
    },
    actions: [
      { // ACTION-TEMPLATE: one life of a document, so its steps share documents.ts and are registered together in api/document-actions.ts; api/tests/the-floor-only-reads-the-released-revision.test.ts and a-job-released-on-a-drawing-keeps-it-until-a-person-decides.test.ts run them
        group: "organise",
        id: "knowledge:control-document",
        changes: "records",
        // ADMIN-ONLY: it takes the text off the page until it is approved, or approves it as it stands; grant it to whoever keeps the documents
        runBy: "admin",
        examples: ["put this work instruction under revision control", "make this SOP a controlled document, it's already in use"],
        label: "Put under revision control",
        description: "Keep this entry as a controlled document: from now on its text changes only through a revision that somebody approves. Its text becomes the first draft, or, with in_use, the first released revision.",
        icon: "file-lock-2",
        appliesTo: { kinds: ["knowledge:entry"] },
        invokeHandler: "knowledge.control-document",
        argsSchema: {
          in_use: { label: "It is in use already: release this text as it is", type: "boolean", ask: true },
          rev: { label: "What this revision is called (A unless you say)", type: "text", ask: true },
          effective_date: { label: "In use since (optional)", type: "date" },
        },
      },
      { // ACTION-TEMPLATE: one life of a document, so its steps share documents.ts and are registered together in api/document-actions.ts; api/tests/the-floor-only-reads-the-released-revision.test.ts and a-job-released-on-a-drawing-keeps-it-until-a-person-decides.test.ts run them
        group: "organise",
        id: "knowledge:start-revision",
        changes: "records",
        runBy: "member",
        examples: ["start a new revision of the cure oven instruction", "revise this SOP, the wash is 140 F now"],
        label: "Start a revision",
        description: "Draft the next revision of a controlled document from the text in force, which stays in use until the draft is approved. Pass body to write the new text now; edit it after as a knowledge:revision record. read_again false means people who read the last one need not read this.",
        icon: "file-pen",
        appliesTo: { kinds: ["knowledge:entry"] },
        invokeHandler: "knowledge.start-revision",
        argsSchema: {
          rev: { label: "What it is called (the next letter or number unless you say)", type: "text" },
          change_notes: { label: "What changes", type: "text", ask: true },
          title: { label: "Title, when it changes", type: "text" },
          body: { label: "The new text, in Markdown", type: "text" },
          read_again: { label: "Everyone has to read it again (yes unless you say no)", type: "boolean" },
        },
      },
      { // ACTION-TEMPLATE: one life of a document, so its steps share documents.ts and are registered together in api/document-actions.ts; api/tests/the-floor-only-reads-the-released-revision.test.ts and a-job-released-on-a-drawing-keeps-it-until-a-person-decides.test.ts run them
        group: "organise",
        id: "knowledge:submit-revision",
        changes: "records",
        runBy: "member",
        examples: ["send this draft for approval", "ask Dana to approve the new revision"],
        label: "Send for approval",
        description: "Send a controlled document's draft for approval. Its text is locked from then on, so what is approved is what was reviewed. approver names one person from the People list; without it, everyone set to hear about approvals is told.",
        icon: "send",
        appliesTo: { kinds: ["knowledge:entry"] },
        invokeHandler: "knowledge.submit-revision",
        argsSchema: { approver: { label: "Who should approve it (optional)", type: "text", choicesFrom: "people", ask: true } },
      },
      { // ACTION-TEMPLATE: one life of a document, so its steps share documents.ts and are registered together in api/document-actions.ts; api/tests/the-floor-only-reads-the-released-revision.test.ts and a-job-released-on-a-drawing-keeps-it-until-a-person-decides.test.ts run them
        group: "organise",
        id: "knowledge:return-revision",
        changes: "records",
        runBy: "member",
        examples: ["send the revision back, step 4 is missing", "take the draft back, I'm not done"],
        label: "Take back to a draft",
        description: "Turn a revision that is waiting for approval, or approved for a later day, back into a draft so it can be changed. Nothing in use changes.",
        icon: "undo-2",
        appliesTo: { kinds: ["knowledge:entry"] },
        invokeHandler: "knowledge.return-revision",
        argsSchema: { note: { label: "What needs changing (optional)", type: "text", ask: true } },
      },
      { // ACTION-TEMPLATE: one life of a document, so its steps share documents.ts and are registered together in api/document-actions.ts; api/tests/the-floor-only-reads-the-released-revision.test.ts and a-job-released-on-a-drawing-keeps-it-until-a-person-decides.test.ts run them
        group: "organise",
        id: "knowledge:approve-revision",
        changes: "records",
        // ADMIN-ONLY: it decides what everyone works to; grant it to whoever approves documents
        runBy: "admin",
        examples: ["approve this revision", "approve rev B, effective January 15"],
        label: "Approve and release",
        description: "Approve the revision that is waiting. It replaces the one in use today, or on effective_date when that is later, the old one becomes obsolete, and the people who have to read it are told.",
        icon: "badge-check",
        appliesTo: { kinds: ["knowledge:entry"] },
        invokeHandler: "knowledge.approve-revision",
        argsSchema: {
          effective_date: { label: "In use from (today unless you say)", type: "date", ask: true },
          note: { label: "Note (optional)", type: "text" },
        },
      },
      { // ACTION-TEMPLATE: one life of a document, so its steps share documents.ts and are registered together in api/document-actions.ts; api/tests/the-floor-only-reads-the-released-revision.test.ts and a-job-released-on-a-drawing-keeps-it-until-a-person-decides.test.ts run them
        group: "organise",
        id: "knowledge:make-obsolete",
        changes: "records",
        // ADMIN-ONLY: it takes an instruction away from the people working to it; grant it to whoever approves documents
        runBy: "admin",
        examples: ["this spec is obsolete", "withdraw the old masking instruction"],
        label: "Make obsolete",
        description: "Take a controlled document out of use without replacing it. Its text no longer shows where work is done; its revisions and who read them are kept.",
        icon: "archive",
        appliesTo: { kinds: ["knowledge:entry"] },
        invokeHandler: "knowledge.make-obsolete",
        argsSchema: { reason: { label: "Why (optional)", type: "text", ask: true } },
      },
      { // ACTION-TEMPLATE: one life of a document, so its steps share documents.ts and are registered together in api/document-actions.ts; api/tests/the-floor-only-reads-the-released-revision.test.ts and a-job-released-on-a-drawing-keeps-it-until-a-person-decides.test.ts run them
        // UI-SCREEN: /knowledge
        group: "organise",
        id: "knowledge:set-readers",
        changes: "records",
        // ADMIN-ONLY: it says who has to be trained on what; grant it to whoever keeps the documents
        runBy: "admin",
        examples: ["everyone has to read this safety sheet", "Sam and Dana have to read the oven instruction"],
        label: "Choose who has to read it",
        description: "Say who has to read a controlled document: read_by nobody, everyone, or named with readers (names or ids from the People list, or { kind, id } of a worker's record). They are asked again when a revision is released.",
        icon: "users",
        appliesTo: { kinds: ["knowledge:entry"] },
        invokeHandler: "knowledge.set-readers",
        userInvokable: false,
        argsSchema: {
          read_by: { label: "Who reads it", type: "text", required: true, choices: [{ value: "nobody", label: "Nobody has to" }, { value: "everyone", label: "Everyone" }, { value: "named", label: "These people" }] },
          readers: { label: "The people, for named", type: "json" },
        },
      },
      { // ACTION-TEMPLATE: one life of a document, so its steps share documents.ts and are registered together in api/document-actions.ts; api/tests/the-floor-only-reads-the-released-revision.test.ts and a-job-released-on-a-drawing-keeps-it-until-a-person-decides.test.ts run them
        // UI-SCREEN: /knowledge
        group: "organise",
        id: "knowledge:record-reading",
        changes: "records",
        runBy: "member",
        examples: ["I've read this instruction", "Sam has read the new safety sheet"],
        label: "I have read this",
        description: "Record that the released revision was read: by the person asking, or by reader (a name or id from the People list, or { kind, id } of a worker's record) for someone with no sign-in. Pass rev, the revision they read, so a newer one is never signed for unread. Never record it for somebody who did not say so.",
        icon: "book-check",
        appliesTo: { kinds: ["knowledge:entry"] },
        invokeHandler: "knowledge.record-reading",
        userInvokable: false,
        argsSchema: {
          rev: { label: "The revision that was read", type: "text" },
          reader: { label: "Who read it, when it was not you", type: "json" },
        },
      },
      { // ACTION-TEMPLATE: one life of a document, so its steps share documents.ts and are registered together in api/document-actions.ts; api/tests/the-floor-only-reads-the-released-revision.test.ts and a-job-released-on-a-drawing-keeps-it-until-a-person-decides.test.ts run them
        // UI-REACH: the Instructions and specs panel on the record picks the document from a search; a bare text box would ask for its exact name.
        group: "organise",
        id: "knowledge:attach-document",
        changes: "records",
        runBy: "member",
        examples: ["attach the cure oven instruction to this part", "this job follows AAMA 2604, attach it"],
        label: "Attach a document",
        description: "Attach a knowledge base entry (a work instruction, a spec, a safety data sheet) to this record, so its released revision shows here. document is its title, number or id.",
        icon: "paperclip",
        // DELIBERATELY universal: anything work is done on, at or with can have an instruction.
        appliesTo: { any: true },
        invokeHandler: "knowledge.attach-document",
        userInvokable: false,
        argsSchema: { document: { label: "Which document", type: "text", required: true } },
      },
      { // ACTION-TEMPLATE: one life of a document, so its steps share documents.ts and are registered together in api/document-actions.ts; api/tests/the-floor-only-reads-the-released-revision.test.ts and a-job-released-on-a-drawing-keeps-it-until-a-person-decides.test.ts run them
        // UI-REACH: the remove button beside each document in the same panel.
        group: "organise",
        id: "knowledge:detach-document",
        changes: "records",
        runBy: "member",
        examples: ["take the old spec off this part"],
        label: "Detach a document",
        description: "Stop showing a document on this record. The document itself stays. document is its title, number or id.",
        icon: "x",
        // DELIBERATELY universal: the way back from attaching to anything.
        appliesTo: { any: true },
        invokeHandler: "knowledge.detach-document",
        userInvokable: false,
        argsSchema: { document: { label: "Which document", type: "text", required: true } },
      },
      { // ACTION-TEMPLATE: one life of a document, so its steps share documents.ts and are registered together in api/document-actions.ts; api/tests/the-floor-only-reads-the-released-revision.test.ts and a-job-released-on-a-drawing-keeps-it-until-a-person-decides.test.ts run them
        // UI-REACH: the Instructions and specs panel offers it where a job's documents are listed; the job's release calls it.
        group: "organise",
        id: "knowledge:pin-released-documents",
        changes: "records",
        runBy: "member",
        examples: ["release this job against the drawing in force"],
        label: "Release against the documents in force",
        description: "Keep, on this record, the revision of each released document that is in force for the part (from: [{kind, id}]). A newer revision released later never moves it by itself: it stops the next step until a person decides.",
        icon: "map-pin",
        // DELIBERATELY universal: a job, an operation or any record can be released against a part's documents.
        appliesTo: { any: true },
        invokeHandler: "knowledge.pin-released-documents",
        userInvokable: false,
        argsSchema: { from: { label: "The part whose released documents it is made to", type: "json", required: true } },
      },
      { // ACTION-TEMPLATE: one life of a document, so its steps share documents.ts and are registered together in api/document-actions.ts; api/tests/the-floor-only-reads-the-released-revision.test.ts and a-job-released-on-a-drawing-keeps-it-until-a-person-decides.test.ts run them
        // UI-REACH: the Instructions and specs panel shows the same list; this is the read a floor screen, an estimate and a certificate ask for.
        group: "organise",
        id: "knowledge:pinned-documents",
        changes: "records",
        runBy: "member",
        examples: ["which drawing revision is this job made to", "is a newer drawing waiting on this job"],
        label: "Documents it was released against",
        description: "The revision of each document this record was released against, with the file, and the sentence for any newer revision nobody has decided about. also adds other records to look on.",
        icon: "map-pin",
        // DELIBERATELY universal: asked of whatever is being worked on.
        appliesTo: { any: true },
        invokeHandler: "knowledge.pinned-documents",
        userInvokable: false,
        effect: "none" as const,
        argsSchema: { also: { label: "Other records to look on", type: "json" } },
      },
      { // ACTION-TEMPLATE: one life of a document, so its steps share documents.ts and are registered together in api/document-actions.ts; api/tests/the-floor-only-reads-the-released-revision.test.ts and a-job-released-on-a-drawing-keeps-it-until-a-person-decides.test.ts run them
        group: "organise",
        id: "knowledge:decide-drawing-change",
        changes: "records",
        // ADMIN-ONLY: it decides what a released job is made to; grant it to whoever decides about drawing changes.
        runBy: "admin",
        examples: ["carry on with revision B, the customer agreed", "move this job to the new drawing"],
        label: "Decide about a newer revision",
        description: "A document was released again after this record was released against it. Move to the newer revision (choice: move), or carry on with the one it was released against (choice: keep, and say why). It is kept with who decided. document is its title, number or id.",
        icon: "history",
        // DELIBERATELY universal: whatever was released against a drawing, a job, an operation or a build, is decided about.
        appliesTo: { any: true },
        invokeHandler: "knowledge.decide-drawing-change",
        userInvokable: true,
        argsSchema: {
          document: { label: "Which document", type: "text", required: true },
          choice: { label: "Move to the newer revision, or carry on with the old one", type: "text", choices: [{ value: "move", label: "Move to the newer revision" }, { value: "keep", label: "Carry on with the old one" }], required: true },
          reason: { label: "Why (needed to carry on with the old one)", type: "text" },
        },
      },
      { // ACTION-TEMPLATE: one life of a document, so its steps share documents.ts and are registered together in api/document-actions.ts; api/tests/the-floor-only-reads-the-released-revision.test.ts and a-job-released-on-a-drawing-keeps-it-until-a-person-decides.test.ts run them
        // UI-REACH: the Instructions and specs panel shows the same list; this is the read a traveler and an assistant ask for.
        group: "organise",
        id: "knowledge:released-documents",
        changes: "records",
        runBy: "member",
        examples: ["which instructions apply to this job", "what revision of the spec is this part made to"],
        label: "Released documents",
        description: "List the released documents attached to this record, each with its revision and effective date: what work on it is done to right now. also adds other records to look on (the job's part, its operation, its work centre) as [{ kind, id }]. Changes nothing.",
        icon: "list-checks",
        // DELIBERATELY universal: asked of whatever is being worked on.
        appliesTo: { any: true },
        invokeHandler: "knowledge.released-documents",
        userInvokable: false,
        effect: "none" as const,
        argsSchema: { also: { label: "Other records to look on", type: "json" } },
      },
    ],
  },

  subscribes: [],
  lifecycle: {
    onBoot: async () => {
      const { registerKnowledgeNonPicturesCount } = await import("./count-non-pictures.js");
      registerKnowledgeNonPicturesCount();
      const { registerReleaseSweep } = await import("./release-due.js");
      registerReleaseSweep();
      const { registerPinBlocks } = await import("./pins.js");
      registerPinBlocks();
    },
  },
});
