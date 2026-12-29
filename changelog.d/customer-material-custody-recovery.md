---
type: security
scope: customer-material
date: 2026-12-25
docs_published: 2026-12-25
docs_target: none (documented directly in docs/modules/customer-material.md)
---

Customer stock is reserved and consumed only for its confirmed customer, and permitted consumption updates its custody receipt in the stock transaction. Corrected imports keep later stock movements and resume once after a restart. Receipt cleanup retains its stock IDs until complete. Existing workspaces recover unprocessed shipment counts from their packing lists, and purchase evidence preserves customer stock's custody facts.
Hidden custody fields are omitted from reads and action answers; other work remains available. Writes naming hidden fields are refused.
