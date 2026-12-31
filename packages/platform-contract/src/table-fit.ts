// What fits this table: the one rule the scan router and the no-AI move plan
// share.
//
// The scan matchmaker's deterministic floor (the keyword scorer under the
// model) is the workspace's only vocabulary of what belongs where: a table's
// noun, the words its bundle declares (a Spice Rack says "seasoning", "herb",
// "paprika"), its category axis and its choices. The no-AI move plan used to
// match a record to a destination by the literal word alone ("spices" in the
// name or category), so a Seasoning Blend sat in "say nothing about spices"
// while the scanner would have filed it under Spices (the owner, 2026-09-13,
// #2976). Both now read the same evidence from the same function; the module
// that owns scan routing re-exports these names, and core-ai imports them
// here, across the module boundary neither may cross directly.
//
// Moved verbatim from modules/core-scan/src/services/matchmaker.ts; the scan
// floor's verdicts (matchmaker-heuristic.test.ts, keyword-floor-says-why) are
// unchanged by construction. What is new sits AFTER the scorer: `nameHits`
// on the evidence, and `rankFits`, the ordering both callers use.
// Buildless subpath: no runtime import of a sibling.

/** What is being fitted: the scanner's perception, or a record's own words. */
export interface FitItem {
  name: string;
  manufacturer?: string | null;
  category?: string | null;
  description?: string | null;
  /** Provenance / reasoning notes; often product detail the name lacks. */
  notes?: string | null;
  /** A lookup's metadata blob (weights, pack sizes, colours) or a record's
   *  own field values: extraction fodder, weaker than the name. */
  metadata?: Record<string, unknown> | null;
}

/** One field of a table the scorer can read a value for. */
export interface FitField {
  name: string;
  label: string;
  choices?: string[];
}

/** A table as the fit rule sees it. The scan menu's entry EXTENDS this (it
 *  adds module, instance, kind and the routing flags), so the plan's
 *  assembled tables are checked against the same fields the scan floor reads. */
export interface FitTable {
  /** Human noun for one of them ("yarn", "spice", "part"). */
  noun: string;
  /** Display label ("Spices", "Groceries"). */
  label: string;
  fields: FitField[];
  /** Domain terms the bundle declares for this table. */
  scan_keywords?: string[];
  /** The grouping axis: the field declaring `field_role: "category"`, with
   *  the values it already holds. */
  /** The grouping axis, as the seam answers it (#3223). `name` is the
   *  custom-field key for a choice-backed axis and ABSENT for a kind whose
   *  module owns its own taxonomy — the scorer only needs `values`, and the
   *  one place that compares a field to the axis (line ~415) is asking
   *  "is this field the axis?", which a nameless axis answers no to. */
  category_field?: { name?: string; label: string; values: string[] };
  /** The module's designated catch-all: the least specific table there is. */
  is_fallback?: boolean;
}

/** What the lexical scorer concluded about one (item, table) pair. `plausible`
 *  is the ROUTING verdict: real table-evidence (noun / head-noun / ≥2 keywords),
 *  the bar both the heuristic and the post-AI corroboration gate use. */
export interface LexicalEvidence {
  score: number;
  plausible: boolean;
  keywordHits: number;
  /** Real "this item IS that thing" evidence: the table's noun matched the
   *  name, a keyword/choice hit the head noun, or a phrase keyword appeared in
   *  the name. Distinguishes a named route from one held up only by ≥2
   *  corroborating keyword grazes. */
  strong: boolean;
  /** The table's noun (not a generic one) appears somewhere in the item's
   *  text: the name, the category, the description or the catalog blob. Not
   *  a route on its own, but a textual tie a model's pick can rest on. */
  nounHit: boolean;
  /** The table's own words (its noun, its declared keywords) found at the
   *  HEAD of the item's name: the head noun, or the word right before it
   *  ("… Garlic Seasoning BLEND" is a seasoning; "Lemon Zinger herbal tea"
   *  is not a lemon). What the thing is CALLED naming the table is the
   *  evidence the no-AI plan needs; a word earlier in the name, or a graze
   *  in a catalog blob, is not. */
  nameHits: string[];
  /** The table's own word IS the item's head noun ("…Garlic Seasoning
   *  Blend" heads "seasoning", and the Spice Rack declares it), or a
   *  declared phrase is in the name: what the thing is CALLED. Ahead of a
   *  word beside the head ("garlic", a flavour) and of the category. */
  headNamed: boolean;
  /** The lookup's CATEGORY names this table: its head noun is the table's
   *  noun, its label, or one of its declared words ("Groceries" for the
   *  Groceries table, "Condiments" for a table that declares condiment).
   *  The strongest statement a catalog makes about what kind of thing this
   *  is, and the one a keyword on the name may not overrule. */
  categoryNames: boolean;
  fields: Record<string, string | number | boolean>;
}

/** The specific food and drink ROOTS of a food catalog's category tags, and
 *  the words a table that keeps that kind of thing declares. The catalog tags a
 *  product with its ancestors, general to specific; the leaf ("kombuchas",
 *  "jerkies") is a word nobody listed, but its root (beverages, meats) is a kind
 *  of thing a pantry table already speaks, so the root claims the table the way
 *  the category's head noun does (#4644). CURATED and specific on purpose: the
 *  broad "plant-based-foods-and-beverages" / "foods" tags sit on a tube of crisps
 *  and a bag of flour alike and say nothing, so they are not here. A table
 *  claims a root by declaring one of its words; no table is named. */
