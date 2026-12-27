import { z } from "zod";
import { instantFromInput } from "@cobblr/platform-contract/day";

export const CounterReading = z.number().finite().nonnegative().nullable().optional();

export const CompletionBody = z.object({
  counter_reading: CounterReading,
  performed_at: z.string().refine(value => {
    const at = instantFromInput(value);
    return at !== null && at.getTime() <= Date.now() + 24 * 60 * 60_000;
  }, { message: "Give a day (YYYY-MM-DD) or a date and time for when the service was done, not in the future." }).optional(),
});
