// The serial number is an identity field (a part is found by its serial number): a page keeps it
// read-only until a person unlocks it and confirms the change, and an API or
// assistant update says it was one other things find the record by
// (@cobblr/platform-contract/identity-fields, docs/design-decisions/identity-fields.md).
import { registerIdentityFields } from "@cobblr/platform-contract/identity-fields";

export const PART_IDENTITY_KIND = "inventory:part";

export function registerPartIdentityFields(): void {
  registerIdentityFields({ id: "inventory:serial", kind: PART_IDENTITY_KIND, fields: ["serial_number"], nouns: { serial_number: "serial" } });
}