export const FOOD_ROOT_WORDS: Readonly<Record<string, readonly string[]>> = {
  beverages: ["beverages", "drinks", "soda"],
  snacks: ["snack", "chips", "crisps", "cookies"],
  "sweet-snacks": ["snack", "cookies", "candy"],
  "salty-snacks": ["snack", "chips", "crisps"],
  dairies: ["milk", "cheese", "yogurt", "butter"],
  meats: ["beef", "pork", "chicken", "sausage"],
  "meats-and-their-products": ["beef", "pork", "chicken", "sausage"],
  seafood: ["salmon", "tuna", "shrimp", "prawn"],
  "cereals-and-their-products": ["cereal", "rice", "pasta", "oats"],
  "cereals-and-potatoes": ["cereal", "rice", "pasta", "oats"],
  breads: ["bread"],
  sauces: ["sauce"],
  condiments: ["condiment"],
  "frozen-foods": ["frozen"],
  desserts: ["chocolate", "ice cream"],
};

/** The words of the specific food roots among a lookup's English category
 *  tags (`metadata.raw.categories_tags`, kept with the cached lookup). Empty
 *  when the lookup carried none or only broad ones. */
export function foodRootWordsOf(metadata: unknown): string[] {
  const m = (metadata ?? {}) as { raw?: { categories_tags?: unknown }; categories_tags?: unknown };
  const tags = m.raw?.categories_tags ?? m.categories_tags;
  if (!Array.isArray(tags)) return [];
  const words = new Set<string>();
  for (const t of tags) {
    if (typeof t !== "string" || !t.startsWith("en:")) continue;
    for (const w of FOOD_ROOT_WORDS[t.slice(3)] ?? []) words.add(w);
  }
  return [...words];
}

/** Build the per-item lexical scorer heuristicMatch routes with — exposed as a
 *  factory so runMatchmaker can CORROBORATE an AI pick against the same
 *  deterministic evidence (one bar, two callers). */
/** Nouns that describe a container or a count, not a kind of thing. A table
 *  whose item noun is one of these (Lego "set", a generic "item") must carry
 *  scan_keywords to be routable; the noun alone would claim every "sheet set"
 *  and every "3-piece". Stemmed, lowercase. */
/** Light stemming so plural/singular pairs match ("Netflix subscription" hits
 *  a "subscriptions" table; "screws" hits a "screw" choice): trailing
 *  -ies→y, -es, -s stripped (conservative; ≥4 chars so "gas"/"its" survive). */
const stem = (w: string): string => {
  if (w.length >= 5 && w.endsWith("ies")) return w.slice(0, -3) + "y";
  if (w.length >= 5 && w.endsWith("es")) return w.slice(0, -2);
  if (w.length >= 4 && w.endsWith("s")) return w.slice(0, -1);
  return w;
};

/** Who sells a thing and where, never what it is: a catalog's listings name
 *  their merchant, its domain and a tracking link. Read as evidence, an iPhone
 *  listed by Newegg matched Groceries' "egg" (new|egg) and, with the brand
 *  "Apple" leading its name, was a confident grocery (#3544). A listing's
 *  TITLE still counts; it describes the product. */
const SELLER_KEY = /^(merchant|merchants|seller|sellers|store|stores|shop|shops|retailer|retailers|vendor|domain|link|links|url|urls|href)$/i;
/** What a thing may contain or have touched, never what it is: a catalog's
 *  allergen and "may contain traces of" lists name other foods. A Stabilo
 *  fineliner whose record carried traces of celery, eggs and milk matched four
 *  Groceries words on them and was filed as food at 0.6 (#9458). */
const MAY_CONTAIN_KEY = /^(traces|allergens)(_tags|_hierarchy|_from_ingredients|_from_user|_lc)?$/i;
const LINK = /^(https?:\/\/|www\.)/i;
/** The metadata as the haystack reads it: the values a catalog states, never
 *  the names of its slots, with seller keys, may-contain lists and links out.
 *  Every Open Food Facts record carries "is_cheese", "is_water" and "sugars"
 *  as keys of its nutrition-score bookkeeping, so a can of WD-40 matched three
 *  Groceries words and filed as food (#7658). */
function aboutTheThing(v: unknown, depth = 0): string {
  if (depth > 6 || v == null) return "";
  if (typeof v === "string") return LINK.test(v) ? "" : v;
  if (typeof v === "number") return String(v);
  if (Array.isArray(v)) return v.map((x) => aboutTheThing(x, depth + 1)).filter(Boolean).join(" ");
  if (typeof v === "object")
    return Object.entries(v as Record<string, unknown>)
      .filter(([k]) => !SELLER_KEY.test(k) && !MAY_CONTAIN_KEY.test(k))
      .map(([, x]) => aboutTheThing(x, depth + 1))
      .filter(Boolean)
      .join(" ");
  return "";
}

/** A table whose noun says what its things ARE (spice, plant, tea, book),
 *  against an aisle whose noun says nothing (Groceries' "item", a catch-all's
 *  "part"). The category naming the first is a statement about the thing;
 *  naming the second is only where the source system shelved it. */
export function nounSaysWhatItIs(t: FitTable): boolean {
  return !!t.noun && !t.is_fallback && !GENERIC_NOUNS.has(stem(t.noun.toLowerCase()));
}

export const GENERIC_NOUNS = new Set([
  "set", "item", "thing", "unit", "piece", "pack", "record", "entry", "object", "product",
  // A word that says how something is put together, not what it is: a
  // seasoning blend, a coffee blend, a trail mix, a repair kit, a value
  // bundle. A yarn table's fibre choice "Blend" claimed two seasonings
  // because their names ended in it (#3003).
  "blend", "mix", "kit", "bundle", "combo", "assortment", "variety", "collection",
  // Part of a place's name, not a thing: "Stardew Valley" is a game, and a
  // wine table offers Napa Valley and Central Coast as regions.
  "valley", "coast",
]);

/** Words that name a property nearly every made thing has, so a table's
 *  keyword on one is never evidence the thing belongs there. Vehicles
 *  declared "make" and "model", and an iPhone box whose catalog name ends
 *  "DE Model iOS" and whose attributes say "processormodel" was offered
 *  Vehicles on them (#7658). A table still matches on its fields' labels. */
