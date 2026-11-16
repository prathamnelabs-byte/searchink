# Moving SearchInk to another laptop

The engine is a Node service, a PostgreSQL database with `pgvector`, and a local
model. Nothing is tied to the machine it was built on — but some things are tied
to the *person* it was built for, and those must not travel.

---

## 1. What travels, and what does not

| Travels | Does not travel |
|---|---|
| `server/src`, `server/scripts`, `server/migrations` | **`server/.env`** — Google client secret, session key |
| `server/package.json`, `package-lock.json`, `tsconfig.json` | **`server/.data/`** — the entire index and stored files |
| `web/`, `infra/`, `docs/`, `scripts/` | **`server/node_modules/`** — rebuild on the target |
| `server/.env.example` (template) | the WhatsApp bridge's linked session |

Build the archive:

```bash
bash scripts/package-transfer.sh
```

It writes `SearchInk-transfer-<date>.tar.gz` (~800 KB) and prints how many
secrets it included — which must be **0**.

---

## 2. On the new laptop

**Prerequisites**

| Tool | Version | Why |
|---|---|---|
| Node.js | 20+ | runs the API |
| PostgreSQL | 16 + `pgvector` | the index; `infra/local-db.sh` sets up a private instance |
| Ollama | current | local answers (`qwen2.5:3b`, ~2 GB) |

**Steps**

```bash
tar -xzf SearchInk-transfer-*.tar.gz
cd nelabs-search

# 1. database (self-contained, no admin rights needed)
bash infra/local-db.sh start
bash infra/local-db.sh init          # first run only

# 2. server
cd server
cp .env.example .env
#    edit .env:
#      SESSION_SECRET  -> new random value, never reuse the old one
#      DATABASE_URL    -> whatever infra/local-db.sh prints
npm install
npm run build
npm run migrate
npm run seed

# 3. local model
ollama pull qwen2.5:3b

# 4. run
npm start                            # http://127.0.0.1:8790
```

Generate the session key with something like:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Open `http://127.0.0.1:8790`, register the first account, and that account owns a
brand-new empty workspace.

---

## 3. How isolation works

Every table that holds content — `documents`, `chunks`, `acl_entries`,
`conversations`, `messages`, `connector_accounts`, `departments`, `settings` —
carries a `tenant_id`, and every query filters on it from the signed session.

**Registration creates a new workspace per person.** Two accounts on one machine
never see each other's files, mail, chats or search results. This is enforced in
SQL, not in the UI.

Verified: a freshly registered account received **0 hits** for queries that
return 18–40,000 hits in the owner's workspace.

### Why not one shared workspace

That is a different feature (an invitation into someone else's workspace). It is
not what signing up means, and it would hand a new person the owner's Drive,
WhatsApp and documents.

---

## 4. Each person connects their own services

Everything lives under **Settings → Integrations**, scoped to the signed-in
workspace:

| Service | How it is connected | Whose credentials |
|---|---|---|
| Local folders | Settings → Connect folder | that workspace |
| Google Drive | OAuth client id + secret, then Connect | that workspace's Google account |
| Gmail | same OAuth consent, `gmail.readonly` | that workspace |
| WhatsApp | **per-workspace bridge URL** + QR scan | that workspace's phone |
| Removable storage | detected volumes, connect | that workspace |

### WhatsApp is per workspace, not per server

One bridge process is logged into one phone. The server stores a bridge URL **per
workspace** (`tenants.whatsapp_bridge_url`), falling back to the
`WHATSAPP_BRIDGE_URL` environment default for a single-user install.

`POST /api/v1/settings/whatsapp-bridge { url }` sets it; only loopback and
private-network hosts are accepted, because a bridge holds a live WhatsApp
session.

If two people share one server, run one bridge process per person on different
ports and give each workspace its own URL.

---

## 5. Keeping installs up to date

The package is code plus migrations, so an update is not a manual re-transfer:

```bash
bash scripts/update.sh
```

It pulls the latest code (or accepts a new archive), rebuilds, runs pending
migrations, and restarts the service — in that order, stopping on the first
failure so a half-updated engine is never left running.

For fleets, the same three commands are what a deployment job would call:
`npm ci && npm run migrate && npm run build`, then restart the process.

**Migrations are additive and numbered.** Data is preserved; nothing is dropped
between versions.

---

## 6. Checklist before handing it over

- [ ] Archive built with `package-transfer.sh`, secrets count **0**
- [ ] New `SESSION_SECRET` generated on the target — never the old one
- [ ] `npm run migrate` completed
- [ ] Health returns `{"status":"ok","db":"ok"}`
- [ ] A test registration sees **0** documents before connecting anything
- [ ] Their Google client is their own (do not reuse yours)
- [ ] Their WhatsApp pairs from their own phone
