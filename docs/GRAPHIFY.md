# Graphify integration

Graphify turns a folder into a **knowledge graph** (`graph.json`): concepts, files
and the relationships between them. This document is the setup and operating
manual for the integration in this repository.

Graphify is used here for **relationships only**. It is *not* a file watcher, a
Drive client, or a file opener — those already exist in this project:

| Concern | Where it lives |
|---|---|
| Local folder indexing, watching, incremental updates | `server/src/services/localRoots.ts`, `ingest.ts` |
| Google Drive OAuth, live search, sync | `server/src/services/driveSearch.ts`, `oauth.ts`, `routes/sources.ts` |
| Opening the original file | `server/src/routes/openFile.ts` |
| Lexical + vector retrieval, permissions, ranking | `server/src/services/searchPipeline.ts` |
| **Concept/relationship graph** | `server/src/services/graphify.ts`, `routes/graph.ts` (this integration) |

---

## 1. Install the CLI

The PyPI package is `graphifyy` (double-y); the command is `graphify`.

```bash
uv tool install graphifyy      # recommended: isolated env, no pip/Mac/Windows pitfalls
graphify --version             # → graphify 0.9.71
```

Executables land in `~/.local/bin` (`%USERPROFILE%\.local\bin` on Windows). If the
API process runs as a service, either put that directory on `PATH` or point
`GRAPHIFY_BIN` at the binary:

```env
# server/.env
GRAPHIFY_BIN=C:\Users\<you>\.local\bin\graphify.exe
PSE_DATA_DIR=C:\path\to\nelabs-search\server\.data
```

## 2. Two extraction scopes — this is the important part

| Scope | What it indexes | Needs an LLM key? | Used for |
|---|---|---|---|
| `code` | Source code (AST, deterministic, offline) | **No** | code graphs, fastest smoke test |
| `documents` | Documents, PDFs, images (semantic stage) | **Yes** | the corpus a user actually searches |

Graphify refuses a document-only corpus with no backend, so this integration
records that outcome as a **`blocked`** artifact with the exact reason — it never
records an empty graph as success.

Configure **one** of these to enable document extraction:

```env
# server/.env  — any one of these enables document scope
OPENAI_API_KEY=...            # or set OPENAI_BASE_URL + OPENAI_MODEL for a self-hosted
                              # OpenAI-compatible server (vLLM, llama.cpp, LM Studio, LiteLLM)
ANTHROPIC_API_KEY=...         # or ANTHROPIC_BASE_URL for an Anthropic-compatible gateway
GEMINI_API_KEY=...            # or GOOGLE_API_KEY
MOONSHOT_API_KEY=...          # kimi
DEEPSEEK_API_KEY=...

# fully local alternative (no data leaves the machine):
#   install Ollama, pull a small model, then: graphify extract <path> --backend ollama
```

Privacy note: with a cloud backend, Graphify sends document *content* to that
provider during extraction. With `--backend ollama` or a self-hosted
`OPENAI_BASE_URL`, nothing leaves the machine. Choose deliberately.

## 3. Build the graph

From the UI: **Sources → Index & knowledge graph → “Build graph for connected
folders”** (documents) or **“Build code graph”**.

From the API:

```bash
# every connected local folder, document scope (needs a backend)
curl -X POST http://127.0.0.1:8790/api/v1/graph/build \
  -H 'content-type: application/json' \
  -d '{"all_connected": true, "scope": "documents"}'

# one root, code scope (no key needed)
curl -X POST http://127.0.0.1:8790/api/v1/graph/build \
  -H 'content-type: application/json' \
  -d '{"root_path": "C:/path/to/repo/src", "scope": "code"}'

curl http://127.0.0.1:8790/api/v1/graph/status
```

Extraction runs in the background (a big folder takes minutes); the UI polls
`/graph/status`. Artifacts are written to `.data/graphify/<slug>/graphify-out/`
and recorded per root in the `graph_artifacts` table (migration `0008`).

CLI equivalent, if you prefer the terminal:

```bash
graphify extract "C:/path/to/folder" --out "C:/…/.data/graphify/myslug" --no-cluster
graphify query "approval workflow" --graph ".data/graphify/myslug/graphify-out/graph.json"
graphify god-nodes --json --graph ".data/graphify/myslug/graphify-out/graph.json"
```

> `--out DIR` writes `DIR/graphify-out/graph.json` (one level down). The service
> resolves that automatically (`graphFileIn`).

## 4. How the graph joins the search

`GET /api/v1/search` now runs four arms and merges them:

1. **lexical** (Postgres full-text) — names, keywords, exact strings
2. **vector** (pgvector, local ONNX embeddings) — meaning/intent
3. **live Google Drive** — queried at request time, not from the index
4. **graph** — Graphify BFS over `graph.json` for the query terms

The graph arm is deliberately conservative: a graph node's `source_file` is
resolved back to an **indexed document**, re-checked against the caller's tenant,
permissions, department and source filter. If the file is not in the index, or the
caller may not see it, the hit is dropped — the graph can never leak a file. Hits
that do survive carry `source: "graph"` and a `why` explaining the concepts that
connected them, so the UI can show *why* a file is relevant.

Related files for a single document: `GET /api/v1/graph/related?document_id=…`
(surfaced in the UI under “Related through the knowledge graph”).

## 5. Filters the UI exposes

| Control | API parameter | Values |
|---|---|---|
| Department picker (hero bar) | `department` | top-level folder name from the index |
| Source filter (hero bar) | `source_kind` | `all`, `local`, `drive` |

Departments come from `GET /api/v1/departments` — derived from indexed paths, so a
department with nothing behind it is never offered.

## 6. Endpoints added by this integration

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/v1/graph/status` | CLI presence/version, LLM backend, artifacts, node/edge totals, last build |
| POST | `/api/v1/graph/build` | queue extraction (`root_path` or `all_connected`, `scope`) |
| GET | `/api/v1/graph/departments` → see `/api/v1/departments` | department list with document counts |
| GET | `/api/v1/graph/related` | graph neighbours of a document, index-verified |

## 7. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `graphify CLI not found` | `uv tool install graphifyy`, or set `GRAPHIFY_BIN` |
| artifact `blocked`: “document extraction needs an LLM backend” | expected without a key — configure one from §2 |
| artifact `failed` | run the same command manually and read stderr; the row keeps the last 400 chars of output |
| graph arm returns nothing though the graph is built | the graph's `source_file`s do not correspond to indexed documents — build the graph over the *connected folder itself*, not a copy |
| `graph.html` too large | use `--no-cluster`/`--no-viz` (the service already passes `--no-cluster`) |