export const GENERIC_KEYWORDS = new Set([
  "model", "make", "brand", "maker", "type", "size", "color", "colour", "style", "series", "version", "edition", "number",
]);

export function makeLexicalScorer(item: FitItem): {
  hay: string;
  scoreEntry: (entry: FitTable) => LexicalEvidence;
} {
  const hay = `${item.name ?? ""} ${item.description ?? ""} ${item.category ?? ""} ${item.notes ?? ""} ${
    item.metadata ? aboutTheThing(item.metadata) : ""
  }`
    .toLowerCase()
    // "a BAG of screws" / "3 BOXES of nails": the container word describes the
    // packaging, not the item — drop it so it can't hit an unrelated table's
    // choice vocabulary ("bag" is a Wardrobe accessory choice; screws aren't).
    .replace(/\b(\d+\s*)?(skeins?|balls?|spools?|rolls?|packs?|boxe?s?|bottles?|cans?|bags?|tubes?|jars?|cases?)\s+of\s+/g, "");
  // Light stemming so plural/singular pairs match ("Netflix subscription" hits
  // a "subscriptions" table; "screws" hits a "screw" choice): compare tokens by
  // their stem — trailing -ies→y, -es, -s stripped (conservative; ≥4 chars so
  // "gas"/"its" survive).
  const tokens = new Set(hay.split(/[^a-z0-9]+/).filter((t) => t.length >= 3).map(stem));
  // The short VALUES in the metadata, keys left out: what a catalog states as
  // an attribute, not the name of the slot it states it in, and not a
  // paragraph of marketing or ingredients (anything past 48 characters).
  const attributeStems = new Set<string>();
  // A taxonomy list is not an attribute either: a food catalog tags every
  // product with dozens of ancestors ("en:plant-based-foods-and-beverages" on
  // a tube of crisps, "en:dairy" in a spread's ingredient tree), so tag,
  // hierarchy, and keyword lists and any list past eight entries stay out.
  const TAXONOMY_KEY = /(_tags|_hierarchy|_keywords|^_?keywords)$/;
  const walkValues = (v: unknown, depth: number): void => {
    if (depth > 4 || v == null) return;
    if (typeof v === "string") {
      if (LINK.test(v)) return;
      if (v.length <= 48) for (const t of v.toLowerCase().split(/[^a-z0-9]+/)) if (t.length >= 3) attributeStems.add(stem(t));
    } else if (Array.isArray(v)) {
      if (v.length <= 8) for (const x of v) walkValues(x, depth + 1);
    } else if (typeof v === "object") {
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) if (!TAXONOMY_KEY.test(k) && !SELLER_KEY.test(k)) walkValues(x, depth + 1);
    }
  };
  walkValues(item.metadata, 0);
  // Single words match TOKENS, never raw substrings: `hay.includes("car")` hit
  // "old CARds", "make" hit "MAKing it easy", "vin" hit "without haVINg" — and
  // two such grazes in one marketing description made a storage tote "plausible"
  // for a Vehicles table (keywords car/make/vin). Multi-word phrases keep the
  // verbatim substring match ("license plate" appearing as-is is real evidence).
  //
  // A compound token counts only when the keyword is its HEAD, the last
  // morpheme, with ≥3 characters before it: a minivan is a van, a horseradish
  // is a radish. The first morpheme only says what kind: a breadboard is a
  // board, a beanbag is a bag, a butterfly valve is a valve. Reading the first
  // morpheme too sent "Raspberry Pi 4 breadboard starter kit" and "Orange
  // beanbag chair cover" to Groceries, the brand and the "bread"/"bean" inside
  // the compound making the two corroborations the floor asks for; and the
  // same rule read "egg" in a seller's "newegg" (#3544). Measured against 368
  // product names from the repo's scan corpora, the head rule moved none.
  const tokenList = [...tokens];
  const headOf = (token: string, sw: string): boolean => token.endsWith(sw) && token.length - sw.length >= 3;
  const wordHit = (w: string): boolean => {
    const sw = stem(w);
    if (tokens.has(sw)) return true;
    return tokenList.some((t) => headOf(t, sw));
  };
  const hasWord = (phrase: string): boolean => {
    const p = phrase.toLowerCase();
    if (/\s/.test(p.trim())) return p.length >= 3 && hay.includes(p);
    return p.split(/[^a-z0-9]+/).some((w) => w.length >= 3 && wordHit(w));
  };
  /** WHICH tokens of the capture a keyword matched.
   *
   *  The plausibility floor is two corroborating keywords, so the question it
   *  needs answered is "is this the same EVIDENCE twice?", not "is this the
   *  same keyword twice". Groceries declares both `berry` and `raspberry`;
   *  "Raspberry Pi Compute Module 4 IO Board" has one word for them to match,
   *  and counting each keyword separately cleared the floor on its own and made
   *  a single-board computer a candidate for the pantry (#3411). A phrase is
   *  its own evidence, so it answers with itself. */
  const matchedTokens = (term: string): string[] => {
    const p = term.toLowerCase();
    if (/\s/.test(p.trim())) return p.length >= 3 && hay.includes(p) ? [p] : [];
    const out = new Set<string>();
    for (const w of p.split(/[^a-z0-9]+/)) {
      if (w.length < 3) continue;
      const sw = stem(w);
      if (tokens.has(sw)) out.add(sw);
      for (const t of tokenList) if (headOf(t, sw)) out.add(t);
    }
    return [...out];
  };
  // A table's NOUN says what the thing IS, so it rides no compound: "tea"
  // inside "teaspoon" is not a Tea table's noun, where "screw" inside
  // "screwdriver" may still corroborate a Tools table as a keyword. The
  // router routed a teaspoon to Tea on the compound (#3155); the retired
  // destination nudge had a test for exactly this and the router never did,
  // so the loser's specification is carried across here.
  const hasWholeWord = (phrase: string): boolean => {
    const p = phrase.toLowerCase();
    if (/\s/.test(p.trim())) return p.length >= 3 && hay.includes(p);
    return p.split(/[^a-z0-9]+/).some((w) => w.length >= 3 && tokens.has(stem(w)));
  };
  // The capture's HEAD NOUN — the last content token of the NAME after
  // stripping trailing size/pack tails ("Fieldcrest Bath Towels 4 Pack" →
  // "towel"). A keyword matching the head noun is what the item IS, not an
  // incidental word ("Lcd Ribbon Cable" heads "cable", so Yarn's "ribbon"
  // keyword stays weak — the original false-positive guard holds).
  //
  // A prepositional tail names the item's TARGET, not the item — "stainless
  // screws FOR THE FRAME" is screws, not a frame; "replacement belt FOR Dyson
  // V8" is a belt. Cut at the first for/with/fits so the head noun is the thing
  // itself; a name that IS a prepositional phrase falls back to the full name.
  const rawName = (item.name ?? "").toLowerCase();
  const nameCore = rawName.split(/\b(?:for|with|fits)\b/)[0]!.trim() || rawName;
  const TAIL = new Set(["pack", "packs", "count", "ct", "pcs", "pc", "set", "sets", "oz", "ml", "lb", "lbs", "kg", "inch", "in", "ft", "each",
    // The sizes a store prints after a food (#7518): "Whole Milk 1 Gal" heads "milk".
    "gal", "gals", "gallon", "gallons", "quart", "quarts", "pint", "pints", "liter", "liters", "litre", "litres", "ltr", "gram", "grams", "ounce", "ounces", "pound", "pounds", "dozen", "doz"]);
  // Retail names end with the COLOR ("…Rocker Switch White", "…Soft White") —
  // a color is a property, never what the item IS, and treating it as the head
  // noun let a filament table's color choice "White" claim a light switch.
  const COLOR_TAIL = new Set(["white", "black", "red", "blue", "green", "yellow", "gray", "grey", "silver", "gold", "brown", "beige", "ivory", "clear", "orange", "purple", "pink", "tan", "almond"]);
  const nameTokens = nameCore.split(/[^a-z0-9]+/).filter((t) => t.length >= 3 && !/^\d+$/.test(t));
  // Pop size/pack TAIL tokens, trailing colors, anything digit-bearing
  // ("20lb", "4pk"), and a GENERIC noun ("…Seasoning Blend", "…Trail Mix",
  // "…Repair Kit": the thing is the seasoning, the trail, the repair, not the
  // way it is packaged or put together) — the head noun is the thing itself,
  // never its packaging arithmetic, its finish, or its assembly.
  // A roll is packaging only when it is counted: "Paper Towels 6 Rolls", "Tape
  // 1 Roll". Uncounted it is the thing itself, and cinnamon rolls, dinner rolls
  // and spring rolls are rolls: read past it, "Cinnamon Rolls" headed
  // "cinnamon" and fitted the Spices table (#9380).
  const countedRoll = /\d\s*(?:[a-z]+\s+)?rolls?\b/.test(nameCore);
  while (
    nameTokens.length > 1 &&
    (TAIL.has(nameTokens[nameTokens.length - 1]!) ||
      (countedRoll && /^rolls?$/.test(nameTokens[nameTokens.length - 1]!)) ||
      COLOR_TAIL.has(nameTokens[nameTokens.length - 1]!) ||
      GENERIC_NOUNS.has(stem(nameTokens[nameTokens.length - 1]!)) ||
      /\d/.test(nameTokens[nameTokens.length - 1]!))
  ) nameTokens.pop();
  // A color can never BE the head noun (a name that is only color words has no
  // head): "what the item is" is never a color, so a color choice must not gain
  // routing strength even when it survives the pop above.
  const headCandidate = nameTokens.length ? nameTokens[nameTokens.length - 1]! : "";
  const headStem = headCandidate && !COLOR_TAIL.has(headCandidate) ? stem(headCandidate) : "";
  const hitsHead = (phrase: string): boolean =>
    !!headStem && phrase.toLowerCase().split(/[^a-z0-9]+/).some((w) => w.length >= 3 && stem(w) === headStem);
  // The head and its modifier: "seasoning blend", "sesame seasoning blend"
  // both say seasoning at the head. A phrase counts when it is in the name.
  const nearHeadStems = new Set(nameTokens.slice(-2).filter((t) => !COLOR_TAIL.has(t)).map(stem));
  const hitsNearHead = (phrase: string): boolean => {
    const p = phrase.toLowerCase();
    if (/\s/.test(p.trim())) return p.length >= 3 && nameCore.includes(p);
    return p.split(/[^a-z0-9]+/).some((w) => w.length >= 3 && nearHeadStems.has(stem(w)));
  };
  // ROUTING strength must come from the NAME — what the item is called — not
  // from a word buried in the metadata blob (raw catalog attributes, photo
  // observations, marketing text). A bundle whose noun is a generic word
  // ("set", "type") matched a light switch because "Type:" and "set" appear in
  // virtually every retail payload; hay-wide matches still SCORE (and count as
  // keyword corroboration), but only name evidence makes a table strong.
  const nameStems = new Set(nameCore.split(/[^a-z0-9]+/).filter((w) => w.length >= 3).map(stem));
  // The CATEGORY on its own. It is not part of the metadata blob and must not be
  // graded like it: the blob is marketing text and catalog attributes, while the
  // category is a structured statement of what KIND of thing this is, from the
  // lookup that identified it. A title is often silent about its kind — a book's
  // title is the one place the word "book" never appears — so a table whose noun
  // IS the category is the strongest signal there is for that item.
  // A category path's LAST step is its claim about the thing (the steps
  // before it are broader shelves), and each phrase of that step names a kind
  // by its last word: "Spices, Seasonings" names spices, while "... Kitchen
  // Tools & Utensils > Kitchen Organizers > Spice Organizers" names
  // organizers. A pasta UPCitemdb filed there was offered Spices on the
  // modifier, and Tooling on an ancestor (#7658).
  const catStems = new Set(
    ((item.category ?? "").split(">").pop() ?? "")
      .toLowerCase()
      .split(/[,&/;|]|\band\b/)
      .map((phrase) => phrase.split(/[^a-z0-9]+/).filter((w) => w.length >= 3).pop())
      .filter((w): w is string => !!w)
      .map(stem),
  );
  const categoryIs = (phrase: string): boolean => {
    const p = phrase.toLowerCase();
    if (/\s/.test(p.trim())) return (item.category ?? "").toLowerCase().includes(p);
    return p.split(/[^a-z0-9]+/).some((w) => w.length >= 3 && catStems.has(stem(w)));
  };
  // The category's HEAD noun is what kind of thing the lookup said this is:
  // "Sweetened beverages" is a beverage. A table whose keyword IS that noun
  // is claiming the kind, the same claim a keyword on the name's head noun
  // makes, so it counts as strong. A keyword grazing the category's modifier
  // ("sweetened") stays weak. The dashboard's sample cola carried exactly
  // this category and no other evidence, and filed into plain Inventory
  // while Groceries, which declared the word, sat empty (2026-09-12).
  const catTokens = (item.category ?? "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
  const catHeadStem = catTokens.length ? stem(catTokens[catTokens.length - 1]!) : "";
  // The catalog's food roots speak for the category too: a leaf nobody listed
  // still sits under a root a pantry table declares words for.
  const rootStems = new Set(foodRootWordsOf(item.metadata).flatMap((w) => w.split(/[^a-z0-9]+/).filter((x) => x.length >= 3).map(stem)));
  const hitsCategoryHead = (phrase: string): boolean => {
    const ws = phrase.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3).map(stem);
    return ws.some((w) => (!!catHeadStem && w === catHeadStem) || rootStems.has(w));
  };
  // The category's head noun IS a table's own name. "Groceries" from the food
  // catalog names the Groceries table whatever its item noun is (the generic
  // "item", which scores nothing on purpose), the way "Books" names a
  // Bookshelf. A generic word cannot name a table this way either.
  const categoryNamesLabel = (label: string): boolean =>
    !!catHeadStem && !GENERIC_NOUNS.has(catHeadStem) && hitsCategoryHead(label);
  // Two words joined before the head name what the thing is FOR, not what it
  // is: "Machine & Tool Lubricant" is a lubricant, and a WD-40 can titled so
  // was offered the Machines table on the word (#8925). The head itself and
  // a word after it ("Sewing Machine and Accessory Kit") still name it.
  const usesBeforeHead = headCandidate
    ? [...nameCore.matchAll(new RegExp(`\\b([a-z][a-z0-9-]*)\\s*(?:&|\\+|/|\\band\\b)\\s*([a-z][a-z0-9-]*)\\s+${headCandidate}\\b`, "g"))]
    : [];
  const namingCore = usesBeforeHead.reduce((s, m) => s.replace(m[0], headCandidate), nameCore);
  const namingStems = new Set(namingCore.split(/[^a-z0-9]+/).filter((w) => w.length >= 3).map(stem));
  const nameHas = (phrase: string): boolean => {
    const p = phrase.toLowerCase();
    if (/\s/.test(p.trim())) return namingCore.includes(p);
    return p.split(/[^a-z0-9]+/).some((w) => w.length >= 3 && namingStems.has(stem(w)));
  };

  const scoreEntry = (entry: FitTable): LexicalEvidence => {
    let score = 0;
    // `strong` = a real "this item IS that thing" signal: the table's NOUN
    // matched, a keyword or CHOICE matched the capture's HEAD NOUN. A match on
    // only a secondary scan_keyword is weak and incidental ("ribbon" in "Lcd
    // Ribbon Cable" hitting Yarn's ribbon-yarn keyword) — so it takes the noun,
    // a head-noun hit, OR ≥2 corroborating keywords to suggest a table.
    //
    // A field-CHOICE match is a FIELD-FILL signal, NOT table evidence, unless
    // the choice IS the head noun. This scorer routed a "Square D Circuit
    // Breaker" to a tooling table (its end_type choices list "Square") and a
    // "Smart Box" device box to a wardrobe ("Smart casual") — a brand or
    // marketing word grazing an unrelated table's choice vocabulary was treated
    // as proof the item belonged there, and the honest fallback+category could
    // never outscore it. ("…Nike Hoodie" hitting a garment_type choice "Hoodie"
    // stays strong: the choice names what the item IS.)
    let strong = false;
    let nounHit = false;
    let keywordHits = 0;
    let headNamed = false;
    let categoryNames = false;
    const nameHits: string[] = [];
    const fields: Record<string, string | number | boolean> = {};
    // The table's OWN noun/keywords route it (a "yarn" table for a "...yarn"),
    // but they must NOT leak into field-value extraction — otherwise a vendor
    // choice "Local yarn shop" gets picked just because the capture says "yarn".
    const nounWords = new Set(
      [entry.noun, ...(entry.scan_keywords ?? [])]
        .flatMap((s) => s.toLowerCase().split(/[^a-z0-9]+/))
        .filter((w) => w.length >= 3)
        .map(stem),
    );
    // A table's noun routes only when the noun says what the thing IS. "set",
    // "item", "piece", "unit" say nothing: a "3 Piece Twin Sheet Set" was
    // offered a home in the Lego Sets table because that table's noun is
    // "set" and the capture's head noun was "set" (2026-09-02). A generic noun
    // scores nothing and is never strong; such a table routes by its keywords.
    if (entry.noun && hasWholeWord(entry.noun) && !GENERIC_NOUNS.has(stem(entry.noun.toLowerCase()))) {
      score += 2;
      nounHit = true;
      // The NAME saying the noun is the classic signal. The CATEGORY saying it
      // is just as strong a statement and covers the case the name cannot: an
      // ISBN-identified textbook is categorised "Books" while its title is
      // about refrigeration, and it filed into the catch-all next to a
      // Bookshelf table sitting right there (reported 2026-09-02).
      //
      // Still gated by GENERIC_NOUNS above, so a category of "Items" cannot
      // route to a table whose noun is "item" — a generic noun says nothing
      // about what a thing IS, whichever field it matched.
      if (nameHas(entry.noun) || categoryIs(entry.noun)) strong = true;
      if (hitsHead(entry.noun)) headNamed = true;
      if (hitsCategoryHead(entry.noun)) categoryNames = true;
      if (hitsNearHead(entry.noun)) nameHits.push(entry.noun);
    }
    // The category naming the TABLE ITSELF, by its label: the catalog saying
    // which table this is. Real evidence (strong, so the table is plausible
    // on it alone) but no score: the ORDER (orderFits) is where it counts,
    // ahead of a keyword or a choice grazing the name and behind a table
    // the name calls by its word, so a table the name names (Plants for
    // "Basil seeds") is not outscored by the aisle it sits in.
    if (entry.label && categoryNamesLabel(entry.label)) {
      strong = true;
      categoryNames = true;
    }
    // Multi-word keywords match as FULL PHRASES only — "paper towel" must
    // not claim every "towel" via its words (bath towels are linens, not
    // supplies). Single words keep stemmed token matching.
    const kwHit = (term: string): boolean =>
      /\s/.test(term.trim()) ? hay.includes(term.toLowerCase()) : hasWord(term);
    // ONE WORD OF THE CAPTURE IS ONE CORROBORATION, however many keywords
    // match it. Dedupe by the tokens a keyword MATCHED, not by the keyword's
    // own stem: the stem test answered "is this the same keyword twice?" and
    // caught "tea"/"teas" (#3155), while "berry" and "raspberry" are two
    // different keywords matching the one word "Raspberry" and sailed through
    // it, clearing the two-keyword floor on a single-board computer (#3411).
    // This subsumes the stem test, since two spellings of one keyword match
    // the same tokens.
    const usedTokens = new Set<string>();
    for (const term of entry.scan_keywords ?? []) {
      if (term && GENERIC_KEYWORDS.has(term.trim().toLowerCase())) continue;
      if (term && kwHit(term)) {
        const matched = matchedTokens(term);
        // The dedupe suppresses the COUNT, never what the keyword IS. A Tea
        // table declaring "tea" and "teapot" meets "Ceramic teapot": "tea"
        // grazes the token first, and skipping "teapot" outright would lose
        // the head-noun hit that says the thing IS a teapot. So: one
        // corroboration, and every qualitative signal below still asked.
        const corroborates = !(matched.length > 0 && matched.every((t) => usedTokens.has(t)));
        for (const t of matched) usedTokens.add(t);
        if (corroborates) {
          score += 2;
          keywordHits += 1;
        }
        // A keyword that IS the capture's head noun ("…Bath Towels" → keyword
        // "towel") identifies the thing itself → strong on its own. So does a
        // MULTI-WORD keyword appearing verbatim IN THE NAME: "light bulb" there
        // is naming, not grazing ("…Soft White 4-pack" heads to the color, so
        // the head-noun test alone misses it). The same phrase found only in
        // the metadata blob stays a corroborating hit, not a route.
        // (A keyword that merely LEADS the name is not naming it: "Apple iPhone"
        // led with a grocery keyword and a Home app offered it the pantry, so a
        // table whose noun is generic routes on TWO corroborating keywords, the
        // way a real Lego capture carries "lego" + "building set" from its
        // catalog category.)
        if (hitsHead(term) || hitsCategoryHead(term) || (/\s/.test(term.trim()) && nameHas(term))) strong = true;
        if (hitsHead(term) || (/\s/.test(term.trim()) && nameHas(term))) headNamed = true;
        if (hitsCategoryHead(term)) categoryNames = true;
        if (hitsNearHead(term)) nameHits.push(term);
      }
    }
    // A choice matches only on a NON-noun capture token (whole-phrase hits the
    // noun-word guard too: every matched word must be a non-noun word).
    // The table's CATEGORY AXIS says what kind of thing this is, so it fills
    // only from the name and the catalog category, never from the metadata
    // blob: a jar of arrabbiata and a bag of tortilla chips were both filed
    // as "Meat" because that word sat somewhere in their marketing text, and a
    // wrong category dates the food wrong (2026-09-02). Other choice fields
    // (a fiber, a hook size) keep reading the blob, where the attributes live.
    const nameCatStems = new Set([
      ...nameStems,
      ...(item.category ?? "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3).map(stem),
    ]);
    const axisHit = (ch: string): boolean => {
      const words = ch.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3).map(stem);
      return words.some((w) => nameCatStems.has(w) && !nounWords.has(w));
    };
    // Every other choice field reads the item's ATTRIBUTES: the name, the
    // category, and the short values in the catalog metadata ("material":
    // "Acrylic", "weight": "Worsted"). Never a JSON key, and never a long
    // text. A tortilla chip and a jar of pasta sauce were both filed as "Meat"
    // because the catalog blob carries a flag named is_red_meat_product, and a
    // chocolate spread became "Dairy" off its ingredient list (2026-09-02).
    const attrTokens = new Set([...nameCatStems, ...attributeStems]);
    const choiceHitAttr = (ch: string): boolean => {
      const words = ch.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3).map(stem);
      return words.some((w) => attrTokens.has(w) && !nounWords.has(w));
    };
    const saidInFull = (ch: string): boolean =>
      ch
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((w) => w.length >= 3)
        .every((w) => attrTokens.has(stem(w)));
    for (const f of entry.fields) {
      if (hasWord(f.name) || hasWord(f.label)) score += 1;
      if (f.choices) {
        const isAxisField = entry.category_field?.name !== undefined && f.name === entry.category_field.name;
        const said = f.choices.filter((ch) => ch && (isAxisField ? axisHit(ch) : choiceHitAttr(ch)));
        // One word of the item can graze many choices ("Valley", "Pinot",
        // "Sauvignon"): then only a choice said in full is the item's, and
        // none said in full is no answer, never the first on the list.
        // The category axis keeps its looser reading: it says the aisle, and
        // "Frozen" is enough for that.
        const counted = new Set(said.length > 1 && !isAxisField ? said.filter(saidInFull) : said);
        for (const ch of f.choices) {
          // The choice names the thing itself ("…Nike Hoodie" and a
          // garment_type "Hoodie"). Not when the word is a generic one: a
          // fibre choice "Blend" at the head of "…Seasoning Blend" says how
          // the seasoning is made, not that it is a yarn (#3003).
          if (ch && hasWholeWord(ch) && hitsHead(ch) && !GENERIC_NOUNS.has(headStem)) {
            strong = true;
            headNamed = true;
            nameHits.push(ch);
          }
          if (counted.has(ch)) {
            score += 1; // a fill hint, no longer a 3-point routing vote
            if (hitsHead(ch) && !GENERIC_NOUNS.has(headStem)) {
              strong = true;
              headNamed = true;
            }
            if (!(f.name in fields)) fields[f.name] = ch; // extract the matched choice
          }
        }
      }
    }
    return { score, keywordHits, fields, strong, nounHit, nameHits, headNamed, categoryNames, plausible: strong || keywordHits >= 2 };
  };
  return { hay, scoreEntry };
}


