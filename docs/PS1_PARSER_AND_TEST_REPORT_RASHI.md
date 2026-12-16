# PS1 Plan Parser & Review Test Report (Rashi)

- **Base / merged upstream commit:** `691d46b38b5ddc75fbc7e42620a8af6b2f81cac3` (originally branched from `3bcfc2e538e984adc3b4ab4ec0bb2641ccca6592`)
- **Branch:** `rashiPS01`
- **Files added/updated:**
  - `functions/api/lib/planParser.js` — Strict, zero-dependency Markdown `frontier-plan` extractor and RFC 8259 parser rejecting duplicate JSON keys with field paths, ISO calendar date validator (`isValidIsoCalendarDate` for `Asia/Kolkata`), documented limits (`PLAN_LIMITS`), and exact-match identity resolver (`resolvePlanIdentities(plan, members)`).
  - `tests/ps1_plan_and_review.test.mjs` — Unit & integrated API test suite covering `parsePlan`, `resolvePlanIdentities`, host-only import preview/commit, forced D1 `batch()` rollback, repeat/concurrent idempotency, changed-card 409 refusal, assigned-reviewer decisions, stale `submission_version` 409, and completion-bypass guards.

> **Scope note:** After merging `origin/main` (`691d46b`), both the pure `parsePlan` parser and the integrated `/api/plans/import/*` + `/api/tasks/:id/review` routes were tested against local `node:sqlite` and `wrangler dev` + D1. External Obsidian Week 1–3 vault notes (`Week-01-Foundations`, `Week-02-Full-Stack`, `Week-03-AI-and-Media`) were not present in the repo, so synthetic Week 1–3 fixtures were tested instead.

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
| `node --test tests/ps1_plan_and_review.test.mjs` | **PASS** (9/9) | Tests synthetic 10-card Week 1 & Week 2/3 blocks, fence edge cases, duplicate JSON keys, bad dates, schema/task validation, `resolvePlanIdentities`, host-only import preview/commit, forced D1 `batch()` rollback, concurrent/repeat commits, changed-card 409, and assigned-reviewer / bypass guards (`node:sqlite` D1 shim). |
| `npm run lint:syntax` | **PASS** (24 files) | Includes `functions/api/lib/planParser.js` and `functions/api/routes/plans.js`. |
| `npm run build` | **PASS** | Vite production bundle built cleanly. |
| `npm test` (`node test_prototype.js`) | **PASS** (28/28 checks) | Executed full suite (including Check #28 P1 plan parser, importer & assigned-reviewer flow) against local `wrangler dev` (`workerd 2026-11-27`) + D1 after merging `origin/main` (`691d46b`) and setting `waitForWorker(timeoutMs = 90000)`. |

## PS1 Acceptance Matrix

| Case | Status | Evidence / Blocker |
| --- | --- | --- |
| Missing/multiple/unclosed fences, invalid JSON, duplicate JSON keys, duplicate task IDs, unexpected fields, invalid ISO dates | **PASS** | Verified in `tests/ps1_plan_and_review.test.mjs` (tests 1–5) & `test_prototype.js` (#28). |
| Unknown, duplicate-display-name, inactive, or resolved self-reviewer | **PASS** | Verified in `resolvePlanIdentities` (test 6) & `/api/plans/import/preview` (test 7b). |
| Actual Obsidian Week 1–3 note files (`Week-01-Foundations`, `Week-02-Full-Stack`, `Week-03-AI-and-Media`) | **BLOCKED** | External vault notes were not attached or committed in this repo; synthetic 10-card Week 1 and Week 2–3 fixtures were tested instead. |
| Non-host completion bypass blocked (`PATCH /api/tasks/:id` `COMPLETED`, AI `CREATE_TASK`), `CHANGES_REQUESTED` -> `IN_PROGRESS`, peer approval -> `COMPLETED` | **PASS** | Verified against `onRequest` + `node:sqlite` in test 7a & `test_prototype.js` (#25, #28). |
| Host-only import preview & commit API (`/api/plans/import/preview`, `/api/plans/import/commit`) | **PASS** | Signed-out/non-host 403, host 200 preview (10 cards) & 201 commit verified in test 7b & `test_prototype.js` (#28). |
| Repeat & concurrent identical import idempotency (`(week_id, id)` unique key) | **PASS** | Simultaneous `Promise.all` identical commits produced 10 total rows (`createdCount: 0, unchangedCount: 10`) in test 7b. |
| Changed card detection & whole-batch refusal | **PASS** | Preview flagged `changed: 1`; commit returned `409 IMPORT_CHANGED_CONFLICT` without overwriting existing card in test 7b & `test_prototype.js` (#28). |
| Forced D1 `batch()` error rollback verification | **PASS** | Forced mid-batch error after 1st insert rolled back cleanly (`0` rows remained), and retry succeeded (`10` rows) in test 7b. |
| Single-assigned-reviewer authorization, missing artifact block, stale-submission verdict rejection, & host completion bypass lock | **PASS** | Non-reviewer/host verdict `403`, host `PATCH` `COMPLETED` `403`, missing deliverable URL `400`, stale `submission_version` `409`, `CHANGES_REQUESTED` -> `IN_PROGRESS`, `APPROVED` -> `COMPLETED` verified in test 7b & `test_prototype.js` (#28). |
| Migration `0004_plan_importer.sql` on pre-migration synthetic data & local recovery | **UNVERIFIED separately** | Tested fresh schema initialization via `ensureSchema` + D1 in `test_prototype.js`; standalone pre-migration upgrade + backup/restore drill was not separately scripted. |
