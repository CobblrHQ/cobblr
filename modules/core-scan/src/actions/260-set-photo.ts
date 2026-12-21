// core-scan:set-photo: one action, one file (#7382). module.ts finds every file in this
// directory, in name order, so adding an action touches no shared file.
import type { ModuleActionInput } from "@cobblr/platform-contract";

const action: ModuleActionInput = {
  group: "organise",
  // UI-REACH: the app sets a record's picture from its photo tiles, the photo search and a paste; this is the same change for a picture the person gave the assistant
  id: "core-scan:set-photo",
  changes: "records",
  runBy: "member",
  examples: ["use this photo as the picture for the BigBox", "make that upload the main photo of this record"],
  undoable: true,
  label: "Set a record's photo",
  description:
    "Makes a picture this record's main photo, the way the star on a photo tile does: pass file_id from upload-photo, or an https image_url to fetch. The photo it had stays in the record's photos. A member who may not edit the record cannot change its photo. Undo puts the old photo back while this one is still main.",
  // DELIBERATELY universal: any record whose kind keeps a picture can be given one.
  appliesTo: { any: true },
  invokeHandler: "core-scan.set-photo",
  userInvokable: false,
  argsSchema: {
    file_id: { label: "A picture already in Files (from upload-photo)", type: "text", oneOf: "which-picture" },
    image_url: { label: "An https address of a picture to fetch", type: "text", oneOf: "which-picture" },
  },
};

export default action;