/** One table's fit for one item, ranked. */
export interface RankedFit<T extends FitTable = FitTable> {
  table: T;
  evidence: LexicalEvidence;
}

/** Which tables an item fits, best first: the ordering both the scan floor
 *  and the no-AI plan use, so "specific beats generic" is one rule.
 *
 *  `gate` is what counts as a fit at all:
 *  - "plausible": the scan floor's bar (the noun, a head-noun hit, or two
 *    corroborating keywords), which keeps a lone word in a catalog blob from
 *    force-fitting a capture into the wrong bundle.
 *  - "named": what the plan asks of a record the PERSON has already put in
 *    front of the named destinations: the table's own vocabulary in the
 *    record's NAME is enough ("… Garlic Seasoning Blend" says seasoning, and
 *    the Spice Rack says seasoning), and anything plausible counts too.
 *
 *  Order: orderFits. The floor is fitsTheFloor: plausible, or the narrower
 *  shelf inside a table that is (the funnel, #3492). */
export function rankFits<T extends FitTable>(item: FitItem, tables: T[], gate: "plausible" | "named" = "plausible"): RankedFit<T>[] {
  const { scoreEntry } = makeLexicalScorer(item);
  const scored = tables.map((table) => ({ table, evidence: scoreEntry(table) }));
  const fits = scored.filter((f) => fitsTheFloor(f, scored) || (gate === "named" && f.evidence.nameHits.length > 0));
  return fits.filter((f) => !contradictedByCategory(f, fits)).sort(orderFits);
}

