# PS1 Plan Parser & Review Test Report (Rashi)

- **Base commit:** `3bcfc2e538e984adc3b4ab4ec0bb2641ccca6592`
- **Branch:** `rashiPS01`
- **Files added:**
  - `functions/api/lib/planParser.js` — Pure, zero-dependency Markdown `frontier-plan` extractor and strict validator (`parsePlan(markdown)`), ISO calendar date validator (`isValidIsoCalendarDate`), documented limits (`PLAN_LIMITS`), and exact-match server-side identity resolver (`resolvePlanIdentities(plan, members)`).
  - `tests/ps1_plan_and_review.test.mjs` — Unit & local API test suite covering `parsePlan`, `resolvePlanIdentities`, and existing 2-peer review / completion-bypass guards on `main`.

> **Scope note:** This deliverable verifies the pure `parsePlan` parser, `resolvePlanIdentities` helper, and existing Sprint Verifier completion-bypass/review endpoints on `main`. It does **not** claim a passing weekly importer because Kartikay's P1 import API endpoints, `(week_id, id)` unique key migration, and single-assigned-reviewer backend have not landed on `main` yet.

## Module Contract & Limits (`functions/api/lib/planParser.js`)

- **`parsePlan(markdown)`** -> `{ ok: boolean, plan: { schema_version: 1, week_id, tasks } | null, errors: Array<{ field, message, taskIndex?, taskId? }> }`
- **`resolvePlanIdentities(plan, members)`** -> `{ ok: boolean, tasks: Array<Task & { owner_id, reviewer_id }> | null, errors: Array<{ field, message, taskIndex, taskId }> }`
- **`PLAN_LIMITS`:** `MAX_MARKDOWN_BYTES = 131072` (128 KiB), `MAX_PLAN_JSON_BYTES = 65536` (64 KiB), `MAX_TASKS = 50`, `MAX_ACCEPTANCE_ITEMS = 20`, `MAX_ID_LENGTH = 64`, `MAX_TEXT_LENGTH = 2000`, `MAX_JSON_DEPTH = 16`.

### Example Valid Input & Output

Input Markdown:
````markdown
# Week 1

```frontier-plan
{
  "schema_version": 1,
  "week_id": "2026-w01",
  "tasks": [
    {
      "id": "w01-t01",
      "title": "Dheeraj: shared frontend",
      "owner": "Dheeraj",
      "reviewer": "Drashti",
      "review_due": "2026-12-20",
      "description": "Build the shared frontend layout and link the PR.",
      "acceptance": ["Clean build passes", "PR linked on task card"]
    }
  ]
}
```
````

Output from `parsePlan(markdown)`:
```json
{
  "ok": true,
  "plan": {
    "schema_version": 1,
    "week_id": "2026-w01",
    "tasks": [
      {
        "id": "w01-t01",
        "title": "Dheeraj: shared frontend",
        "owner": "Dheeraj",
        "reviewer": "Drashti",
        "review_due": "2026-12-20",
        "description": "Build the shared frontend layout and link the PR.",
        "acceptance": ["Clean build passes", "PR linked on task card"]
      }
    ]
  },
  "errors": []
}
```

### Example Invalid Output (Duplicate Key + Invalid Date + Self-Review)

```json
{
  "ok": false,
  "plan": null,
  "errors": [
    { "field": "week_id", "message": "Duplicate JSON key \"week_id\"" },
    { "field": "tasks[0].reviewer", "message": "owner and reviewer must be different people (self-review is not allowed)", "taskIndex": 0, "taskId": "w01-t01" },
    { "field": "tasks[0].review_due", "message": "review_due \"2026-02-30\" must be a valid YYYY-MM-DD calendar date in Asia/Kolkata", "taskIndex": 0, "taskId": "w01-t01" }
  ]
}
```

## Verification Commands & Actual Results

| Command | Outcome | Notes |
| --- | --- | --- |
| `node --test tests/ps1_plan_and_review.test.mjs` | **PASS** (7/7) | Tests synthetic 10-card Week 1 & Week 2/3 blocks, fence edge cases, duplicate JSON keys, bad dates, schema/task validation, `resolvePlanIdentities`, and existing API review/bypass guards (`node:sqlite` D1 shim). |
| `npm run lint:syntax` | **PASS** (22 files) | Includes `functions/api/lib/planParser.js`. |
| `npm run build` | **PASS** | Vite production bundle built cleanly. |
| `npm test` (`node test_prototype.js`) | **PASS** (23/23 checks) | Executed full baseline suite against local `wrangler dev` (`workerd 2026-11-27`) + D1 after installing VC++ Redistributable (`vcruntime140.dll`, `msvcp140.dll`) and setting `waitForWorker(timeoutMs = 90000)`. |

## PS1 Acceptance Matrix

| Case | Status | Evidence / Blocker |
| --- | --- | --- |
| Missing/multiple/unclosed fences, invalid JSON, duplicate JSON keys, duplicate task IDs, unexpected fields, invalid ISO dates | **PASS (Parser)** | Verified in `tests/ps1_plan_and_review.test.mjs` (tests 1–5). |
| Unknown, duplicate-display-name, inactive, or resolved self-reviewer | **PASS (Resolver helper)** | Verified in `resolvePlanIdentities` (test 6); exact match after trimming, zero fuzzy guessing. |
| Actual Obsidian Week 1–3 note files (`Week-01-Foundations`, `Week-02-Full-Stack`, `Week-03-AI-and-Media`) | **BLOCKED** | External vault notes were not attached or committed in this repo; synthetic Week 1–3 fixtures were tested instead. |
| Non-host completion bypass blocked (`PATCH /api/tasks/:id` `COMPLETED`, AI `CREATE_TASK`), `CHANGES_REQUESTED` -> `IN_PROGRESS`, peer approval -> `COMPLETED` | **PASS (Existing API)** | Verified against `onRequest` + `node:sqlite` in test 7. |
| Host-only import preview & commit API (`/api/...` import endpoints) | **BLOCKED** | Import API routes not yet implemented on `main` (Kartikay's P1 deliverable). |
| Repeat & concurrent identical import idempotency (`(week_id, id)` unique key) | **BLOCKED** | Requires P1 import API and DB migration (Kartikay's P1 deliverable). |
| Changed card detection & whole-batch refusal | **BLOCKED** | Requires P1 import API and baseline storage (Kartikay's P1 deliverable). |
| Forced D1 `batch()` error rollback verification | **BLOCKED** | Requires P1 import batch implementation (Kartikay's P1 deliverable). |
| Single-assigned-reviewer authorization, stale-submission verdict rejection, & legacy/host completion override lock | **BLOCKED** | Current `main` uses 2-peer `SPRINT_VERIFY` without per-task `reviewer_id` or submission-version binding (Kartikay's P1 deliverable). |
| Migration on pre-migration synthetic data & local recovery | **BLOCKED** | Migration `0004_*` not yet created (Kartikay's P1 deliverable). |
