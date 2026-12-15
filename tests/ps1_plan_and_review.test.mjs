import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  PLAN_LIMITS,
  isValidIsoCalendarDate,
  parsePlan,
  resolvePlanIdentities
} from '../functions/api/lib/planParser.js';
import { onRequest } from '../functions/api/[[catchall]].js';

function wrapPlan(jsonText, fence = '```', lang = 'frontier-plan', extraProse = '') {
  return `# Weekly Plan\n\n${extraProse}\n\n${fence}${lang}\n${jsonText}\n${fence}\n`;
}

function makeSampleTask(overrides = {}) {
  return {
    id: 'w01-t01',
    title: 'Dheeraj: shared frontend',
    owner: 'Dheeraj',
    reviewer: 'Drashti',
    review_due: '2026-12-20',
    description: 'Build the shared frontend layout and link the PR.',
    acceptance: ['Clean build passes', 'PR linked on task card'],
    ...overrides
  };
}

function makePlanMarkdown(planObj, extraProse = '') {
  return wrapPlan(JSON.stringify(planObj, null, 2), '```', 'frontier-plan', extraProse);
}

test('PS1 parsePlan: accepts synthetic 10-card Week 1 plan and Week 2/3 plans with surrounding prose & decoy fences', () => {
  const tenTasks = Array.from({ length: 10 }, (_, idx) => makeSampleTask({
    id: `w01-t${String(idx + 1).padStart(2, '0')}`,
    title: `Synthetic Card ${idx + 1}`,
    owner: idx % 2 === 0 ? 'Dheeraj' : 'Rashi',
    reviewer: idx % 2 === 0 ? 'Drashti' : 'Kartikay',
    review_due: '2026-12-20'
  }));

  const decoyProse = [
    'Some intro text.',
    '````markdown',
    '```frontier-plan',
    '{"decoy": true}',
    '```',
    '````',
    '```js',
    'console.log("helper snippet");',
    '```'
  ].join('\n');

  const w1 = parsePlan(makePlanMarkdown({ schema_version: 1, week_id: '2026-w01', tasks: tenTasks }, decoyProse));
  assert.equal(w1.ok, true);
  assert.equal(w1.errors.length, 0);
  assert.equal(w1.plan.week_id, '2026-w01');
  assert.equal(w1.plan.tasks.length, 10);
  assert.equal(w1.plan.tasks[0].title, 'Synthetic Card 1');

  const w2 = parsePlan(wrapPlan(JSON.stringify({
    schema_version: 1,
    week_id: '2026-w02',
    tasks: [makeSampleTask({ id: 'w02-t01', review_due: '2026-12-27' })]
  }), '~~~', 'frontier-plan'));
  assert.equal(w2.ok, true);
  assert.equal(w2.plan.week_id, '2026-w02');

  const w3 = parsePlan(makePlanMarkdown({
    schema_version: 1,
    week_id: '2026-w03',
    tasks: [makeSampleTask({ id: 'w03-t01', review_due: '2027-01-03' })]
  }));
  assert.equal(w3.ok, true);
  assert.equal(w3.plan.week_id, '2026-w03');
});

test('PS1 parsePlan: trims fields and validates leap-year ISO calendar dates', () => {
  const md = makePlanMarkdown({
    schema_version: 1,
    week_id: '  2026-w01  ',
    tasks: [
      makeSampleTask({
        id: '  w01-t01  ',
        title: '  Trimmed Title  ',
        owner: '  Alice  ',
        reviewer: '  Bob  ',
        review_due: ' 2024-02-29 ',
        description: '  Leap day review  ',
        acceptance: ['  Criterion 1  ']
      })
    ]
  });
  const res = parsePlan(md);
  assert.equal(res.ok, true);
  assert.equal(res.plan.week_id, '2026-w01');
  assert.equal(res.plan.tasks[0].id, 'w01-t01');
  assert.equal(res.plan.tasks[0].owner, 'Alice');
  assert.equal(res.plan.tasks[0].review_due, '2024-02-29');
  assert.deepEqual(res.plan.tasks[0].acceptance, ['Criterion 1']);

  assert.equal(isValidIsoCalendarDate('2024-02-29'), true);
  assert.equal(isValidIsoCalendarDate('2026-02-29'), false);
  assert.equal(isValidIsoCalendarDate('2026-02-30'), false);
  assert.equal(isValidIsoCalendarDate('2026-13-01'), false);
  assert.equal(isValidIsoCalendarDate('20-12-2026'), false);
});

