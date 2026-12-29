// Per-record access and sensitivity labels, as a module sees them.
//
// A module does not enforce either one: the workspace's database withholds a
// restricted record from whoever may not open it, so a module's own queries
// already answer for the person asking. What a module needs to ask is in here:
// which labels a record carries (to print them), and whether it may go
// somewhere the database cannot see.

export interface RecordLabel {
  id: string;
  name: string;
  /** The words every screen and page of paper about the record carries. */
  banner: string;
  handling: string | null;
  color: string;
}

export interface RecordRef {
  kind: string;
  id: string;
}

/** Someone a record can be kept to, as rules store it: `r:<role>`,
 *  `c:<custom role id>` or `u:<user id>`. */
export interface AudienceChoice {
  principal: string;
  label: string;
  group: "role" | "custom_role" | "person";
}

export type PdfStamper = (pdf: Uint8Array, labels: readonly RecordLabel[]) => Promise<Uint8Array>;

export interface PlatformRecordAccess {
  /** Before a workspace's first rule or label: from then on its database
   *  withholds what they say. Safe to call every time. */
  turnOn(orgId: string, options?: { lists?: boolean }): Promise<void>;
  /** Invalidate request readers and notify open apps after changing a rule. */
  changed(orgId: string): Promise<void>;
  /** A visible list as a restriction subject, resolved in its workspace. */
  listSubject(orgId: string, id: string): Promise<{ id: string; title: string; instance: string; tablePrefix: string } | null>;
  /** Everyone and every role a record can be kept to here. */
  audienceChoices(orgId: string): Promise<AudienceChoice[]>;
  /** Whether a person is among these principals (an owner always is). */
  isAmong(orgId: string, userId: string, audience: readonly string[]): Promise<boolean>;
  /** A PDF about these records on its way out: every page gets their labels'
   *  banner and the export is logged. The same bytes back when none has one. */
  pdfLeaves(orgId: string, refs: readonly RecordRef[], pdf: Uint8Array, what: { how: string; detail?: string }): Promise<Uint8Array>;
  /** Read enforcement data as the workspace, reusing and restoring the caller connection. */
  enforcingRead<T>(orgId: string | null, db: unknown, read: (db: unknown) => Promise<T>): Promise<T>;
  unreadableFields(orgId?: string): Promise<ReadonlySet<string>>;
  /** Check source data before drawing paper. Undefined requires every field to be readable. */
  assertPaperReadable(data: unknown, orgId?: string): Promise<void>;
  /** core-record-access brings the PDF code. */
  registerPdfStamper(stamp: PdfStamper): void;
  /** The labels on each of these records, by record id. Records with none are absent. */
  labelsOf(orgId: string, ids: readonly string[]): Promise<Map<string, RecordLabel[]>>;
  /** Which of these ids this person may not open. */
  hiddenFrom(orgId: string, userId: string, ids: readonly string[]): Promise<Set<string>>;
  /** Which of these ids may not leave the workspace: to a public page, another
   *  workspace, or a channel outside it. */
  heldInside(orgId: string, ids: readonly string[]): Promise<Set<string>>;
  /** Write down that labelled records left on paper or in a file. Records with
   *  no label are not logged. */
  logExport(orgId: string, refs: readonly RecordRef[], what: { how: string; detail?: string }): Promise<void>;
}
