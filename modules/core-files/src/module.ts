// core-files — foundational file storage + image variants.
//
// Every Cobblr app eventually wants to attach a photo, a PDF receipt,
// a sample 3MF — without core-files each module would either glue
// together its own bytes-on-disk layout (drift + duplication) or punt
// to "store the URL". This module is the platform's canonical answer:
// upload once, attach polymorphically, retrieve with sensible
// thumbnails.
//
// Band: foundational. Always on for a fresh tenant; can't be disabled
// without breaking attachments other modules already created.
//
// Storage: bytes live on the host filesystem under
//   <COBBLR_FILES_ROOT>/<orgId>/<fileId>/
// — see api/storage.ts. Default root is ./_files (relative to api
// cwd); deployments override with COBBLR_FILES_ROOT.

import { defineModule } from "@cobblr/platform-contract";

export default defineModule({
  name: "core-files",
  version: "0.11.4",
  displayName: "Files",
  description:
    "Keep photos, manuals and other files with the things they belong to.",
  icon: "image",
  band: "foundational",

  // Browse-not-configure: this is a page you VISIT, so it owns a nav entry
  // and one canonical URL rather than living under /configuration.
  nav: {
    label: "Files",
    route: "/files",
    icon: "files",
  },
  // It draws its Files section onto a part's page (contributes.panels), which
  // is declaring that it works on inventory. It is still a place you keep
  // things, not a tool you go to, so the sidebar keeps it with collections.
  operatesOn: ["inventory", "builds"],
  navKind: "collection",

  schema: {
    // Convention from sibling modules: prefix is module-name +
    // underscore. Hyphens aren't legal in identifiers so 'core-files'
    // becomes 'core_files_'. Tables: core_files_files (the row per
    // upload), core_files_attachments (polymorphic link).
    tablePrefix: "core_files_",
    migrationsDir: "./migrations",
  },

  api: () => import("./api/index.js"),

  // ──────────────── Pillar A — entity kinds we provide ─────────────
  provides: {
    entityKinds: [
      {
        // AI-CRUD: no create — file records are born from multipart upload
        // (no JSON create route). Update renames or moves one (its name and
        // folder; the bytes never change), and delete is soft.
        id: "core-files:file",
        updateEndpoint: "/files/{id}",
        deleteEndpoint: "/files/{id}",
        deleteBy: "member",
        displayName: "File",
        displayNamePlural: "Files",
        icon: "image",
        // A stored bytes-on-disk artefact: digital, unique (each
        // upload's a distinct row, even if filenames repeat), durable,
        // persists indefinitely until deleted — `digital-record`
        // maps cleanly.
        profile: "digital-record",
        fields: [
          { name: "filename", type: "text", role: "title", required: true },
          { name: "mime_type", type: "text" },
          { name: "size_bytes", type: "number" },
          { name: "kind", type: "text" },
          { name: "width", type: "number" },
          { name: "height", type: "number" },
          { name: "metadata", type: "object" },
          // Path to the canonical-display variant ("medium" for images,
          // "original" for everything else). Modules that want to
          // embed this entity render via this field.
          { name: "image_path", type: "image-path", role: "image" },
        ],
        // Cross-module exposable: enough to render a card (filename
        // + image preview + size). Internal-only: sha256, variants
        // map, owner_user_id — not relevant outside the files module.
        exposableFields: [
          "filename",
          "mime_type",
          "size_bytes",
          "kind",
          "width",
          "height",
          "image_path",
        ],
        detailRoute: "/files/{id}",
      },
    ],
  },

  dependencies: [],

  exposes: {
    events: [
      "core-files.file.uploaded",
      "core-files.file.deleted",
      "core-files.file.restored",
      "core-files.attachment.created",
      "core-files.attachment.deleted",
      // A receipt text file held a store sign-in link (#5461): only its id, never the link.
      "core-files.file.sign_in_found",
    ],
    actions: [
      {
        group: "lifecycle",
        id: "core-files:restore",
        changes: "records",
        runBy: "member",
        label: "Restore from Recently deleted",
        description:
          "Brings a file back from Recently deleted, where it was. A deleted file stays there for 30 days before it is removed for good.",
        appliesTo: { kinds: ["core-files:file"] },
        recordOptional: true,
        userInvokable: false,
        examples: ["restore the photo I deleted", "bring back the manual I deleted yesterday"],
        invokeHandler: "core-files.restore",
        argsSchema: {
          file_id: { label: "File", type: "text" },
        },
      },
      {
        group: "organise",
        id: "core-files:attach-file",
        changes: "records",
        runBy: "member",
        examples: ["attach the drill manual to this one too", "put the receipt on the new laptop"],
        undoable: true,
        label: "Attach a file",
        description:
          "Attach a file already in this workspace's Files (a manual, a receipt, a photo) to this record, by its name. Undo takes it off again. A new file comes in through the scan inbox, not here.",
        // DELIBERATELY universal: the Files panel attaches to any record, so anything that can hold a file can be given one.
        appliesTo: { any: true },
        invokeHandler: "core-files.attach-file",
        userInvokable: false,
        argsSchema: {
          file: { label: "Which file (its name)", type: "text", required: true },
        },
      },
      {
        group: "organise",
        id: "core-files:detach-file",
        changes: "records",
        runBy: "member",
        examples: ["take the old manual off this drill"],
        undoable: true,
        label: "Take a file off",
        description: "Take a file off this record by its name. The file stays in Files and on any other record it is on; Undo puts it back.",
        // DELIBERATELY universal: mirrors attach-file — anything a file can be put on, it can be taken off.
        appliesTo: { any: true },
        invokeHandler: "core-files.detach-file",
        userInvokable: false,
        argsSchema: {
          file: { label: "Which file (its name)", type: "text", required: true },
        },
      },
      {
        group: "organise",
        // UI-REACH: a picture the person gave the assistant; the app uploads through the file picker (POST /files), and a form cannot carry the bytes
        id: "core-files:upload-photo",
        changes: "records",
        runBy: "member",
        undoable: true,
        examples: ["upload this photo", "save the picture I just sent", "crop this photo to its left half and keep it"],
        label: "Upload a photo",
        description:
          "Uploads a picture the person gave the assistant (base64 bytes, up to 8 MB) into this workspace's Files, as an upload from the app would be, and returns its file_id for set-photo, add_thing, add-things-from-photo and attach-file. A crop keeps part of it. It changes no record; Undo puts the uploaded file in Recently deleted. A big picture should not ride as base64 through your context: ask platform:make-upload-address for a one-use address and send the file there.",
        scope: "workspace",
        invokeHandler: "core-files.upload-photo",
        userInvokable: false,
        argsSchema: {
          image_base64: { label: "The picture's bytes, base64 (a JPEG, PNG, WebP or GIF)", type: "text", required: true },
          filename: { label: "Its name", type: "text" },
          crop: { label: "The part to keep, as shares of the picture 0 to 1: {left, top, width, height}; the left half is {left: 0, top: 0, width: 0.5, height: 1}", type: "json" },
        },
      },
    ],
  },

  // A part's page is the inventory module's own and cannot draw the web
  // app's Files section, so a part had nowhere to keep a manual, a receipt or a
  // bill of sale, and nowhere to paste one (#4523). The other record pages draw
  // Files themselves.
  contributes: {
    panels: [
      {
        id: "core-files:files",
        surface: "entity-detail-panel" as const,
        target: "inventory:part",
        title: "Files",
      },
      {
        // Drawings and CAD exports of one revision of a part.
        id: "core-files:files",
        surface: "entity-detail-panel" as const,
        target: "builds:item-revision",
        title: "Design files",
      },
    ],
  },

  subscribes: [],

  lifecycle: {
    onBoot: async () => {
      const { registerDeletedFilesHeal } = await import("./heal-deleted-records.js");
      registerDeletedFilesHeal();
      const { registerFileNamesAndFolderLoopsHeal } = await import("./heal-file-names-and-folder-loops.js");
      registerFileNamesAndFolderLoopsHeal();
      // One-shot heal: server-written copies of a file fold into the file
      // they repeat (see heal-same-bytes.ts for the retirement condition).
      const { registerSameBytesHeal } = await import("./heal-same-bytes.js");
      registerSameBytesHeal();
      const { registerSignInTextHeal } = await import("./heal-sign-in-text.js");
      registerSignInTextHeal();
      // Recently deleted files are purged once their days run out.
      const { registerPurgeSweep, registerRestoreAction } = await import("./purge.js");
      registerPurgeSweep();
      registerRestoreAction();
    },
  },
});
