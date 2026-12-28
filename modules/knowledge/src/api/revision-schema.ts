import { z } from "zod";
import { imagePathField } from "@cobblr/platform-contract/image-reference";
import { optionalText } from "@cobblr/platform-contract/optional-fields";

/** What a draft revision takes. Its state moves through the actions, never here. */
export const RevisionUpdate = z
  .object({
    rev: z.string().trim().min(1, "A revision needs a label.").max(20),
    title: z.string().trim().min(1).max(300),
    body: optionalText(200_000),
    image_path: imagePathField(1000).nullable().optional(),
    change_notes: optionalText(5_000),
    effective_date: optionalText(10),
    read_again: z.boolean(),
    metadata: z.record(z.unknown()),
  })
  .partial();
