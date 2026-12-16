# Xenon (Frontier AI Collective) — Internal Engineering & Governance Platform

Edge-first internal engineering workspace built with **React 19 + Vite 8** on the frontend and **Cloudflare Workers + D1** on the backend (`functions/api/` + `worker.js`).

> [!IMPORTANT]
> **Historical Docs Notice:** Earlier documents such as [DEVELOPER_README.md](DEVELOPER_README.md), [HANDOVER_CONTEXT.md](HANDOVER_CONTEXT.md), and the older chapters in [`docs/`](docs/) describe a retired Node.js HTTP + vanilla `public/` prototype (`server.js`, `db.js`, `public/app.js`) that has been replaced by React + Vite + Cloudflare Workers/D1. Use this README for the current setup.

---

## 1. Prerequisites & Tech Stack

- **Node.js:** `>= 22.5.0` (see `package.json` `engines`)
- **Frontend:** React 19, Vite 8 (`src/`, `index.html`, `vite.config.js`)
- **Backend API:** Cloudflare Worker (`worker.js`, `functions/api/[[catchall]].js`, `functions/api/lib/`, `functions/api/routes/`)
- **Database:** Cloudflare D1 SQLite with schema migrations in `migrations/`
- **Local Tooling:** Wrangler 4 (`wrangler.toml`, `scripts/dev.mjs`, `scripts/seed-local.mjs`, `scripts/check-syntax.mjs`)

---

## 2. Local Setup & Verification

### Step 1: Install Dependencies
```bash
npm install
```

### Step 2: Run Build, Syntax & Automated Checks
```bash
# Syntax check across backend & scripts
npm run lint:syntax

# Build React + Vite production bundle into dist/
npm run build

# Run local Cloudflare Worker + D1 verification suite (uses isolated port 8799)
npm test

# Or run all three together:
npm run check
```

---

## 3. Running Locally (Isolated Group Sandbox)

For manual testing, always use an **isolated local D1 state** (never `--remote` and never production data):

### Option A — Single Command
```bash
npm run dev:sandbox
```
This launches:
1. Local Cloudflare Worker + D1 on `http://127.0.0.1:8787` persisted to `.wrangler/group-sandbox`
2. Vite React client on `http://localhost:5173` (proxies `/api/*` to `127.0.0.1:8787`)

### Option B — Two Separate Terminals
Terminal 1 (Worker + isolated local D1):
```bash
npx wrangler dev --local --port 8787 --persist-to .wrangler/group-sandbox
```
Terminal 2 (Vite client):
```bash
npm run dev:client
```

### Seed Synthetic Sandbox Data
While `dev:sandbox` is running, seed synthetic test members (`rashi_dev`, `dheeraj_ui`) and a sample task:
```bash
npm run seed:sandbox
```
Open **`http://localhost:5173`** in your browser and use **Local Dev Quick Sign-In** (available on `localhost` / `127.0.0.1` only).

---

## 4. Safe Local Data & Unverified External Services

- **Synthetic Data Only:** Use fictional task titles and synthetic test accounts in local sandboxes. Keep private notes, credentials, and personal data out of the app.
- **Do Not Touch Production:** Never run `wrangler` commands with `--remote` or `wrangler deploy` during local feature work, and never commit `node_modules/`, `dist/`, `.wrangler/`, `.env`, `.dev.vars`, or local `*.db` files.
- **Local vs. Production Auth & Integrations:**
  - `POST /api/auth/login-as` and the Local Dev Quick Sign-In buttons work **only** on `localhost` / `127.0.0.1`.
  - **Google OAuth, outbound email notifications, and live AI provider calls** are external integrations that require configured secrets in an approved environment; do not assume they work unless you have verified them in that environment.

---

## 5. Current Repository Structure

```text
fronterAI-repo/
├── src/                               # React + Vite frontend
│   ├── App.jsx                        # Main shell, routing & AuthGate entry
│   ├── api.js                         # Fetch client (credentials: 'include')
│   ├── main.jsx                       # React entry point
│   ├── index.css                      # Google Workspace Dark/Light theme styles
│   ├── context/
│   │   ├── AuthContext.jsx            # Session state, theme toggle & local roster loading
│   │   └── ToastContext.jsx           # Toast notifications
│   ├── utils/
│   │   ├── time.js                    # IST date/time formatting helpers
│   │   └── url.js                     # Safe http(s) deliverable & commit URL validation
│   └── components/
│       ├── AuthGate.jsx               # Google Sign-In, apply/status & localhost quick login
│       ├── AgenticWorkspace.jsx       # Command workspace view
│       ├── TasksView.jsx              # Kanban sprint board & 2-peer verification modal
│       ├── CallRoomView.jsx           # Meeting slots & live sync room
│       ├── VotingView.jsx             # Anonymous blind-ballot peer review
│       ├── PeersView.jsx              # Team directory, approvals & peer tasklets
│       ├── SettingsView.jsx           # Activity log, hash-chain verify & DR backup
│       ├── OraclePanel.jsx            # AI side drawer
│       └── ...                        # Header, Sidebar, MobileBottomNav, CommandPalette
│
├── functions/api/                     # Cloudflare Worker API
│   ├── [[catchall]].js                # Request router & CORS handling
│   ├── lib/                           # auth, audit, calendar filtering, crypto, email, http, schema
│   └── routes/                        # ai, auth, dashboard, governance, meetings, members, tasklets, tasks, voting
│
├── migrations/                        # D1 SQLite migrations
├── scripts/
│   ├── dev.mjs                        # Starts local Wrangler Worker + Vite dev server
│   ├── seed-local.mjs                 # Seeds synthetic sandbox accounts & sample task
│   └── check-syntax.mjs               # Node syntax validation across Worker & scripts
│
├── worker.js                          # Cloudflare Worker entry point
├── wrangler.toml                      # Cloudflare Pages/Workers + D1 config
├── vite.config.js                     # Vite config & /api proxy
├── test_prototype.js                  # Local Worker + D1 verification test suite
└── package.json                       # Scripts & React/Vite/Wrangler dependencies
```
