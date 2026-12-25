/** The one question at sign-up: what is this for? Cobblr runs a home and runs a
 *  shop, both first-class; the api turns on what each needs
 *  (api/src/platform/first-start.ts holds the modules). */
export const FIRST_START_CHOICES = [
  { id: "home", label: "A home", line: "Things, lists and places in your house" },
  { id: "shop", label: "A shop", line: "Stock, sales and projects for a workshop or small business" },
] as const;

export type FirstStartId = (typeof FIRST_START_CHOICES)[number]["id"];
