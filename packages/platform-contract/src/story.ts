// "What happened here, and why" (#10067): what a history line says about
// itself, and what a module tells the one reader that joins it all.

/** Why an automatic act happened, or why nothing did. */
export interface Because {
  /** The rule, in plain words. */
  rule: string;
  /** What was seen, as field or reading name to value. */
  saw?: { before?: Record<string, unknown>; after?: Record<string, unknown> };
  /** What it led to, each a plain sentence. */
  ledTo?: string[];
  /** Field keys of the record these words speak of. A reader who may not read
   *  one of them gets none of the words. */
  about?: string[];
  /** A decision to do nothing: kept on the record, quiet in the feed. */
  leftAlone?: boolean;
  /** What repeats of this line are collapsed by (a slot, a rule). */
  subject?: string;
  /** How often the same thing was decided, and when last. */
  times?: number;
  lastAt?: string;
  firstAt?: string;
  /** Latest twenty contributing starts, with the last occurrence in each. */
  chains?: Array<{ id: string; at: string }>;
  /** A gathered decision brings this earlier start into its one story chain. */
  fromChain?: string;
}

export interface ExplainedLine {
  chainId?: string | null;
  orgId: string;
  /** The record it happened to. */
  ref: { module: string | null; entityType: string; entityId: string };
  /** The sentence: what happened. */
  said: string;
  because: Because;
  /** Who did it; null (the default) is Cobblr itself. */
  userId?: string | null;
}

/** One thing that happened, as a module knows it from its own tables. */
export interface StoryItem {
  times?: number;
  at: string;
  said: string;
  why?: string | null;
  /** Who did it, when a person did. */
  userId?: string | null;
  chainId?: string | null;
}

export interface StoryQuery {
  orgId: string;
  ref: { module: string; entityType: string; entityId: string };
  from: Date;
  to: Date;
  limit: number;
  viewer: { userId: string; role: string };
}

export interface StorySource {
  id: string;
  /** The record kinds it knows about ("machines:machine"). */
  kinds: string[];
  read(q: StoryQuery): Promise<StoryItem[]>;
}