/** Whether a table clears the scan floor: plausible on its own evidence, or
 *  the narrower shelf inside a table that is (the funnel, #3492). When the
 *  wider table fits the thing and the narrower one calls it by the same word,
 *  the narrower one fits it too: "21 Seasoning Salute" says "seasoning" only
 *  beside its head, which alone is one keyword, and the Groceries its catalog
 *  names vouches for the word. Every floor reads this, so the chip and the
 *  move plan cannot disagree about which tables are in the running. */
export function fitsTheFloor<T extends FitTable>(fit: RankedFit<T>, all: readonly RankedFit<T>[]): boolean {
  if (fit.evidence.plausible) return true;
  if (!fit.evidence.nameHits.length) return false;
  return all.some((o) => o !== fit && o.evidence.plausible && sharesNameWord(o.evidence, fit.evidence) && tableBreadth(fit.table) < tableBreadth(o.table));
}

function sharesNameWord(a: LexicalEvidence, b: LexicalEvidence): boolean {
  const words = (e: LexicalEvidence) => new Set(e.nameHits.flatMap((h) => h.toLowerCase().split(/\s+/)).map(stem));
  const aw = words(a);
  return [...words(b)].some((w) => aw.has(w));
}

/** How many words a table declares: a specific table says less and means more. */
export function tableBreadth(t: FitTable): number {
  return (t.scan_keywords?.length ?? 0) + t.fields.reduce((n, f) => n + (f.choices?.length ?? 0), 0);
}