test('PS1 parsePlan: rejects missing, unclosed, multiple fences, and oversized inputs', () => {
  assert.equal(parsePlan('').ok, false);
  assert.equal(parsePlan('# No plan block\n```json\n{}\n```').errors[0].field, 'fence');
  assert.equal(parsePlan('# Unclosed\n```frontier-plan\n{"schema_version":1}').errors[0].field, 'fence');

  const twoBlocks = `${makePlanMarkdown({ schema_version: 1, week_id: '2026-w01', tasks: [makeSampleTask()] })}\n${makePlanMarkdown({ schema_version: 1, week_id: '2026-w01', tasks: [makeSampleTask()] })}`;
  const multiRes = parsePlan(twoBlocks);
  assert.equal(multiRes.ok, false);
  assert.equal(multiRes.errors[0].field, 'fence');

  const bigMd = 'a'.repeat(PLAN_LIMITS.MAX_MARKDOWN_BYTES + 10);
  const bigRes = parsePlan(bigMd);
  assert.equal(bigRes.ok, false);
  assert.equal(bigRes.errors[0].field, 'markdown');
});

test('PS1 parsePlan: rejects invalid JSON and duplicate JSON keys with field paths', () => {
  const badSyntax = wrapPlan('{"schema_version": 1, "week_id": "2026-w01",}');
  const syntaxRes = parsePlan(badSyntax);
  assert.equal(syntaxRes.ok, false);
  assert.equal(syntaxRes.errors[0].field, 'json');

  const dupKeysRaw = `{
    "schema_version": 1,
    "week_id": "2026-w01",
    "week_id": "2026-w02",
    "tasks": [
      {
        "id": "w01-t01",
        "title": "First",
        "title": "Second",
        "owner": "Alice",
        "reviewer": "Bob",
        "review_due": "2026-12-20",
        "description": "Desc",
        "acceptance": ["Done"]
      }
    ]
  }`;
  const dupRes = parsePlan(wrapPlan(dupKeysRaw));
  assert.equal(dupRes.ok, false);
  assert.ok(dupRes.errors.some(e => e.field === 'week_id' && /Duplicate JSON key/i.test(e.message)));
  assert.ok(dupRes.errors.some(e => e.field === 'tasks[0].title' && /Duplicate JSON key/i.test(e.message)));
});

test('PS1 parsePlan: rejects unexpected fields, bad schema/dates, duplicate task IDs, missing fields, and self-review', () => {
  const invalidPlan = {
    schema_version: 2,
    week_id: 'bad-week',
    extra_top: true,
    tasks: [
      {
        id: 'w01-t01',
        title: 'Task 1',
        owner: 'Alice',
        reviewer: 'alice',
        review_due: '2026-02-30',
        description: '   ',
        acceptance: [],
        unexpected_field: 'nope'
      },
      {
        id: 'w01-t01',
        title: 'Duplicate ID Task',
        owner: 'Alice',
        // missing reviewer
        review_due: '2026-12-20',
        description: 'Desc',
        acceptance: ['']
      }
    ]
  };
  const res = parsePlan(makePlanMarkdown(invalidPlan));
  assert.equal(res.ok, false);
  const fields = res.errors.map(e => e.field);
  assert.ok(fields.includes('schema_version'));
  assert.ok(fields.includes('week_id'));
  assert.ok(fields.includes('extra_top'));
  assert.ok(fields.includes('tasks[0].unexpected_field'));
  assert.ok(fields.includes('tasks[0].reviewer'));
  assert.ok(fields.includes('tasks[0].review_due'));
  assert.ok(fields.includes('tasks[0].description'));
  assert.ok(fields.includes('tasks[0].acceptance'));
  assert.ok(fields.includes('tasks[1].id'));
  assert.ok(fields.includes('tasks[1].reviewer'));
  assert.ok(fields.includes('tasks[1].acceptance[0]'));
});

