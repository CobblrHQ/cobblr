// What `q` reads on each kind: one list, read by Search's resolver and by the
// module's own lists, so a question asked in either finds the same records.
export const PLAN_SEARCH = { text: ["name", "description", "subject_title", "step"], json: ["metadata"] } as const;
export const INSPECTION_SEARCH = { text: ["plan_name", "subject_title", "step", "lot", "notes"], json: ["metadata"] } as const;
export const HOLD_SEARCH = { text: ["subject_title", "lot", "reason"], json: ["metadata"] } as const;
export const CERTIFICATE_SEARCH = { text: ["order_title", "customer", "po_number", "shipment", "spec"], json: ["metadata"] } as const;
export const TEMPLATE_SEARCH = { text: ["name", "title", "customer", "spec"], json: ["metadata"] } as const;
export const NCR_SEARCH = { text: ["title", "description", "subject_title", "lot", "cause", "corrective_action"], json: ["metadata"] } as const;
