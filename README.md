# SearchInk


<p>
  <a href="https://github.com/prathamnelabs-byte/searchink/actions/workflows/ci.yml"><img src="https://github.com/prathamnelabs-byte/searchink/actions/workflows/ci.yml/badge.svg" alt="ci"></a>
  <img src="https://img.shields.io/badge/tests-56%20passing-3fb950" alt="tests">
  <img src="https://img.shields.io/badge/security%20audit-11%2F12%20%C2%B7%200%20critical-0969da" alt="audit">
  <img src="https://img.shields.io/badge/license-source--available-6e7781" alt="license">
</p>

**A permission-aware AI search engine for a company's own files, mail, Drive, WhatsApp and knowledge base — it answers with citations, and it never returns a document the caller is not allowed to read.**

SearchInk index hundreds of gigabytes of real work (documents, spreadsheets, PDFs, images, email threads, chat exports, meeting notes) and answers questions in plain language. Every answer is assembled from sentences copied out of real documents with a citation to each one, and every retrieval query carries the caller's permission predicate *inside* the SQL — a document you cannot read never leaves Postgres.

<p align="center">
  <img src="screenshots/01-home.png" alt="SearchInk home" width="900">
</p>

---

## Why it is not another "chat with your docs"

| Problem in RAG products | How SearchInk handles it |
|---|---|
| Answers are generated text, so they can invent facts | The answer is **extractive**: sentences are pulled from real documents and returned with citations. Nothing is paraphrased into existence. |
| Access control is applied to the result list, after retrieval | The ACL predicate is **inlined in both retrieval arms** (lexical + vector). Anything that returns rows first and filters second can be logged, cached or streamed by a layer that forgot to filter. |
| Unclassified data defaults to public | **Fails closed**: a document with no matching ACL entry is simply absent. |
| Hybrid search is bolted on | Lexical + vector arms → **reciprocal rank fusion** → a ported reranker → a density floor that returns *no match* instead of a bad match. |
| Every query ships your data to a vendor | Embeddings run **in-process** (ONNX via `@huggingface/transformers`, 768-dim `bge-base-en-v1.5`); the LLM layer supports Ollama locally as a first-class provider. |

## What it does

**Search** — hybrid retrieval across every connected source, intent classification (person / document / query), disambiguation of near-identical names, grouped results, in-document hit highlighting, file detail with a "glance" summary, related-document graph, signed content URLs for previews.

**Ask (assistant)** — streamed answers over SSE, grounded in retrieved evidence, with a conversation kept as a first-class object: rename, pin, share (144-bit share tokens), export. Follow-ups keep context through an explicit context window you can inspect and adjust.

**Sources** — local folders (watched live, plus a periodic re-scan), Google Drive (OAuth 2.0, per-file ACL imported from Drive permissions), Gmail, WhatsApp (via the Baileys bridge), Obsidian vaults, media, and message/volume indexing.

**Workspace** — multi-tenant, departments with their own document scopes, roles and principals (`viewer` / `editor` / `admin`), change detection with acknowledgment, generations, pins, recent searches, analytics, and an admin dashboard.

**Public API** — API keys with per-key scopes and rate limits, async jobs with polling, webhooks with signed secrets, deliveries with retry history, token metering, idempotency keys, client tracking, and a self-serve API console (`web/api-docs.html`) plus `GET /api/v1/openapi.json`.

**Operations** — self-contained local Postgres + pgvector (no admin rights needed), 31 versioned migrations, schema-drift check, watchdog process, portable build, local TLS CA, and a security audit that reads the real source tree.

## Architecture

```
Browser (single-file SPA, web/index.html)
        │  session cookie / API key
        ▼
Fastify 5 + TypeScript  ──►  routes/  (22 modules)
        │
        ├─ searchPipeline ─ lexical arm ─┐
        │                   vector arm ──┤ RRF ─► reranker ─► density gate
        │                                │                    │
        │                                └─ ACL predicate ────┘ (inlined, fails closed)
        │                                                        │
        │                                              extractive assembly (evidence.ts)
        │
        ├─ assistant ─ contextWindow ─ llm (ollama | openai | anthropic | gemini | deepseek | none)
        ├─ connectors ─ local roots · Drive (OAuth + ACL sync) · Gmail · WhatsApp · Obsidian · media
        ├─ access ─ principals · roles · RLS · audit
        └─ platform ─ API keys · jobs · webhooks · deliveries · metering · devices
        │
        ▼
Postgres 16 + pgvector  (HNSW index, RLS policies, FTS)
```

**Pipeline**: `query → candidate retrieval → fusion → reranker → density gate → extractive assembly → typed response`. When the density gate rejects every candidate it returns an honest `no_match` — a wrong answer is worse than no answer.

## Stack

`TypeScript` · `Fastify 5` · `Postgres 16` · `pgvector (HNSW)` · `node-pg-migrate` · `@huggingface/transformers` (in-process ONNX embeddings) · `Zod` · `sharp` · `pdf-parse` · `@aws-sdk/client-s3` (S3-compatible object store + presigning) · `Pino` · single-file vanilla-JS front end (no framework, no build step)

## Quick start

