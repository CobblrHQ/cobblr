---
type: feature
scope: purchases
date: 2026-12-18
docs_target: docs/user-guide/purchases.md#3.25b Stock that reorders itself (purchases:draft-po)
docs_published: 2026-12-21
---

Past orders can be imported from a JSON or CSV file as one batch: already-kept orders are skipped, old ones add no stock, and a linked line names and prices the item it bought.

## docs

**Import your past orders in one go.** On Purchases, **Import** takes a JSON or CSV file of old invoices, shows what it would file, and files them as one batch. An order you already have (same vendor and number) is skipped, so importing a file twice does nothing new. An order that arrived more than 90 days ago is filed as a record only and adds nothing to your stock. A vendor named on an order is linked to the vendor you already keep under that name. Linking an order line to an item now names the line for the item and fills the item's Acquired from, Acquired on and Paid, and spools of one brand's line, whatever their colour, go under that line's one filament type.
