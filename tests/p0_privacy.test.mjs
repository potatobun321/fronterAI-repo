import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { onRequest } from '../functions/api/[[catchall]].js';

function createD1Shim(db) {
  const makeBound = (sql, params) => ({
    sql,
    params,
    async first() {
      const stmt = db.prepare(sql);
      const row = stmt.get(...params);
      return row === undefined ? null : row;
    },
    async all() {
      const stmt = db.prepare(sql);
      return { results: stmt.all(...params) };
    },
    async run() {
      const stmt = db.prepare(sql);
      const info = stmt.run(...params);
      return {
        success: true,
        meta: {
          last_row_id: Number(info.lastInsertRowid || 0),
          changes: Number(info.changes || 0)
        }
      };
    }
  });

  return {
    prepare(sql) {
      const unbound = makeBound(sql, []);
      return {
        bind(...params) {
          return makeBound(sql, params);
        },
        first: unbound.first,
        all: unbound.all,
        run: unbound.run
      };
    },
    async batch(statements) {
      const results = [];
      db.exec('BEGIN');
      try {
        for (const s of statements) {
          const stmt = db.prepare(s.sql);
          const info = stmt.run(...(s.params || []));
          results.push({
            success: true,
            meta: {
              last_row_id: Number(info.lastInsertRowid || 0),
              changes: Number(info.changes || 0)
            }
          });
        }
        db.exec('COMMIT');
        return results;
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { }
        throw err;
      }
    }
  };
}

function makeEnv(db) {
  return {
    DB: createD1Shim(db),
    HOST_HANDLE: 'host',
    HOST_NAME: 'Team Host',
    OAUTH_STATE_SECRET: 'test-oauth-secret-synthetic',
    VOTING_SECRET: 'test-voting-secret-synthetic'
  };
}

async function callApi(env, path, { method = 'GET', body = null, cookie = '', origin = 'http://127.0.0.1:8787' } = {}) {
  const headers = new Headers();
  if (body !== null) headers.set('Content-Type', 'application/json');
  if (cookie) headers.set('Cookie', cookie);
  const req = new Request(`${origin}${path}`, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined
  });
  const res = await onRequest({ request: req, env });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { }
  return { res, json, text };
}

function extractSessionCookie(res) {
  const setCookie = res.headers.get('set-cookie') || '';
  const m = setCookie.match(/frontier_session=[^;]+/);
  return m ? m[0] : '';
}

