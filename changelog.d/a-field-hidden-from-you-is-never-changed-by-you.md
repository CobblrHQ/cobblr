---
type: security
scope: fields
date: 2026-11-29
---
A field limited to people with a permission (a part's description kept to those who may see costs, a hidden custom field) can no longer be changed by someone who cannot see it. Through the API, an assistant connection or a record's custom-field route, a change to such a field is refused and nothing is saved; the refusal does not say which field it was. A form or an import that sends the whole record back, with that field as it was, still saves.
