---
type: feature
scope: core-scan
date: 2026-12-30
docs_target: docs/user-guide/scan.md#Decode an identifier into fields
---

A scan fills more of a product's fields by itself: what the listing already says, then one web search for the rest, and each value found that way names the site it came from.

## docs

**Fields a scan fills by itself.** A scanned bottle of wine used to arrive with its region and its alcohol empty, though its own listing named the region and any shop's page gives the alcohol. Now the empty fields about the product fill from the listing first. What is still empty is looked up on the web once, a moment after the scan, so scanning is no slower. If you file the item before the answer is in, the record is filled instead. A value you typed is never changed.

A value from the web says so under the field: **From bevmo.com**, with a link to the page. When sites disagreed it adds what the others say, so you can check the label. Change the value and Cobblr forgets what the site said for that product.

Facts about your own item are never looked up: the vintage on the bottle, a rating, what you paid. When only the label can answer, as for a vintage, the card offers **Photograph the front label**.

No AI is needed for this. With one connected, it reads what the search found for the fields plain matching could not. Only the product's brand and name and the names of the empty fields are sent, and only when the name came from a catalog or a confident reading, never one you typed.
