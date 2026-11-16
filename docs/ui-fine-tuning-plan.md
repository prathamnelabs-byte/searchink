# UI fine-tuning: context window, conversations, documents

Status: **not implemented** — written at the end of a session with no context budget left.
Execute in a fresh session, in this order, verifying each with the API plus a headless probe.

## 1. Context window layout — files and conversations side by side

`web/index.html` → `P.loadContext` (renders into `#ctxOut`) currently stacks:
tiles → Summary → Documents → Messages → Conversations.

- Wrap Documents/Messages and Conversations in a two-column grid (`.ctx-split`
  `grid-template-columns: minmax(0,1.15fr) minmax(0,0.85fr)`, collapse to one column
  under 1100px). Files left, conversations right, summary spanning full width above.
- `/api/v1/context` already returns `documents`, `messages`, `conversations`, `counts`
  separately (done in this session) — the layout is the only remaining work.

## 2. Conversations management

- Messages must never appear under Documents: `services/contextWindow.ts` partitions on
  `doc_kind === 'message' || source in (whatsapp,gmail)` — keep that as the single rule.
- The Conversations section should list threads with: matched turn count, last activity,
  channel chip, and a working "Open conversation" that jumps to `#conversations` and calls
  `pseUi.openThread(threadId)`.
- Blocker to fix first: **search hits carry no `thread_id`**. Parse it from
  `documents.path` (`whatsapp://<threadId>/<msgId>`, `gmail://…`) inside `runSearch`,
  add it to `SearchHit`, then wire the button.

## 3. Documents and folders

- One unified Documents list, kind label derived from `doc_kind` + extension
  (folder / PDF / sheet / slides / note / image / report / code / document). Label logic
  lives inline in `P.loadContext.kindOf` — move it to a shared `P.fileKind(d)` and reuse
  in Results, Context and the document modal so all three agree.
- Folders need an explicit `doc_kind = 'folder'` at ingest if they are to appear; verify
  with `SELECT doc_kind, count(*) FROM documents GROUP BY 1`.

## 4. Permissions

- Data access already flows through `acl_entries` + `req.principals`. Any new endpoint must
  keep the `EXISTS (… acl_entries … principal = ANY($principals))` predicate — the vault
  code (`services/obsidianVault.ts`) is the reference implementation.
- Gmail/Drive tokens: `server/.env` `GOOGLE_SCOPES`; OAuth app still in Testing, so refresh
  tokens expire every 7 days — expected, not a bug.

## 5. Rename on download

- No rename endpoint exists. Add:
  - `GET /api/v1/documents/needs-rename` — predicate: empty title, phone/jid, hash-only,
    `untitled`, `image (n)`, or ≤2 chars
  - `PATCH /api/v1/documents/:id` `{ title }` — update `documents.title` **and** re-derive
    `doc_kind` from `mime_type`/extension on the same row, so the category follows the name
  - UI: inline rename field pre-filled with a suggested name, shown when opening or
    downloading a flagged document; a "Rename" chip on the row
- Backfill existing rows: one `UPDATE documents SET doc_kind = … FROM (mime map)`.

## Verification checklist

- Context: two columns render, Docs/Messages/Conversations counts match the API, no message
  row inside Documents.
- Conversations: open three different threads from search results with no console errors.
- Rename: rename one phone-number document, confirm the title changes, the kind chip
  updates, and it appears under the new category in Results.
- Permissions: a viewer-role account sees no document it lacks an ACL entry for.
