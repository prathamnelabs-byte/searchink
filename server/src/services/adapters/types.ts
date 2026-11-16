/**
 * The connector adapter contract (task 0.11).
 *
 * Every source - filesystem now, Google Drive in Phase 4 - produces this shape.
 * The rest of the system never sees a source-specific object, which is what
 * lets Phase 4 add Drive without touching ingest or search.
 */

/** A document as the source describes it, before we normalise it. */
export interface SourceDocument {
  /** Stable identifier within the source. Becomes documents.external_id. */
  externalId: string;
  /** Changes when the content changes; used for skip-if-unchanged. */
  revision: string;
  title: string;
  mimeType: string;
  /** Human-readable location, e.g. "Operations/FY27/Q3_RFQ_Review.md". */
  path: string;
  /** Bytes. Phase 3 moves these to object storage; Phase 0 keeps them inline. */
  content: Buffer;
  sourceUpdatedAt: Date;
  /** The raw text, when the adapter can supply it without extraction. */
  text?: string;

  /**
   * Who may READ this document, as principal strings (task 2.2):
   * `user:<uuid>` | `group:<uuid>` | `tenant:<uuid>`.
   *
   * An EMPTY array means "the source could not express this document's
   * permissions" and the document is written as RESTRICTED - readable by
   * nobody except through an explicit grant. That is deliberate: the failure
   * mode of guessing is leaking a private file, and the failure mode of
   * restricting is an empty search result. They are not equally bad.
   */
  principals: string[];

  /**
   * Why principals is empty, when it is. Logged by ingest (task 2.2: "log what
   * you couldn't map") so an operator can fix the mapping instead of guessing
   * why a document is invisible.
   */
  unmappedReason?: string;
}

/** What changed since a cursor. `cursor` is opaque to the caller. */
export interface ChangeSet {
  added: SourceDocument[];
  updated: SourceDocument[];
  deletedExternalIds: string[];
  /** Store this and pass it to the next listChanges call. */
  cursor: string;
}

export interface ConnectorAdapter {
  /** The value written to documents.connector. */
  readonly name: string;

  /**
   * Everything that changed since `cursor` (or everything, when cursor is
   * null). Phase 0 reads the whole folder each time; Phase 4's Drive adapter
   * uses a real delta cursor.
   */
  listChanges(cursor: string | null): Promise<ChangeSet>;

  /** Fetch one document by its external id, or null when it no longer exists. */
  fetch(externalId: string): Promise<SourceDocument | null>;
}