```bash
git clone https://github.com/prathamnelabs-byte/searchink.git
cd searchink

# 1. Self-contained Postgres + pgvector (no admin rights, own port 5433)
./infra/local-db.sh start

# 2. API
cd server
npm install
npm run migrate          # 31 migrations → schema, RLS, HNSW index
npm run seed             # one tenant, one user, one group
cp .env.example .env     # fill DATABASE_URL + SESSION_SECRET
npm run build && npm start     # → http://127.0.0.1:8790

# 3. Index a folder, then open the UI
npm run ingest
```

`GET /auth/login` establishes a session. With no OIDC credentials configured it falls back to the single development user — the same fallback the implementation plan allows; setting `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` / `OIDC_REDIRECT_URI` switches to real OIDC with no code change.

## Configuration

Everything optional is optional for a reason — the app runs with no LLM and no cloud account.

| Variable | Purpose |
|---|---|
| `DATABASE_URL`, `PORT`, `SESSION_SECRET`, `PSE_DATA_DIR` | core; object store and artifacts live under `PSE_DATA_DIR` |
| `INDEX_INTERVAL_MINUTES` | background re-scan cadence (default 7) — catches files that appeared while the app was closed |
| `GOOGLE_CLIENT_ID` / `_SECRET` / `_REDIRECT_URI` | Drive connector; tokens encrypted at rest with a key derived from `SESSION_SECRET` |
| `LLM_PROVIDER`, `LLM_BASE_URL`, `LLM_MODEL` | `ollama` \| `openai` \| `anthropic` \| `gemini` \| `deepseek` \| `none`. `none` is a valid, honest state, not a crash |
| `LOCAL_EMBEDDING_MODEL` | in-process ONNX embedding model (default `Xenova/bge-base-en-v1.5`) |
| `GRAPHIFY_BIN` | optional knowledge-graph extraction CLI |

The full annotated list is in `server/.env.example`.

## Verification

```bash
./infra/verify-phase0.sh     # walking skeleton: health, session, me, search
./infra/verify-phase1.sh     # embeddings, HNSW index, hybrid retrieval
./infra/verify-phase2.sh     # ACL, principals, RLS, query-time predicate, audit
./infra/verify-phase3.sh     # file detail, glance, signed content, related, 403 paths
cd server && npm test        # adapter + chunker unit tests
cd server && npm run audit:security    # 12/12 · 0 open · exit 1 on high/critical
```

The security audit is not a checklist document — it reads the source tree and the live dependency graph, so it cannot drift from the code. **12 of 12 checks pass, zero open findings.** The dependency gate counts only advisories that *lack* a documented mitigation: `npm audit` still lists four (`glob`, `node-pg-migrate`, `zod`), each recorded in [`docs/SECURITY.md`](docs/SECURITY.md) with why it is unreachable in this deployment and what upgrade closes it. Nothing is suppressed — the raw advisory list is in the repo: `.env` untracked, `npm audit` clean, cookie flags, ACL/tenant scoping on every data route, share-token entropy, HMAC signed URLs with `timingSafeEqual`, path-traversal guards on object keys, no key-shaped literals in `src/`, parameterised SQL only. See [`docs/SECURITY.md`](docs/SECURITY.md) for the findings that were real and how each was fixed.

## Screenshots

| | |
|---|---|
| ![Results](screenshots/02-results.png) <br>**Hybrid results** — grouped, highlighted, cited | ![Assistant](screenshots/03-assistant.png) <br>**Ask** — grounded answer with sources |
| ![Streaming](screenshots/04-assistant-streaming.png) <br>**Streaming answers over SSE** | ![Context window](screenshots/05-context-window.png) <br>**Context window** — what the model actually sees |
| ![Media](screenshots/06-media.png) <br>**Media search** — images, audio, video | ![Conversations](screenshots/07-conversations.png) <br>**Conversations** — Gmail + WhatsApp in one thread |
| ![Settings](screenshots/08-settings.png) <br>**Connectors & settings** | |

## Layout

```
server/src/routes/     22 route modules (search, ask, documents, conversations, departments,
                       media, access, apiKeys, apiJobs, sources, volumes, settings, system…)
server/src/services/   searchPipeline · fusion · scoring · evidence · embeddings · generation
                       assistant · contextWindow · access · principals · roles · driveAcl
                       gmailSync · whatsapp · obsidianVault · apiKeys · apiLimits · metering
server/migrations/     31 migrations (schema, vector index, permissions, RLS, connectors, API)
web/                   single-file SPA (index.html), login, API console
infra/                 local Postgres, phase verification scripts, signed URLs, watchdog
docs/                  SECURITY.md, GRAPHIFY.md, connector + UI plans
```

## What is deliberately not in this repository

Private data and credentials were stripped before publishing, and this is by design:

- `server/.env` — every key, token and password (ship-your-own via `.env.example`)
- Google OAuth tokens, WhatsApp bridge session (`auth/`), indexed documents and the `.data/` index
- the SQLite/Postgres database containing real tenant content
- `node_modules`, `dist/`, logs, camera/scratch backups

Nothing in the code requires these to *understand* it; everything is documented in `.env.example` and `docs/`.

## License

Source-available — see [LICENSE](LICENSE). Read it, run it, learn from it; commercial redistribution requires permission.
