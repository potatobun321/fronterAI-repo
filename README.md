# Xenon

Internal engineering, sprint governance, and peer-review platform built with **React 19 + Vite 8** and **Cloudflare Workers + D1**.

> **Note:** Older documents in [`docs/`](docs/), [DEVELOPER_README.md](DEVELOPER_README.md), and [HANDOVER_CONTEXT.md](HANDOVER_CONTEXT.md) describe an earlier prototype. Use this README for the current setup.

---

## Core Capabilities

- **Chat & Oracle AI:** Gemini-style workspace with zero-token slash commands (`/sprint`, `/verify`, `/roster`, `/tasklet`) and priority-routed AI failover (**Gemini → Groq → Cloudflare Workers AI → D1 SQL**).
- **Tasks & Weekly Plan Importer:** Kanban board with optimistic concurrency (`version`), 2-peer verification, and a deterministic `frontier-plan` Markdown importer with automatic track classification and assigned-reviewer verdicts.
- **Call Room:** 6 masked Google Meet bridges with live-sync status and scoped calendar events.
- **Peer Review:** Cryptographic blind-token anonymous voting with hidden tallies until round close.
- **Governance & Audit:** Time-boxed 2-Man elevated access tickets, SHA-256 hash-chained audit logs, and full D1 JSON export.

---

## Prerequisites

- **Node.js** `>= 22.5.0`

---

## Quick Start (Isolated Local Sandbox)

```bash
npm install
npm run dev:sandbox
```

This starts the local Cloudflare Worker + D1 (`.wrangler/group-sandbox` on `http://127.0.0.1:8787`) and the Vite dev server (`http://localhost:5173`).

To seed synthetic test accounts and sample data while `dev:sandbox` is running:

```bash
npm run seed:sandbox
```

Open **`http://localhost:5173`** and use **Local Dev Quick Sign-In** (available on `localhost` / `127.0.0.1` only).

---

## Verification

```bash
npm run lint:syntax   # Syntax check across Worker & scripts
npm run build         # Production Vite bundle into dist/
npm test              # Local Worker + D1 integration suite (29 checks)
npm run check         # Run all three
```

---

## Project Layout

```text
├── src/                  # React 19 + Vite frontend (App, api, context, utils, components)
├── functions/api/        # Cloudflare Worker API ([[catchall]].js, lib/, routes/)
├── migrations/           # D1 SQLite migrations
├── scripts/              # Local dev, sandbox seed, and syntax check scripts
├── tests/                # P0/P1 regression suites
├── worker.js             # Worker entry point + scheduled standup brief
├── wrangler.toml         # Cloudflare Workers, D1, Assets, AI & Cron config
└── test_prototype.js     # End-to-end Worker + D1 verification suite
```

---

## Safety Rules

- Use synthetic data only in local sandboxes; never run `--remote` or `wrangler deploy` during local feature work.
- Never commit `.env`, `.dev.vars`, `.wrangler/`, `dist/`, `node_modules/`, or local `*.db` files.
