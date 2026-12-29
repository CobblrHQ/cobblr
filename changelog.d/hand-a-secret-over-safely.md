---
type: feature
scope: secrets
date: 2026-12-23
docs_target: docs/user-guide/fields.md#4.5 Custom fields
docs_published: 2026-12-29
---

The workspace owner can hand a stored code or key to something outside Cobblr under Configuration, Secret hand-off: an assistant asks, you approve, and it leaves only encrypted to a key you added

## docs

Under Configuration, Secret hand-off, the workspace owner can hand a stored code or key to something outside Cobblr that needs it, such as a script on a home server.

1. Switch the hand-off on. It starts off.
2. Add a recipient: a name and the public key its helper printed.
3. When your assistant asks for a secret, you get a notice naming the secret, the machine or record and the recipient. Approve or Decline there, or on the same page.

Approving needs your password, or a sign-in within the last 10 minutes. The value is encrypted to the recipient's key and can be collected once, within 10 minutes. Your assistant never sees it. If the secret changes later, the recipient shows that it has an old copy. Switching the hand-off off forgets the recipients and requests.