test('PS1 resolvePlanIdentities: exact matching, unknown/ambiguous/inactive members, and resolved self-review', () => {
  const members = [
    { id: 1, name: 'Kartikay', handle: 'kartikay', is_allowed: 1 },
    { id: 2, name: 'Dheeraj', handle: 'dheeraj_dev', is_allowed: 1 },
    { id: 3, name: 'Drashti', handle: 'drashti', is_allowed: 1 },
    { id: 4, name: 'Alex', handle: 'alex_fe', is_allowed: 1 },
    { id: 5, name: 'Alex', handle: 'alex_be', is_allowed: 1 },
    { id: 6, name: 'Inactive User', handle: 'inactive_u', is_allowed: 0 }
  ];

  // Valid exact match (by name or handle)
  const validParsed = parsePlan(makePlanMarkdown({
    schema_version: 1,
    week_id: '2026-w01',
    tasks: [makeSampleTask({ owner: 'Dheeraj', reviewer: 'drashti' })]
  }));
  assert.equal(validParsed.ok, true);
  const okRes = resolvePlanIdentities(validParsed.plan, members);
  assert.equal(okRes.ok, true);
  assert.equal(okRes.tasks[0].owner_id, 2);
  assert.equal(okRes.tasks[0].reviewer_id, 3);

  // Fuzzy match rejected + ambiguous + inactive + same-person name/handle self-review
  const badParsed = parsePlan(makePlanMarkdown({
    schema_version: 1,
    week_id: '2026-w01',
    tasks: [
      makeSampleTask({ id: 't1', owner: 'Dheera', reviewer: 'Alex' }),
      makeSampleTask({ id: 't2', owner: 'Inactive User', reviewer: 'Kartikay' }),
      makeSampleTask({ id: 't3', owner: 'Dheeraj', reviewer: 'dheeraj_dev' })
    ]
  }));
  assert.equal(badParsed.ok, true);
  const badRes = resolvePlanIdentities(badParsed.plan, members);
  assert.equal(badRes.ok, false);
  assert.ok(badRes.errors.some(e => e.field === 'tasks[0].owner' && /Unknown member/i.test(e.message)));
  assert.ok(badRes.errors.some(e => e.field === 'tasks[0].reviewer' && /Ambiguous member/i.test(e.message)));
  assert.ok(badRes.errors.some(e => e.field === 'tasks[1].owner' && /inactive/i.test(e.message)));
  assert.ok(badRes.errors.some(e => e.field === 'tasks[2].reviewer' && /same active member/i.test(e.message)));
});

// Helper for testing currently implemented review & completion-bypass API paths on main
function createD1Shim(db) {
  const makeBound = (sql, params) => ({
    sql,
    params,
    async first() {
      const row = db.prepare(sql).get(...params);
      return row === undefined ? null : row;
    },
    async all() {
      return { results: db.prepare(sql).all(...params) };
    },
    async run() {
      const info = db.prepare(sql).run(...params);
      return { success: true, meta: { last_row_id: Number(info.lastInsertRowid || 0), changes: Number(info.changes || 0) } };
    }
  });
  return {
    prepare(sql) {
      const u = makeBound(sql, []);
      return { bind: (...p) => makeBound(sql, p), first: u.first, all: u.all, run: u.run };
    },
    async batch(stmts) {
      const out = [];
      db.exec('BEGIN');
      try {
        for (const s of stmts) {
          const info = db.prepare(s.sql).run(...(s.params || []));
          out.push({ success: true, meta: { last_row_id: Number(info.lastInsertRowid || 0), changes: Number(info.changes || 0) } });
        }
        db.exec('COMMIT');
        return out;
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { }
        throw err;
      }
    }
  };
}

