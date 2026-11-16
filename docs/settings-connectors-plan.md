# Settings — connector management (requirements §9)

**Status:** not started. Everything else in §7/§8 is implemented and verified (see the
session record below).

## What the requirement says

- Settings must show **all** configured connectors and integrations.
- Must include: **Google Drive**, **external storage devices** (pen drives / removable
  volumes), **local servers**, and other supported sources.
- Each connector shows **connection status** and **configuration options**.
- Users can **manage, reconnect, configure** connectors from Settings.
- Connected sources are **synchronized and scoped to the caller's permissions**.

## What already exists (reuse, don't rebuild)

| Piece | Route / file | Note |
|---|---|---|
| Local folders | `GET /api/v1/sources` (`routes/sources.ts`) | `local[]` + `totals`; per-source `interval_minutes`, `paused`, `last_scan_at`, `status` |
| Removable volumes | `routes/volumes.ts` | `GET /volumes`, `connect`, `rescan`, offline/online — serial-based, survives letter changes |
| Google Drive | `routes/sources.ts` + `driveSetup` | `connected`, `email`, `account`, `stub` flags, reconnect via OAuth |
| Gmail | same, `connector=gmail` | `scopes`, `connected`, reconnect (needs `gmail.send` for deliveries) |
| WhatsApp bridge | bridge `:8899` + `/api/v1/conversations/connectors` | reports `paired` / `reachable` — probe, not env-var inference |
| Refresh cadence | `GET/POST /api/v1/refresh/:sourceId` | already wired into Settings' refresh card |
| Settings view | `web/index.html` → `V.settings` | 6 cards today: account, indexing, refresh cadence, assistant, delivery, engine |

**So the gap is presentation + management actions, not plumbing.**

## To build

1. **`GET /api/v1/settings/connectors`** — one aggregated payload so the page makes a
   single call: local folders, removable volumes, Google Drive, Gmail, WhatsApp, plus any
   `local server` source (there are none today — the panel should say "no network server
   sources" rather than omit the group). Each entry: `{ id, kind, label, status,
   details[], interval?, paused?, last_sync?, actions[] }`.
   Status vocabulary: `connected` | `not connected` | `demo data` | `reachable but no
   phone linked` | `paused` | `offline`.
2. **Settings → Connectors card**: one row per source with icon, status badge, and
   actions — Reconnect, Pause/Resume, Rescan, Remove (with confirm), and a "Add source"
   that opens the existing picker.
   - Reuse the existing endpoints; do **not** invent parallel ones.
   - Every action must fail visibly (honest error text), never silently.
3. **Permissions**: every row only lists sources the caller's principals can read —
   reuse the same ACL predicate as search (`acl_entries`), so two users on one tenant do
   not see each other's private folder registrations.
4. **No technical language on screen** (standing rule): no route names, no `GET /…`,
   no ids, no "arms"/"score". Show human status.

## Verification (do all of these before claiming done)

- `GET /settings/connectors` returns 8 local folders + Drive + Gmail + WhatsApp +
  volumes, each with a non-empty status.
- Pause → status flips → a file written while paused is not indexed → Resume backfills.
- Remove a source → its documents leave search (existing disconnect behaviour) → Re-add
  restores.
- Drive shows `prathamnelabs@gmail.com` + `drive.readonly`, never a token or secret.
- A second user sees only sources they may read.
- Settings page: zero console errors, and no dev jargon anywhere in the card.

## Session record (what §7/§8 delivered — verified)

- **File preview**: `PATCH /api/v1/documents/:id` (rename + category re-derive),
  `POST /api/v1/open` resolves local / generated / signed-URL correctly.
- **Conversation access**: search hits carry `thread_id`; `Open conversation` opens the
  right thread (verified: 12 buttons, correct thread, 0 console errors).
- **AI accuracy — analysis**: subject extraction rewritten (`analysisTopic` + `cleanSubject`
  + term-OR matching) so "analyse the Odoo emails" analyses Odoo, "how many documents by
  source" counts the corpus, and content charts lead over census bars.
- **AI accuracy — retrieval**: `docsNamedIn()` guarantees a named document is fetched,
  and the coverage filter exempts it from being dropped.
- **Source references**: evidence + citation chips + `visual.documents` (deck now appears).
- Regression sweep: 9/9 (health, session, search 25 hits, sources, departments 7,
  analysis charts, named doc in evidence).

## Pitfall found (record for future sessions)

A Python patch heredoc turned `\b` (word boundary) into the literal **backspace byte
0x08**, producing `/x08[a-z]{9,}x08/g`. The regex compiled cleanly — `tsc` never saw it —
and `namedTerms()` silently returned `[]`, so the named-document feature appeared to work
in isolation and fail in the server. **Fix and check pattern: patch scripts must write
`bytes([8])` → `backslash + b` and assert `count(0x08) == 0` in both `src/` and `dist/`
before trusting any regex-adjacent patch.**