/** The table's own word is what the item is CALLED: its noun, or a declared
 *  word at the head of the name. The first thing the order reads. */
export function nameNames(e: LexicalEvidence): boolean {
  return e.nameHits.length > 0;
}

/** The one ORDER both the scan floor and the no-AI move plan rank by, so
 *  "what outranks what" cannot drift between them (#3003):
 *
 *  0. a module's catch-all yields to a table the catalog's category names
 *     (a book whose head noun is "parts" goes to Bookshelf, not the parts
 *     catch-all, #3155);
 *  1. a table whose word IS the item's head noun ("…Garlic Seasoning Blend"
 *     heads "seasoning") before one whose word sits beside it ("garlic");
 *  2. then a table the NAME calls by a word at or beside its head before
 *     one it does not;
 *  3. then a table the lookup's CATEGORY names ("Groceries" from the food
 *     catalog names the Groceries table) before one it does not, so what the
 *     catalog said the thing is outranks what its name merely grazed (a
 *     fibre choice, a pair of incidental keywords);
 *  2b. then THE FUNNEL: of two tables the name calls by the same word, the
 *     one declaring the longer phrase, then the NARROWER one, ahead of the
 *     category and the score, so a seasoning is a Spice when the Spice Rack
 *     is installed however many grocery words its name carries (#3492);
 *  4. then the score, then real evidence before corroboration, a module's
 *     catch-all last, and breadth for a true tie. */