test('PS0: Private endpoints, role checks, anonymous feedback identity reduction, and query-param isolation', async (t) => {
  const db = new DatabaseSync(':memory:');
  const env = makeEnv(db);

  // Seed initial host via first call & create synthetic accounts
  const localMembersRes = await callApi(env, '/api/members');
  assert.equal(localMembersRes.res.status, 200);
  assert.ok(Array.isArray(localMembersRes.json.members));
  const host = localMembersRes.json.members.find(m => m.is_host === 1);
  assert.ok(host, 'Seeded host must exist');
  for (const m of localMembersRes.json.members) {
    assert.equal(Object.hasOwn(m, 'github_numeric_id'), false, 'Local quick-login roster must not expose github_numeric_id');
    assert.equal(Object.hasOwn(m, 'email'), false, 'Local quick-login roster must not expose email');
    assert.equal(Object.hasOwn(m, 'google_sub'), false, 'Local quick-login roster must not expose google_sub');
  }

  // Non-local unauthenticated /api/members must be 401
  const remoteMembersRes = await callApi(env, '/api/members', { origin: 'https://xenon.example.com' });
  assert.equal(remoteMembersRes.res.status, 401);
  assert.equal(remoteMembersRes.json.members, undefined);

  // Log in as host
  const hostLogin = await callApi(env, '/api/auth/login-as', { method: 'POST', body: { member_id: host.id } });
  assert.equal(hostLogin.res.status, 200);
  const hostCookie = extractSessionCookie(hostLogin.res);
  assert.ok(hostCookie);

  // Create synthetic participants A, B, C and a pending applicant
  const createMember = async (handle, name, email, track) => {
    const r = await callApi(env, '/api/members', {
      method: 'POST',
      cookie: hostCookie,
      body: { handle, name, email, role: 'Engineer', team_track: track }
    });
    assert.equal(r.res.status, 201);
    return r.json.id;
  };
  const partAId = await createMember('alice_syn', 'Alice Synthetic', 'alice@synthetic.local', 'frontend');
  const partBId = await createMember('bob_syn', 'Bob Synthetic', 'bob@synthetic.local', 'backend');
  const partCId = await createMember('carol_syn', 'Carol Synthetic', 'carol@synthetic.local', 'frontend');

  await callApi(env, '/api/auth/apply', {
    method: 'POST',
    body: { name: 'Pending User', email: 'pending@synthetic.local', role: 'Contributor', team_track: 'backend' }
  });

  const loginMember = async (memberId) => {
    const r = await callApi(env, '/api/auth/login-as', { method: 'POST', body: { member_id: memberId } });
    assert.equal(r.res.status, 200);
    return extractSessionCookie(r.res);
  };
  const partACookie = await loginMember(partAId);
  const partBCookie = await loginMember(partBId);
  const partCCookie = await loginMember(partCId);

  // Create synthetic task and calendar event as host
  const taskCreate = await callApi(env, '/api/tasks', {
    method: 'POST',
    cookie: hostCookie,
    body: { title: 'Synthetic Task A', description: 'Neutral test card', track: 'frontend', assignee_id: partAId, deadline: '2026-12-20' }
  });
  assert.equal(taskCreate.res.status, 201);

  const calCreate = await callApi(env, '/api/calendar', {
    method: 'POST',
    cookie: hostCookie,
    body: { title: 'Backend Only Sync', event_type: 'MEETING', event_date: '2026-12-18', time_label: '10:00 IST', target_audience: 'BACKEND' }
  });
  assert.equal(calCreate.res.status, 201);

  await t.test('unauthenticated callers receive 401/403 and no team data on private routes', async () => {
    const endpoints401 = [
      ['/api/tasks', 'tasks'],
      ['/api/calendar', 'events'],
      ['/api/calendar/events', 'events'],
      ['/api/tasklets', 'tasklets'],
      ['/api/dashboard/stats', 'tasksStats'],
      ['/api/dashboard/personal', 'user'],
      ['/api/meetings/slots', 'slots'],
      ['/api/tickets', 'tickets'],
      ['/api/voting/current', 'candidates'],
      ['/api/ai/threads', 'threads']
    ];
    for (const [ep, forbiddenKey] of endpoints401) {
      const { res, json } = await callApi(env, ep);
      assert.equal(res.status, 401, `Expected 401 for unauthenticated ${ep}`);
      assert.equal(json[forbiddenKey], undefined, `Unexpected data key ${forbiddenKey} on 401 for ${ep}`);
    }

    for (const hostEp of ['/api/members/pending', '/api/audit', '/api/audit/verify']) {
      const { res } = await callApi(env, hostEp);
      assert.equal(res.status, 403, `Expected 403 for unauthenticated ${hostEp}`);
    }

    const drUnauth = await callApi(env, '/api/disaster-recovery/export', { method: 'POST' });
    assert.equal(drUnauth.res.status, 401);
  });

  await t.test('participant session can read permitted endpoints and is denied host-only endpoints', async () => {
    const tasksRes = await callApi(env, '/api/tasks', { cookie: partACookie });
    assert.equal(tasksRes.res.status, 200);
    assert.equal(tasksRes.json.tasks.length, 1);
    assert.equal(tasksRes.json.tasks[0].title, 'Synthetic Task A');

    const statsRes = await callApi(env, '/api/dashboard/stats', { cookie: partACookie });
    assert.equal(statsRes.res.status, 200);
    assert.ok(Array.isArray(statsRes.json.tasksStats));
    assert.ok(Array.isArray(statsRes.json.taskletsStats));

    const personalRes = await callApi(env, '/api/dashboard/personal', { cookie: partACookie });
    assert.equal(personalRes.res.status, 200);
    assert.equal(personalRes.json.user.id, partAId);
    assert.equal(personalRes.json.tasks.length, 1);

    const slotsRes = await callApi(env, '/api/meetings/slots', { cookie: partACookie });
    assert.equal(slotsRes.res.status, 200);
    assert.equal(slotsRes.json.slots.length, 6);
    assert.equal(slotsRes.json.slots.some(s => s.raw_url !== undefined), false);

    for (const hostEp of ['/api/members/pending', '/api/audit', '/api/audit/verify']) {
      const r = await callApi(env, hostEp, { cookie: partACookie });
      assert.equal(r.res.status, 403, `Expected 403 for participant on ${hostEp}`);
    }
    const drPart = await callApi(env, '/api/disaster-recovery/export', { method: 'POST', cookie: partACookie });
    assert.equal(drPart.res.status, 403);
  });

  await t.test('host session can access host-only routes and assert returned fields', async () => {
    const pendRes = await callApi(env, '/api/members/pending', { cookie: hostCookie });
    assert.equal(pendRes.res.status, 200);
    assert.equal(pendRes.json.pending.length, 1);
    assert.equal(pendRes.json.pending[0].email, 'pending@synthetic.local');

    const auditRes = await callApi(env, '/api/audit', { cookie: hostCookie });
    assert.equal(auditRes.res.status, 200);
    assert.ok(Array.isArray(auditRes.json.events) && auditRes.json.events.length > 0);

    const verifyRes = await callApi(env, '/api/audit/verify', { cookie: hostCookie });
    assert.equal(verifyRes.res.status, 200);
    assert.equal(verifyRes.json.valid, true);

    const drHost = await callApi(env, '/api/disaster-recovery/export', { method: 'POST', cookie: hostCookie });
    assert.equal(drHost.res.status, 200);
    assert.ok(Array.isArray(drHost.json.snapshot.tables.members));
  });

  await t.test('anonymous feedback omits sender_id and direct sender identity for recipient while preserving sender & host functions', async () => {
    // Participant A sends anonymous feedback to Participant B
    const sendRes = await callApi(env, '/api/tasklets', {
      method: 'POST',
      cookie: partACookie,
      body: {
        receiver_id: partBId,
        title: 'Synthetic Anonymous Feedback',
        description: 'Helpful PR notes',
        type: 'FEEDBACK',
        category: 'CONSTRUCTIVE',
        is_anonymous: true
      }
    });
    assert.equal(sendRes.res.status, 201);
    const fbId = sendRes.json.id;

    // Recipient B view: no sender_id, masked sender_name & sender_handle
    const bView = await callApi(env, '/api/tasklets?type=FEEDBACK', { cookie: partBCookie });
    assert.equal(bView.res.status, 200);
    const bItem = bView.json.tasklets.find(x => x.id === fbId);
    assert.ok(bItem, 'Recipient B must receive the feedback item');
    assert.equal(Object.hasOwn(bItem, 'sender_id'), false, 'Recipient must NOT receive sender_id key');
    assert.equal(bItem.sender_id, undefined);
    assert.equal(bItem.sender_name, 'Anonymous Teammate');
    assert.equal(bItem.sender_handle, 'anonymous');
    assert.equal(bItem.receiver_id, partBId);
    assert.equal(bItem.is_anonymous, 1);

    // Legitimate sender A view: preserves own sender_id, sender_name, sender_handle
    const aView = await callApi(env, '/api/tasklets?type=FEEDBACK', { cookie: partACookie });
    assert.equal(aView.res.status, 200);
    const aItem = aView.json.tasklets.find(x => x.id === fbId);
    assert.ok(aItem, 'Sender A must still see their sent feedback');
    assert.equal(aItem.sender_id, partAId);
    assert.equal(aItem.sender_name, 'Alice Synthetic');
    assert.equal(aItem.sender_handle, 'alice_syn');

    // Participant C cannot read A->B tasklets via query parameter tampering
    const cTamper = await callApi(
      env,
      `/api/tasklets?member_id=${partBId}&sender_id=${partAId}&receiver_id=${partBId}`,
      { cookie: partCCookie }
    );
    assert.equal(cTamper.res.status, 200);
    assert.equal(cTamper.json.tasklets.length, 0, 'Participant C must not read A->B tasklets via query params');

    // Host cannot see A->B private tasklet in /api/tasklets, even with ?member_id=
    const hostView = await callApi(env, `/api/tasklets?member_id=${partBId}`, { cookie: hostCookie });
    assert.equal(hostView.res.status, 200);
    assert.equal(hostView.json.tasklets.some(x => x.id === fbId), false);

    // Intended host functions remain intact (e.g., host can mark/delete tasklet if needed)
    const hostPatch = await callApi(env, `/api/tasklets/${fbId}`, {
      method: 'PATCH',
      cookie: hostCookie,
      body: { status: 'DONE' }
    });
    assert.equal(hostPatch.res.status, 200);

    // Anonymous feedback sent to Host also masks sender_id on Host's recipient view
    const toHostRes = await callApi(env, '/api/tasklets', {
      method: 'POST',
      cookie: partACookie,
      body: {
        receiver_id: host.id,
        title: 'Anonymous Feedback to Host',
        description: 'Synthetic host feedback',
        type: 'FEEDBACK',
        is_anonymous: true
      }
    });
    assert.equal(toHostRes.res.status, 201);
    const hostInbox = await callApi(env, '/api/tasklets', { cookie: hostCookie });
    const hostFb = hostInbox.json.tasklets.find(x => x.id === toHostRes.json.id);
    assert.ok(hostFb);
    assert.equal(Object.hasOwn(hostFb, 'sender_id'), false);
    assert.equal(hostFb.sender_name, 'Anonymous Teammate');
    assert.equal(hostFb.sender_handle, 'anonymous');
  });
});