test('PS1 existing API review & completion-bypass guards (non-host bypass blocked, request changes -> IN_PROGRESS, peer approvals -> COMPLETED)', async () => {
  const db = new DatabaseSync(':memory:');
  const env = {
    DB: createD1Shim(db),
    HOST_HANDLE: 'host',
    HOST_NAME: 'Team Host',
    OAUTH_STATE_SECRET: 'test-oauth-secret-synthetic',
    VOTING_SECRET: 'test-voting-secret-synthetic'
  };

  const call = async (path, { method = 'GET', body = null, cookie = '' } = {}) => {
    const headers = new Headers();
    if (body !== null) headers.set('Content-Type', 'application/json');
    if (cookie) headers.set('Cookie', cookie);
    const req = new Request(`http://127.0.0.1:8787${path}`, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined
    });
    const res = await onRequest({ request: req, env });
    return { res, json: await res.json().catch(() => null) };
  };
  const cookieOf = (res) => (res.headers.get('set-cookie') || '').match(/frontier_session=[^;]+/)?.[0] || '';

  const hostLogin = await call('/api/auth/login-as', { method: 'POST', body: { member_id: 1 } });
  const hostCookie = cookieOf(hostLogin.res);

  const ownerRes = await call('/api/members', {
    method: 'POST',
    cookie: hostCookie,
    body: { handle: 'owner_syn', name: 'Owner Synthetic', email: 'owner@syn.local', role: 'Engineer', team_track: 'frontend' }
  });
  const revRes = await call('/api/members', {
    method: 'POST',
    cookie: hostCookie,
    body: { handle: 'rev_syn', name: 'Reviewer Synthetic', email: 'rev@syn.local', role: 'Engineer', team_track: 'backend' }
  });
  const ownerId = ownerRes.json.id;
  const revId = revRes.json.id;

  const ownerCookie = cookieOf((await call('/api/auth/login-as', { method: 'POST', body: { member_id: ownerId } })).res);
  const revCookie = cookieOf((await call('/api/auth/login-as', { method: 'POST', body: { member_id: revId } })).res);

  const created = await call('/api/tasks', {
    method: 'POST',
    cookie: hostCookie,
    body: { title: 'PS1 Review Flow Card', track: 'frontend', assignee_id: ownerId, deadline: '2026-12-20' }
  });
  assert.equal(created.res.status, 201);
  const taskId = created.json.taskId;

  // Non-host cannot bypass REVIEW to COMPLETED
  const bypass = await call(`/api/tasks/${taskId}`, {
    method: 'PATCH',
    cookie: ownerCookie,
    body: { status: 'COMPLETED', deliverable_url: 'https://github.com/example/pr/10', version: 1 }
  });
  assert.equal(bypass.res.status, 403);

  // Non-host cannot bypass task creation via AI execute
  const aiBypass = await call('/api/ai/execute', {
    method: 'POST',
    cookie: ownerCookie,
    body: { action: 'CREATE_TASK', payload: { title: 'Bypass Card' } }
  });
  assert.equal(aiBypass.res.status, 403);

  // Owner submits to REVIEW (version 1 -> 2)
  const submit1 = await call(`/api/tasks/${taskId}`, {
    method: 'PATCH',
    cookie: ownerCookie,
    body: { status: 'REVIEW', deliverable_url: 'https://github.com/example/pr/10', deliverable_notes: 'First draft', version: 1 }
  });
  assert.equal(submit1.res.status, 200);
  const ticket1 = submit1.json.verificationTicketId;
  assert.ok(ticket1);

  // Self-verification blocked
  const selfVerify = await call(`/api/tickets/${ticket1}/review`, {
    method: 'POST',
    cookie: ownerCookie,
    body: { decision: 'APPROVED', feedback: 'Self approve' }
  });
  assert.equal(selfVerify.res.status, 403);

  // Reviewer requests changes -> task returns to IN_PROGRESS (version 2 -> 3)
  const reqChanges = await call(`/api/tickets/${ticket1}/review`, {
    method: 'POST',
    cookie: revCookie,
    body: { decision: 'CHANGES_REQUESTED', feedback: 'Please add test evidence' }
  });
  assert.equal(reqChanges.res.status, 200);
  assert.equal(reqChanges.json.taskCompleted, false);

  const afterChanges = await call('/api/tasks', { cookie: ownerCookie });
  const cardAfterChanges = afterChanges.json.tasks.find(t => t.id === taskId);
  assert.equal(cardAfterChanges.status, 'IN_PROGRESS');

  // Owner resubmits to REVIEW (version 3 -> 4) -> 2 peers approve -> COMPLETED
  const submit2 = await call(`/api/tasks/${taskId}`, {
    method: 'PATCH',
    cookie: ownerCookie,
    body: { status: 'REVIEW', deliverable_url: 'https://github.com/example/pr/11', deliverable_notes: 'Updated with tests', version: cardAfterChanges.version }
  });
  assert.equal(submit2.res.status, 200);
  const ticket2 = submit2.json.verificationTicketId;
  assert.ok(ticket2 && ticket2 !== ticket1);

  const approve1 = await call(`/api/tickets/${ticket2}/review`, {
    method: 'POST',
    cookie: revCookie,
    body: { decision: 'APPROVED', feedback: 'Checked updated PR' }
  });
  assert.equal(approve1.res.status, 200);
  assert.equal(approve1.json.taskCompleted, false);

  const approve2 = await call(`/api/tickets/${ticket2}/review`, {
    method: 'POST',
    cookie: hostCookie,
    body: { decision: 'APPROVED', feedback: 'Verified' }
  });
  assert.equal(approve2.res.status, 200);
  assert.equal(approve2.json.taskCompleted, true);
});