export function orderFits<T extends FitTable>(a: RankedFit<T>, b: RankedFit<T>): number {
  return (
    // 0. A module's catch-all yields to a table the CATEGORY names, whatever
    //    its head noun says: "JavaScript: The Good Parts" (category "Books")
    //    routed to Inventory because the parts table's noun is the name's
    //    head, while Bookshelf, which the category names, sat second (#3155,
    //    #3162). The catch-all is the least specific table there is; a
    //    category naming a specific table is asserted evidence about the
    //    thing, and the least specific table never outranks it. Between two
    //    named tables the order below stands (Plants at the head of "Basil
    //    seeds" over the Groceries aisle the catalog names).
    Number(!!a.table.is_fallback && b.evidence.categoryNames) - Number(!!b.table.is_fallback && a.evidence.categoryNames) ||
    // 1. A SPECIFIC table the category names outranks a table named only by
    //    a keyword at the head of the name. "Cumin seeds 100g" with the
    //    catalog category Spices routed to Plants because "seeds" is a Plants
    //    keyword at the head, while Spices, which the category names and
    //    whose keyword "cumin" is in the name, sat second (#3155, the wide
    //    form; coriander, mustard and fennel seeds the same). The category
    //    is asserted evidence about the thing; a keyword at the head is a
    //    guess about the words. Two exceptions, both about what the thing
    //    IS: a table whose own NOUN is in the name keeps it ("spice blend"
    //    is called a spice), and a category that names only an AISLE, a
    //    table whose noun says nothing (Groceries' "item"), yields to the
    //    head as it always did: "Basil seeds" the catalog shelves under
    //    Groceries is a Plants thing, since Plants names the head and
    //    Groceries names nothing in it. (This cited the 21 Seasoning Salute,
    //    which goes to Groceries at the installed vocabulary: its head is
    //    "Salute", which neither table names, so its catalog decides.)
    Number(b.evidence.categoryNames && nounSaysWhatItIs(b.table) && !a.evidence.nounHit) -
      Number(a.evidence.categoryNames && nounSaysWhatItIs(a.table) && !b.evidence.nounHit) ||
    Number(b.evidence.headNamed) - Number(a.evidence.headNamed) ||
    Number(nameNames(b.evidence)) - Number(nameNames(a.evidence)) ||
    // 2b. THE FUNNEL. Two tables that call the thing by the SAME word are one
    //    kind of thing seen at two widths: a seasoning is a grocery, and the
    //    Spice Rack is the narrower shelf inside the pantry. The narrower
    //    table wins, ahead of the aisle's category and of the score, so a
    //    second broad-only word ("garlic" in "Garlic Seasoning Blend") cannot
    //    pull the thing back out to the wide table (the owner's call, #3492:
    //    "Spice is more specific than Grocery"). Derived, not declared: the
    //    widths are the tables' own vocabularies, so any pair of installed
    //    tables gets the same rule. One exception first, the longer phrase:
    //    a table that declares the whole phrase ("sunflower seeds") names the
    //    thing better than one that only shares its last word ("seeds"),
    //    whichever is narrower (#3219).
    funnel(a, b) ||
    Number(b.evidence.categoryNames) - Number(a.evidence.categoryNames) ||
    b.evidence.score - a.evidence.score ||
    Number(b.evidence.strong) - Number(a.evidence.strong) ||
    // The more of the name a table's word covers, the better it names it:
    // "paper towels" verbatim beats "towel" alone for a roll of paper towels.
    longestNameHit(b.evidence) - longestNameHit(a.evidence) ||
    Number(!!a.table.is_fallback) - Number(!!b.table.is_fallback) ||
    tableBreadth(a.table) - tableBreadth(b.table)
  );
}

