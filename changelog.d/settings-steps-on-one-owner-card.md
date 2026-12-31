---
type: feature
scope: platform
date: 2026-12-28
docs_target: docs/architecture/ui-reach.md#Registered setting proposals
docs_published: 2026-12-31
---
Assistants can ask for API tokens, backups and AI keys, with related steps on one approval card.

## docs

Open **Approvals** to review the exact values for each step. Type any key or
password yourself in the card, and choose the matching backup file for a
restore. Your assistant never receives your private input or a token you
make. A new token is shown once to you and reaches only the workspace shown.
A restore always creates a new workspace. A token may instead go encrypted
to a machine already registered for Secret hand-off. Review the recipient,
exact scopes and reason on the card. Neither the assistant nor a notification
sees the value. It can be collected once within ten minutes; an uncollected
token is revoked. API tokens shows who asked, who approved and when, with its
usual Revoke button.

One approval runs the steps in order, stops at a failed step and tells you
which ran. Changed values need a new request; pressing yes twice runs once.
Approve with a recent sign-in or your current password. Inviting someone
remains your own step in Configuration, People.
