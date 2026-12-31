---
type: feature
scope: sales
date: 2026-12-30
docs_target: docs/user-guide/sales.md#3.26 Sales (outbound orders)
---

An invoice now carries your customer's PO number, and issuing one asks first when fewer pieces came out good than it would bill.

## docs

**The customer's PO.** Fill in **Customer PO** on the order and every invoice issued from then on says "Your PO: HP-104" on the page, the PDF and the email. An issued invoice keeps the number it was issued with. Correct the order later and the page says the two differ. An invoice issued before this keeps its paper as it was.

**When fewer were made than ordered.** With Builds counting what came out good, **Issue invoice** stops and says so: "19 good of 20 ordered; this invoice bills 20." Choose **Bill 19** or **Bill 20**. No invoice number is used until you do. Billing 19 leaves 1 open on the order. What you chose is kept with the invoice and in the order's history. The assistant asks you the same question and never picks for you.
