---
type: feature
scope: sales
date: 2026-12-22
docs_target: docs/user-guide/sales.md#Weekly reports
docs_published: 2026-12-29
---

A customer now keeps their people, places, terms, credit limit and notes with follow-ups, and Sales has the five weekly reports a shop runs (open orders, late orders, what is owed, on-time delivery and margin per order), each with a CSV.

## docs

Open **Customers** in Sales and a customer: below the name card are their terms and credit limit, the people and places you deal with, and a notebook of what was said. A note can carry a follow-up day; it stays at the top of the customer until you press Done, and the shop is told once on that day. A customer past their credit limit is marked in red. Nothing is blocked: it tells you, you decide.

Press **Reports** in the Sales header for open orders, late orders, what is owed by age (invoiced and not yet paid; a quote and work not yet made are never counted, and work made and not yet invoiced is its own figure), on-time delivery by month or by week (shipped or collected) and sold for less parts, which is not the margin because labour is not counted. A row opens its order or customer. Each has **Download CSV**, and the assistant answers "what orders are late" from the same reports.

Confirming an order for a customer who is over their credit limit now says so, whichever way it is confirmed. Any report can also be sent to you on a schedule you pick: make a wire that runs "Send a weekly report" in Wires. Nothing is sent until you do.

Reports and credit standing retain older orders as the shop grows. Follow-up delivery retries survive a restart. Closed orders without a recorded handover date are counted as unknown in delivery reports.

Customer pages list jobs with an explicit customer reference.

Everything due on one morning is one message for each person. Delivery retries keep the same inbox entry and resume unfinished channels. Editing a closed order preserves its recorded handover day. Customer job links remain attached after a rename and follow the viewer's permissions. Reimporting a source order keeps the existing order; customers are matched by email within the Sales instance.