/** The funnel order between two tables the name calls by the same word:
 *  the longer phrase first, then the narrower table. Zero when they share no
 *  word, so an unrelated pair falls through to the category and the score. */
function funnel<T extends FitTable>(a: RankedFit<T>, b: RankedFit<T>): number {
  if (!sharesNameWord(a.evidence, b.evidence)) return 0;
  return longestNameHit(b.evidence) - longestNameHit(a.evidence) || tableBreadth(a.table) - tableBreadth(b.table);
}

/** Words in the longest table word found at the head of the name. */
function longestNameHit(e: LexicalEvidence): number {
  return e.nameHits.reduce((n, h) => Math.max(n, h.trim().split(/\s+/).length), 0);
}

/** A route the category contradicts: some table is named by the category,
 *  and this one is neither that table nor one the name calls by its word
 *  (only a keyword pair or a field choice grazed it). Food is not fibre: two
 *  seasonings were offered Yarn on the fibre choice "Blend" while their
 *  catalog said food (#3003). Such a fit is not a second opinion, it is a
 *  wrong one, and the caller drops it. */
export function contradictedByCategory<T extends FitTable>(fit: RankedFit<T>, all: readonly RankedFit<T>[]): boolean {
  if (fit.evidence.categoryNames || nameNames(fit.evidence) || fit.evidence.nounHit) return false;
  return all.some((o) => o !== fit && o.evidence.categoryNames);
}

/** The table an item fits best, or null when it fits none. */
export function bestFit<T extends FitTable>(item: FitItem, tables: T[], gate: "plausible" | "named" = "plausible"): RankedFit<T> | null {
  return rankFits(item, tables, gate)[0] ?? null;
}
