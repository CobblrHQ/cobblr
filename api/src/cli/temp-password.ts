// A temporary password for one account, from the server itself: for a
// self-hosted server with no email, where nobody can send a reset link.
//
//   node dist/cli/temp-password.js <email or username>
//
// Runs inside the api container, so being on the box is the authority; there is
// no route for it. The account's other sign-ins end, the password must be
// changed at the next sign-in, and the run is written to the operator log.

import { writeSync } from "node:fs";
import { randomInt } from "node:crypto";

import { meta } from "../db/meta.js";
import { hashPassword } from "../auth/password.js";
import { findSignInAccount, clearLoginAttempts } from "../auth/password-login.js";
import { endSignIns } from "../platform/sign-ins-ended.js";
import { recordOperatorAction } from "../platform/operator-log-retention.js";
import { env } from "../env.js";

const out = (text: string): void => void writeSync(1, text);

async function main(): Promise<void> {
  const who = process.argv[2];
  if (!who) throw new Error("say whose: node dist/cli/temp-password.js <email or username>");
  const { user, bucket } = await findSignInAccount(who);
  if (!user) throw new Error(`no account is "${who}" on this server`);
  if (!user.active) throw new Error(`the account "${who}" is turned off`);
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const password = [0, 1, 2, 3].map(() => Array.from({ length: 4 }, () => alphabet[randomInt(alphabet.length)]).join("")).join("-");
  await endSignIns(meta, user.id, new Date(), { password_hash: await hashPassword(password), must_reset_password: true });
  await clearLoginAttempts(bucket);
  // Nobody is signed in on the box: the row is the first platform admin's, or
  // the account's own where the server names none.
  const admin = (env.SUPERADMIN_EMAILS ?? "").split(",")[0]?.trim().toLowerCase();
  const operator = admin ? await meta.selectFrom("users").select("id").where("email", "=", admin).executeTakeFirst() : undefined;
  await recordOperatorAction({ operatorUserId: operator?.id ?? user.id, action: "temporary_password", subjectKind: "user", subjectId: user.id });
  out(`Temporary password for ${user.email}:\n\n  ${password}\n\nIt is asked to be changed at the next sign-in.\n`);
}

main()
  .then(() => process.exit(0))
  .catch((err: Error) => {
    writeSync(2, `temp-password: ${err.message}\n`);
    process.exit(1);
  });
