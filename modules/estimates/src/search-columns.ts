// What `q` reads on each kind: one list, read by Search and by the module's own pages.
export const WORK_CENTRE_SEARCH = { text: ["name", "description", "notes"], json: ["metadata"] } as const;
export const ESTIMATE_SEARCH = { text: ["number", "customer_name", "part_name", "part_number", "customer_po", "notes"], json: ["metadata"] } as const;
export const JOB_SEARCH = { text: ["number", "customer_name", "part_name", "part_number", "customer_po", "notes"], json: ["metadata"] } as const;
