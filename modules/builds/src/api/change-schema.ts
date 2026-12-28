import { z } from "zod";
import { webLink } from "@cobblr/platform-contract/web-link";
import { optionalText } from "@cobblr/platform-contract/optional-fields";

const metadata = z.record(z.unknown());

export const ChangeUpdate = z
  .object({
    title: z.string().trim().min(1).max(200),
    reason: optionalText(5_000),
    effective_date: optionalText(10),
    open_jobs: z.enum(["finish", "move"]),
    stock_note: optionalText(2_000),
    metadata,
  })
  .partial();

export const ItemRevisionUpdate = z
  .object({
    rev: z.string().trim().min(1, "A revision needs a label.").max(20),
    notes: optionalText(5_000),
    links: z.array(z.object({ label: z.string().trim().min(1).max(200), url: webLink(z.string().trim()).max(2_000) })).max(50),
    metadata,
  })
  .partial();
