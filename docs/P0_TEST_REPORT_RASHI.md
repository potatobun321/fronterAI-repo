# PS0 Privacy & Anonymous-Feedback Test Report (Rashi)

- **Base commit:** `3bcfc2e538e984adc3b4ab4ec0bb2641ccca6592`
- **Branch:** `rashiPS0`
- **Files changed:**
  - `functions/api/routes/tasklets.js` — Omit `sender_id` from recipient responses for `is_anonymous` tasklets/feedback while preserving `sender_name: "Anonymous Teammate"`, `sender_handle: "anonymous"`, the sender's own view, and host management endpoints; change SQLite literal `"TASKLET"` to `'TASKLET'`.
  - `test_prototype.js` — Strengthen Check #1 (`/api/members` local roster PII sanitization), expand Check #16 (401/403 + zero data assertions), and add Check #24 (anonymous feedback identity reduction + tasklet query-parameter isolation).
  - `tests/p0_privacy.test.mjs` — Isolated `node:test` + `node:sqlite` D1-shim integration suite exercising `onRequest` directly with synthetic accounts.

## Verification Commands & Outcomes

| Command | Outcome | Notes |
| --- | --- | --- |
| `node --test tests/p0_privacy.test.mjs` | **PASS** (5/5) | Executed Worker `onRequest` against in-memory `node:sqlite` D1 shim with synthetic accounts. |
| `npm run lint:syntax` | **PASS** (21 files) | Verified syntax across `worker.js`, `test_prototype.js`, `functions/`, and `scripts/`. |
| `npm run build` | **PASS** | Vite production bundle built cleanly (`dist/`). |
| `npm test` (`node test_prototype.js`) | **BLOCKED locally** | `workerd.exe` exited with `3221225781` (`0xC0000135`) on Windows due to missing `vcruntime140.dll` / `msvcp140.dll`; must be verified in CI (`ubuntu-latest`) or on a host with VC++ Redistributable. |

## Test Case Matrix (`tests/p0_privacy.test.mjs`)

| Case | Account | Input | Expected | Observed | Result |
| --- | --- | --- | --- | --- | --- |
| Local dev roster PII check | Anonymous (localhost) | `GET http://127.0.0.1:8787/api/members` | HTTP 200; no `github_numeric_id`, `email`, or `google_sub` | HTTP 200; all 3 fields absent | **PASS** |
| Non-local members read | Anonymous (remote origin) | `GET https://xenon.example.com/api/members` | HTTP 401; no `members` array | HTTP 401; `members` undefined | **PASS** |
| Unauthenticated private reads | Anonymous | `GET /api/tasks`, `/api/calendar`, `/api/calendar/events`, `/api/tasklets`, `/api/dashboard/stats`, `/api/dashboard/personal`, `/api/meetings/slots`, `/api/tickets`, `/api/voting/current`, `/api/ai/threads` | HTTP 401; no data keys | HTTP 401 on all 10 routes; no data keys | **PASS** |
| Unauthenticated host-only reads & DR | Anonymous | `GET /api/members/pending`, `/api/audit`, `/api/audit/verify`; `POST /api/disaster-recovery/export` | HTTP 403 (GETs) / 401 (DR POST) | HTTP 403 / 401 | **PASS** |
| Participant permitted reads | `alice_syn` (participant) | `GET /api/tasks`, `/api/dashboard/stats`, `/api/dashboard/personal`, `/api/meetings/slots` | HTTP 200 with participant-scoped data, 6 slots, no `raw_url` | HTTP 200; `user.id === partAId`, 6 slots, zero `raw_url` | **PASS** |
| Participant blocked from host routes | `alice_syn` (participant) | `GET /api/members/pending`, `/api/audit`, `/api/audit/verify`; `POST /api/disaster-recovery/export` | HTTP 403 | HTTP 403 on all 4 | **PASS** |
| Host access to host routes | `host` (Team Host) | `GET /api/members/pending`, `/api/audit`, `/api/audit/verify`; `POST /api/disaster-recovery/export` | HTTP 200 with expected payloads (`valid: true`, snapshot tables) | HTTP 200; `pending.length === 1`, `valid: true`, `snapshot.tables.members` present | **PASS** |
| Anonymous feedback recipient view | `bob_syn` (recipient) | `alice_syn` sends `is_anonymous: true` feedback to `bob_syn`; `bob_syn` calls `GET /api/tasklets?type=FEEDBACK` | HTTP 200; `sender_id` absent; `sender_name === "Anonymous Teammate"`; `sender_handle === "anonymous"` | HTTP 200; `Object.hasOwn(item, 'sender_id') === false`, masked name/handle | **PASS** |
| Anonymous feedback sender view | `alice_syn` (sender) | `GET /api/tasklets?type=FEEDBACK` | HTTP 200; sender retains own `sender_id`, `sender_name`, `sender_handle` | HTTP 200; `sender_id === partAId`, `sender_handle === "alice_syn"` | **PASS** |
| Tasklet query-param isolation | `carol_syn`, `host` | `GET /api/tasklets?member_id=<B>&sender_id=<A>&receiver_id=<B>` | HTTP 200; does not return A->B tasklets | HTTP 200; A->B tasklet absent from results | **PASS** |
| Host functions preserved | `host` | `PATCH /api/tasklets/:id`; anonymous feedback sent to `host` | Host can update tasklet; recipient view masks `sender_id` when sent to `host` | HTTP 200 on PATCH; `sender_id` absent when `host` is recipient | **PASS** |

## Separate Finding (Not Expanded into This Patch)

- **`GET /api/calendar?member_id=...` (`functions/api/routes/meetings.js:81-112`):** Allows a signed-in non-host participant to supply `?member_id=1` and receive calendar events filtered for another member (such as the host). Per Week 0 ownership, `/api/calendar` audience filtering belongs to Kartikay's workstream and is logged here rather than silently modifying `meetings.js`.

## What These Tests Do and Do Not Prove

- **What they prove:** Against an isolated in-memory `node:sqlite` database running the Worker `onRequest` router, private endpoints reject unauthenticated callers, enforce participant vs. host boundaries on the tested routes, omit `sender_id` and mask direct sender name/handle in recipient JSON responses for anonymous tasklets/feedback, preserve the sender's own view and host tasklet management, and ignore query parameters (`member_id`, `sender_id`, `receiver_id`) on `GET /api/tasklets`.
- **What they do NOT prove:**
  - **Not a proof of anonymity:** This change reduces direct sender identity exposure in the recipient API response, but the database `tasklets.sender_id` column, host/DR exports, browser access to the host account, message wording, timestamps, and metadata can still identify a sender.
  - **Runtime & deployment parity:** Local `workerd.exe` / Wrangler execution (`npm test`) could not run on this Windows host due to missing VC++ runtime DLLs, and live production Cloudflare Worker/D1/Google OAuth settings were not tested.
