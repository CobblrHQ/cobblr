// An owner acted on another owner's sign-in or role: that owner hears of it,
// in the app and, where the server sends email, at their own address whatever
// their notification settings. One failing never stops the other.
import type { Request } from "express";

import { meta } from "../db/meta.js";
import { sendAuthEmail } from "./hosted-seams.js";
import { notifyAccount } from "./notifications.js";
import { productName } from "./product-name.js";
import { isUndeliverableAddress } from "./usernames.js";

const NOTICE_WAITS_MS = 10_000;

/** A bell, a push or a mail server that does not answer holds up nobody's
 *  request: the change is made, and the notice finishes or fails on its own. */
export async function tellTheOtherOwner(req: Request, userId: string, what: string): Promise<void> {
  const message = `${req.session!.display_name || req.session!.email} ${what} in ${req.tenant!.org.name}. If you did not expect this, ask them.`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      console.error("[owner-notice] still sending after the limit; not waited for");
      resolve();
    }, NOTICE_WAITS_MS);
  });
  await Promise.race([send(userId, req.tenant!.org.id, message), limit]);
  clearTimeout(timer);
}

async function send(userId: string, orgId: string, message: string): Promise<void> {
  const failed = (by: string) => (err: unknown) => console.error(`[owner-notice] ${by} failed:`, err);
  await (async () => {
    await notifyAccount({ userId, representativeOrgId: orgId, notificationType: "platform.account.set_by_another_owner", message, priority: "high" });
  })().catch(failed("notice"));
  await (async () => {
    const them = await meta.selectFrom("users").select("email").where("id", "=", userId).executeTakeFirst();
    if (them && !isUndeliverableAddress(them.email)) await sendAuthEmail({ to: them.email, subject: `Another owner acted on your ${productName()} sign-in`, text: message, kind: "notification" });
  })().catch(failed("email"));
}
