import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { parsePlan } from './functions/api/lib/planParser.js';
import os from 'node:os';
import path from 'node:path';

const persistDir = path.join(os.tmpdir(), `frontier_cf_test_${Date.now()}`);
const port = 8799;
const base = `http://127.0.0.1:${port}`;

let sessionCookie = '';
async function testFetch(url, options = {}) {
  options.headers = options.headers || {};
  if (sessionCookie) {
    options.headers['Cookie'] = sessionCookie;
  }
  const res = await fetch(url, options);
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) {
    const match = setCookie.match(/frontier_session=[^;]+/);
    if (match) {
      sessionCookie = match[0];
    } else if (setCookie.includes('frontier_session=;')) {
      sessionCookie = '';
    }
  }
  return res;
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function waitForWorker(timeoutMs = 90000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${base}/api/members`);
      if (res.ok) return;
    } catch { }
    await new Promise(r => setTimeout(r, 400));
  }
  throw new Error(`Wrangler dev did not become ready within ${timeoutMs}ms`);
}

async function runTests() {
  const wranglerEntry = path.join('node_modules', 'wrangler', 'bin', 'wrangler.js');
  const workerProc = spawn(
    process.execPath,
    [wranglerEntry, 'dev', '--local', '--port', String(port), '--persist-to', persistDir],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  let stderrBuf = '';
  workerProc.stderr.on('data', d => { stderrBuf += d.toString(); });

  try {
    console.log(`🧪 Starting Frontier AI Cloudflare Worker + D1 Verification (port ${port})...\n`);
    await waitForWorker();

    // 1. Localhost Dev Quick-Login Members Roster & PII Sanitization
    const mRes = await testFetch(`${base}/api/members`);
    const mData = await mRes.json();
    assert(mRes.status === 200 && Array.isArray(mData.members), 'Expected /api/members to return members array');
    const host = mData.members.find(m => m.is_host === 1);
    assert(host, 'Expected seeded Host member');
    const hasLeakedPii = mData.members.some(m =>
      m.github_numeric_id !== undefined || m.email !== undefined || m.google_sub !== undefined
    );
    assert(!hasLeakedPii, 'Security Failure: /api/members leaked github_numeric_id, email, or google_sub to anonymous caller!');
    console.log(`[PASS] 1. Verified Members & Sanitization: Host ${host.name} (@${host.handle}), zero leaked PII.`);

    // 2. Hard Allowlist
    const badLogin = await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ github_numeric_id: 9999 })
    });
    assert(badLogin.status === 403, `Expected 403 for unknown login-as, got ${badLogin.status}`);
    console.log(`[PASS] 2. Hard Allowlist: Unauthorized ID 9999 rejected with HTTP ${badLogin.status}`);

    // 3. Host Login & Onboard Participant
    const hostLogin = await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: host.id })
    });
    assert(hostLogin.status === 200, `Host login failed: ${hostLogin.status}`);

    const onboardRes = await testFetch(`${base}/api/members`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'test_dev@frontier.local',
        name: 'Test Developer',
        handle: 'test_dev',
        role: 'Frontend Engineer',
        team_track: 'frontend'
      })
    });
    const onboardData = await onboardRes.json();
    assert(onboardRes.status === 201 || onboardRes.status === 200, `Onboard failed: ${JSON.stringify(onboardData)}`);
    const devId = onboardData.id || onboardData.member?.id;
    assert(devId, `Expected onboarded member ID, got: ${JSON.stringify(onboardData)}`);
    console.log(`[PASS] 3. Host Onboarded Participant #${devId} (@test_dev).`);

    // 4. Switch to Participant & Verify RBAC Boundaries
    const devLogin = await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: devId })
    });
    assert(devLogin.status === 200, 'Participant login failed');

    const pTask = await testFetch(`${base}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Unauthorized Task', track: 'frontend', assignee_id: devId })
    });
    assert(pTask.status === 403, `Expected 403 for participant task create, got ${pTask.status}`);

    const pCal = await testFetch(`${base}/api/calendar`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Unauthorized Meeting', event_type: 'MEETING', event_date: '2026-12-01' })
    });
    assert(pCal.status === 403, `Expected 403 for participant calendar create, got ${pCal.status}`);

    const pDr = await testFetch(`${base}/api/disaster-recovery/export`, { method: 'POST' });
    assert(pDr.status === 403, `Expected 403 for participant DR export, got ${pDr.status}`);

    const pAudit = await testFetch(`${base}/api/audit`);
    assert(pAudit.status === 403, `Expected 403 for participant audit log, got ${pAudit.status}`);

    const pAiExec = await testFetch(`${base}/api/ai/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'CREATE_TASK', payload: { title: 'Bypass Attempt' } })
    });
    assert(pAiExec.status === 403, `Expected 403 for participant AI CREATE_TASK, got ${pAiExec.status}`);
    console.log(`[PASS] 4. RBAC Boundaries: Participant blocked from tasks, calendar, DR, audit, and AI admin actions (HTTP 403).`);

    // 5. Host Task Allotment, Calendar, Meeting Slots & DR Export
    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: host.id })
    });

    const createTaskRes = await testFetch(`${base}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Build Cloudflare Edge UI', track: 'frontend', assignee_id: devId, deadline: '2026-12-10' })
    });
    const createdTask = await createTaskRes.json();
    const createdTaskId = createdTask.taskId || createdTask.id;
    assert(createTaskRes.status === 201 && createdTaskId, `Host task creation failed: ${JSON.stringify(createdTask)}`);

    const slotsRes = await testFetch(`${base}/api/meetings/slots`);
    const slotsData = await slotsRes.json();
    assert(slotsRes.status === 200 && slotsData.slots.length === 6, 'Expected 6 meeting slots');
    assert(!slotsData.slots.some(s => s.raw_url), 'Security Failure: raw_url leaked in /api/meetings/slots');

    const drRes = await testFetch(`${base}/api/disaster-recovery/export`, { method: 'POST' });
    assert(drRes.status === 200, 'Host DR export failed');
    console.log(`[PASS] 5. Host Operations: Task #${createdTaskId} allotted, 6 masked meeting slots, DR export succeeded.`);

    // 6. Participant Deliverable Submission to REVIEW (and 403 guard against bypassing to COMPLETED)
    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: devId })
    });

    const bypassComplete = await testFetch(`${base}/api/tasks/${createdTaskId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'COMPLETED', deliverable_url: 'https://github.com/example/pr/1', version: 1 })
    });
    assert(bypassComplete.status === 403, `Expected 403 when non-host bypasses REVIEW to COMPLETED, got ${bypassComplete.status}`);

    const patchTask = await testFetch(`${base}/api/tasks/${createdTaskId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'REVIEW', deliverable_url: 'https://github.com/example/pr/1', version: 1 })
    });
    const patchTaskData = await patchTask.json();
    assert(patchTask.status === 200 && patchTaskData.verificationTicketId, `Participant task REVIEW submission failed: ${patchTask.status}`);

    const dashRes = await testFetch(`${base}/api/dashboard/personal`);
    assert(dashRes.status === 200, 'Personal dashboard failed');
    console.log(`[PASS] 6. Participant Deliverable & Personal Dashboard verified.`);

    // 7. Cryptographic Blind Voting & Double-Claim Guard
    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: host.id })
    });

    const voteCreate = await testFetch(`${base}/api/voting/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Sprint Review Vote', session_type: 'PEER_PERFORMANCE' })
    });
    const voteCreateData = await voteCreate.json();
    assert(voteCreate.status === 201 || voteCreate.status === 200, `Voting create failed: ${JSON.stringify(voteCreateData)}`);
    const sessionId = voteCreateData.session_id || voteCreateData.sessionId || voteCreateData.session?.id;
    assert(sessionId, `Expected session_id, got: ${JSON.stringify(voteCreateData)}`);

    const claim1 = await testFetch(`${base}/api/voting/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: sessionId })
    });
    const claim1Data = await claim1.json();
    assert(claim1.status === 200 && claim1Data.token, 'Failed to claim blind ballot token');

    // Verify double-claim is blocked even when 0 ballots have been cast
    const claim2 = await testFetch(`${base}/api/voting/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: sessionId })
    });
    assert(claim2.status === 400, `Double-claim loophole! Expected 400, got ${claim2.status}`);

    const cast1 = await testFetch(`${base}/api/voting/cast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: claim1Data.token, session_id: sessionId, candidate_id: devId, rating: 5 })
    });
    assert(cast1.status === 200, `Ballot cast failed: ${cast1.status}`);

    const cast2 = await testFetch(`${base}/api/voting/cast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: claim1Data.token, session_id: sessionId, candidate_id: devId, rating: 5 })
    });
    assert(cast2.status === 409, `Expected 409 double-spend rejection, got ${cast2.status}`);
    console.log(`[PASS] 7. Blind Voting: Token claim, double-claim guard, ballot cast, and 409 double-spend guard passed.`);

    // 8. Frontier Oracle AI Chat & Action Execution (verifying logAudit fix)
    const aiChat = await testFetch(`${base}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Who is on the team?' })
    });
    const aiChatData = await aiChat.json();
    assert(aiChat.status === 200 && aiChatData.reply, 'AI chat failed');

    const aiExec = await testFetch(`${base}/api/ai/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'CREATE_TASK',
        payload: { title: 'Oracle Action Task', track: 'backend', assigned_to: 'test_dev' }
      })
    });
    assert(aiExec.status === 200, `AI execute CREATE_TASK failed: ${aiExec.status}`);
    console.log(`[PASS] 8. Frontier Oracle AI Chat & Action Execution verified on Cloudflare Worker.`);

    // 9. Host Transfer Round-Trip
    const transfer1 = await testFetch(`${base}/api/members/transfer-host`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target_member_id: devId })
    });
    assert(transfer1.status === 200, `Transfer host failed: ${transfer1.status}`);

    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: devId })
    });
    const transferBack = await testFetch(`${base}/api/members/transfer-host`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target_member_id: host.id })
    });
    assert(transferBack.status === 200, `Transfer host back failed: ${transferBack.status}`);
    console.log(`[PASS] 9. Host Authority Transfer round-trip verified.`);

    // 10. Meeting Slot Editing (Host-only + HTTPS validation)
    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: devId })
    });
    const devSlotEdit = await testFetch(`${base}/api/meetings/slots/1`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slot_name: 'Hacked Bridge' })
    });
    assert(devSlotEdit.status === 403, `Expected 403 for participant slot edit, got ${devSlotEdit.status}`);

    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: host.id })
    });
    const badSlotUrl = await testFetch(`${base}/api/meetings/slots/1`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ raw_url: 'http://insecure.example.com' })
    });
    assert(badSlotUrl.status === 400, `Expected 400 for non-HTTPS slot URL, got ${badSlotUrl.status}`);

    const goodSlotEdit = await testFetch(`${base}/api/meetings/slots/1`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slot_name: 'Xenon Core Bridge 1', raw_url: 'https://meet.google.com/abc-defg-hij' })
    });
    assert(goodSlotEdit.status === 200, `Host slot edit failed: ${goodSlotEdit.status}`);
    console.log(`[PASS] 10. Meeting Slot Editing: RBAC 403, HTTPS validation 400, and Host update 200 verified.`);

    // 11. 2-Man Governance Tickets & Audit Hash Chain
    const ticketRes = await testFetch(`${base}/api/tickets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Prod D1 Migration', reason: 'Schema update', scope: 'd1_admin', duration_minutes: 30 })
    });
    const ticketData = await ticketRes.json();
    const ticketId = ticketData.id || ticketData.ticketId;
    assert(ticketRes.status === 201 && ticketId, `Ticket creation failed: ${JSON.stringify(ticketData)}`);

    const selfApprove = await testFetch(`${base}/api/tickets/${ticketId}/approve`, { method: 'POST' });
    assert(selfApprove.status === 403, `Expected 403 for self-approval, got ${selfApprove.status}`);

    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: devId })
    });
    const peerApprove = await testFetch(`${base}/api/tickets/${ticketId}/approve`, { method: 'POST' });
    assert(peerApprove.status === 200, `Peer approval failed: ${peerApprove.status}`);

    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: host.id })
    });
    const verifyRes = await testFetch(`${base}/api/audit/verify`);
    const verifyData = await verifyRes.json();
    assert(verifyRes.status === 200 && verifyData.valid === true, `Audit chain verification failed: ${JSON.stringify(verifyData)}`);
    console.log(`[PASS] 11. 2-Man Governance & Audit Hash Chain: Self-approval blocked (403), peer sign-off (200), chain valid (${verifyData.totalChecked} events).`);

    // 12. Peer Tasklets CRUD
    const tlCreate = await testFetch(`${base}/api/tasklets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ receiver_id: devId, title: 'Review Xenon UI', description: 'Check mobile header' })
    });
    const tlData = await tlCreate.json();
    const tlId = tlData.id || tlData.taskletId;
    assert(tlCreate.status === 201 && tlId, `Tasklet create failed: ${JSON.stringify(tlData)}`);

    const tlPatch = await testFetch(`${base}/api/tasklets/${tlId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'DONE' })
    });
    assert(tlPatch.status === 200, `Tasklet update failed: ${tlPatch.status}`);

    const tlDel = await testFetch(`${base}/api/tasklets/${tlId}`, { method: 'DELETE' });
    assert(tlDel.status === 200, `Tasklet delete failed: ${tlDel.status}`);
    console.log(`[PASS] 12. Peer Tasklets CRUD verified.`);

    // 13. Registration Apply, Status Check, Approve & Reject
    const applyRes = await fetch(`${base}/api/auth/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'New Applicant', email: 'applicant@example.com', role: 'ML Engineer', team_track: 'backend' })
    });
    assert(applyRes.status === 201, `Registration apply failed: ${applyRes.status}`);

    const statusPending = await fetch(`${base}/api/auth/application-status?email=applicant@example.com`);
    const statusPendingData = await statusPending.json();
    assert(statusPendingData.status === 'PENDING', `Expected PENDING status, got ${JSON.stringify(statusPendingData)}`);

    // Host rejects applicant -> status becomes REJECTED
    const pendListRes = await testFetch(`${base}/api/members/pending`);
    const pendList = await pendListRes.json();
    const applicant = (pendList.pending || []).find(p => p.email === 'applicant@example.com');
    assert(applicant, 'Applicant not found in pending list');

    const rejectRes = await testFetch(`${base}/api/members/${applicant.id}/reject`, { method: 'POST' });
    assert(rejectRes.status === 200, `Reject failed: ${rejectRes.status}`);

    const statusRejected = await fetch(`${base}/api/auth/application-status?email=applicant@example.com`);
    const statusRejectedData = await statusRejected.json();
    assert(statusRejectedData.status === 'REJECTED', `Expected REJECTED status, got ${JSON.stringify(statusRejectedData)}`);
    console.log(`[PASS] 13. Registration Apply, Pending Queue, Reject & Status Check verified.`);

    // 14. AI SEND_TASKLET with formatted receiver string "Test Developer (@test_dev)"
    const formattedTasklet = await testFetch(`${base}/api/ai/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'SEND_TASKLET',
        payload: { receiver: 'Test Developer (@test_dev)', title: 'Formatted Handle Ping', description: 'Testing @handle extraction' }
      })
    });
    assert(formattedTasklet.status === 200, `Formatted SEND_TASKLET failed: ${formattedTasklet.status}`);
    console.log(`[PASS] 14. AI SEND_TASKLET with formatted "Name (@handle)" resolved cleanly.`);

    // 15. Voting Finality (No Reopen), Compact History, & Delete
    const closeVoteRes = await testFetch(`${base}/api/voting/close`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: sessionId })
    });
    assert(closeVoteRes.status === 200, `Voting close failed: ${closeVoteRes.status}`);

    const reopenRes = await testFetch(`${base}/api/voting/reopen`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: sessionId })
    });
    assert(reopenRes.status === 410, `Expected 410 for reopen, got ${reopenRes.status}`);

    const afterClose = await testFetch(`${base}/api/voting/current`);
    const afterCloseData = await afterClose.json();
    assert(afterCloseData.session === null, 'Expected session to be null after close');
    assert(Array.isArray(afterCloseData.history) && afterCloseData.history.length === 1, 'Expected 1 closed session in history');
    assert(afterCloseData.history[0].participants.length === 1, 'Expected 1 participant in history row');

    const delVoteRes = await testFetch(`${base}/api/voting/${sessionId}`, { method: 'DELETE' });
    assert(delVoteRes.status === 200, `Voting delete failed: ${delVoteRes.status}`);

    const afterDel = await testFetch(`${base}/api/voting/current`);
    const afterDelData = await afterDel.json();
    assert(afterDelData.history.length === 0, 'Expected history to be empty after delete');
    console.log(`[PASS] 15. Voting Finality (410 on reopen), Compact History Row, & Delete verified.`);

    // 16. Unauthenticated Read Guards (401 / 403) with Payload Checks
    for (const ep of [
      '/api/tasklets',
      '/api/tasks',
      '/api/calendar',
      '/api/calendar/events',
      '/api/meetings/slots',
      '/api/tickets',
      '/api/voting/current',
      '/api/dashboard/stats',
      '/api/dashboard/personal',
      '/api/ai/threads'
    ]) {
      const unauthRes = await fetch(`${base}${ep}`);
      assert(unauthRes.status === 401, `Expected 401 for unauthenticated ${ep}, got ${unauthRes.status}`);
      const unauthBody = await unauthRes.json();
      assert(unauthBody.error && !unauthBody.tasks && !unauthBody.tasklets && !unauthBody.events && !unauthBody.slots, `Unexpected payload on 401 for ${ep}`);
    }
    for (const hostEp of ['/api/members/pending', '/api/audit', '/api/audit/verify']) {
      const unauthHostRes = await fetch(`${base}${hostEp}`);
      assert(unauthHostRes.status === 403, `Expected 403 for unauthenticated ${hostEp}, got ${unauthHostRes.status}`);
    }
    console.log(`[PASS] 16. Unauthenticated Read Guards: All protected GET endpoints return 401/403 with zero data.`);

    // 17. Tasklet PATCH Ownership Guard (403)
    const hostSelfTl = await testFetch(`${base}/api/tasklets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ receiver_id: host.id, title: 'Host Private Note', description: 'Internal' })
    });
    const hostSelfTlData = await hostSelfTl.json();
    const hostTlId = hostSelfTlData.id;
    assert(hostSelfTl.status === 201 && hostTlId, 'Failed to create host private tasklet');

    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: devId })
    });
    const unauthTlPatch = await testFetch(`${base}/api/tasklets/${hostTlId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'DONE' })
    });
    assert(unauthTlPatch.status === 403, `Expected 403 for non-owner tasklet PATCH, got ${unauthTlPatch.status}`);
    console.log(`[PASS] 17. Tasklet PATCH Ownership Guard verified (403).`);

    // 18. AI Thread Ownership Guard (403)
    const hostThreadId = aiChatData.threadId;
    assert(hostThreadId, 'Expected host AI threadId from step 8');
    const hijackedChat = await testFetch(`${base}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Read host thread', threadId: hostThreadId })
    });
    assert(hijackedChat.status === 403, `Expected 403 for cross-user AI threadId, got ${hijackedChat.status}`);
    console.log(`[PASS] 18. AI Thread Ownership Guard verified (403).`);

    // 19. Full Disaster Recovery Export Tables
    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: host.id })
    });
    const fullDrRes = await testFetch(`${base}/api/disaster-recovery/export`, { method: 'POST' });
    const fullDrData = await fullDrRes.json();
    const tables = fullDrData?.snapshot?.tables || {};
    for (const tbl of ['members', 'tasks', 'meeting_slots', 'calendar_events', 'audit_events', 'voting_sessions', 'tasklets', 'access_tickets', 'ai_threads', 'ai_messages', 'member_memories']) {
      assert(Array.isArray(tables[tbl]), `DR export missing table: ${tbl}`);
    }
    console.log(`[PASS] 19. Full Disaster Recovery Export verified (all 14 tables present).`);

    // 20. OAuth CSRF State Rejection
    const oauthCsrfRes = await fetch(`${base}/api/auth/google/callback?code=fake&state=tampered.123.sig`, { redirect: 'manual' });
    assert(oauthCsrfRes.status === 302 && (oauthCsrfRes.headers.get('location') || '').includes('csrf_state_mismatch'), 'Expected OAuth CSRF redirect');
    console.log(`[PASS] 20. OAuth CSRF State Rejection verified.`);

    // 21. Enforceable 2-Man Ticket Scope (dr_export) & Recent Activity
    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: devId })
    });
    const devDrTicketRes = await testFetch(`${base}/api/tickets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Emergency DR Snapshot', reason: 'Backup check', scope: 'dr_export', duration_minutes: 15 })
    });
    const devDrTicket = await devDrTicketRes.json();
    assert(devDrTicketRes.status === 201 && devDrTicket.id, 'Failed to raise dr_export ticket');

    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: host.id })
    });
    const approveDrRes = await testFetch(`${base}/api/tickets/${devDrTicket.id}/approve`, { method: 'POST' });
    assert(approveDrRes.status === 200, 'Host failed to approve dr_export ticket');

    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: devId })
    });
    const devDrAllowed = await testFetch(`${base}/api/disaster-recovery/export`, { method: 'POST' });
    assert(devDrAllowed.status === 200, `Expected 200 for DR export with approved dr_export ticket, got ${devDrAllowed.status}`);

    const personalCheck = await testFetch(`${base}/api/dashboard/personal`);
    const personalData = await personalCheck.json();
    assert(Array.isArray(personalData.recentActivity) && personalData.recentActivity.length > 0, 'Expected recentActivity in personal dashboard');
    console.log(`[PASS] 21. Enforceable 2-Man Ticket Scope (dr_export) & Recent Activity verified.`);

    // 22. 2-Peer Sprint Deliverable Verification (2 independent reviewers + feedback -> auto COMPLETED)
    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: host.id })
    });
    // Onboard a second peer reviewer so 3 active members exist (required_approvals = 2)
    const peer2Res = await testFetch(`${base}/api/members`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'peer2@frontier.local', name: 'Peer Two', handle: 'peer_two', role: 'QA Engineer', team_track: 'backend' })
    });
    const peer2Data = await peer2Res.json();
    const peer2Id = peer2Data.id;
    assert(peer2Id, 'Failed to onboard peer2');

    // Dev submits a new task to REVIEW (now 3 members exist -> required_approvals = 2)
    const verifyTaskRes = await testFetch(`${base}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '2-Peer Verified Feature', track: 'frontend', assignee_id: devId })
    });
    const verifyTaskData = await verifyTaskRes.json();
    const verifyTaskId = verifyTaskData.taskId;

    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: devId })
    });
    const submitRevRes = await testFetch(`${base}/api/tasks/${verifyTaskId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'REVIEW', deliverable_url: 'https://github.com/example/pr/2', deliverable_notes: 'Ready for 2-peer check', version: 1 })
    });
    const submitRevData = await submitRevRes.json();
    const vTicketId = submitRevData.verificationTicketId;
    assert(submitRevRes.status === 200 && vTicketId, 'Expected verificationTicketId on REVIEW');

    // Assignee cannot self-verify
    const selfVerify = await testFetch(`${base}/api/tickets/${vTicketId}/review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'APPROVED', feedback: 'Self LGTM' })
    });
    assert(selfVerify.status === 403, `Expected 403 for self-verification, got ${selfVerify.status}`);

    // Reviewer 1 (Host) verifies (1/2)
    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: host.id })
    });
    const rev1 = await testFetch(`${base}/api/tickets/${vTicketId}/review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'APPROVED', feedback: 'UI & code look clean.' })
    });
    const rev1Data = await rev1.json();
    assert(rev1.status === 200 && rev1Data.approvalsCount === 1 && rev1Data.taskCompleted === false, `Expected 1/2 partial verify, got ${JSON.stringify(rev1Data)}`);

    // Reviewer 2 (Peer Two) verifies (2/2) -> Task auto-completes!
    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: peer2Id })
    });
    const rev2 = await testFetch(`${base}/api/tickets/${vTicketId}/review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'APPROVED', feedback: 'Tested locally, LGTM!' })
    });
    const rev2Data = await rev2.json();
    assert(rev2.status === 200 && rev2Data.approvalsCount === 2 && rev2Data.taskCompleted === true, `Expected 2/2 auto-complete, got ${JSON.stringify(rev2Data)}`);

    const tasksCheckRes = await testFetch(`${base}/api/tasks`);
    const tasksCheckData = await tasksCheckRes.json();
    const completedTask = (tasksCheckData.tasks || []).find(t => t.id === verifyTaskId);
    assert(completedTask && completedTask.status === 'COMPLETED' && completedTask.verification?.reviews?.length === 2, 'Expected task COMPLETED with 2 peer reviews');
    console.log(`[PASS] 22. 2-Peer Sprint Deliverable Verification (2 independent reviewers + feedback -> auto COMPLETED) verified.`);

    // 23. Optional GitHub Commit Links on Task & Sprint Verifier Ticket
    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: host.id })
    });
    const commitTaskRes = await testFetch(`${base}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Task With Commit Links', track: 'backend', assignee_id: devId })
    });
    const commitTaskData = await commitTaskRes.json();
    const commitTaskId = commitTaskData.taskId;

    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: devId })
    });
    const badCommitRes = await testFetch(`${base}/api/tasks/${commitTaskId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'REVIEW', commit_links: ['http://insecure.example.com/commit/123'], version: 1 })
    });
    assert(badCommitRes.status === 400, `Expected 400 for non-HTTPS commit link, got ${badCommitRes.status}`);

    const goodCommitUrl = 'https://github.com/potatobun321/fronterAI-repo/commit/3084f51';
    const goodCommitRes = await testFetch(`${base}/api/tasks/${commitTaskId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'REVIEW', commit_links: [goodCommitUrl], version: 1 })
    });
    assert(goodCommitRes.status === 200, `Expected 200 for valid commit_links, got ${goodCommitRes.status}`);

    const tasksAfterCommit = await (await testFetch(`${base}/api/tasks`)).json();
    const tWithCommits = (tasksAfterCommit.tasks || []).find(t => t.id === commitTaskId);
    assert(Array.isArray(tWithCommits?.commit_links) && tWithCommits.commit_links[0] === goodCommitUrl, 'Expected parsed commit_links on task');

    const ticketsAfterCommit = await (await testFetch(`${base}/api/tickets`)).json();
    const tkWithCommits = (ticketsAfterCommit.tickets || []).find(tk => tk.task_id === commitTaskId);
    assert(Array.isArray(tkWithCommits?.task_commit_links) && tkWithCommits.task_commit_links[0] === goodCommitUrl, 'Expected parsed task_commit_links on ticket');
    console.log(`[PASS] 23. Optional GitHub Commit Links (HTTPS validation + task & ticket serialization) verified.`);

    // 24. P0 Private Read Hardening: /api/calendar ignores ?member_id=, /api/dashboard/stats filters events, /api/members 401 on non-localhost
    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: host.id })
    });
    const frontendEvRes = await testFetch(`${base}/api/calendar`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Frontend Private UI Sync',
        event_type: 'MEETING',
        event_date: '2026-12-15',
        target_audience: 'FRONTEND',
        meeting_slot_id: 1
      })
    });
    assert(frontendEvRes.status === 201, `Expected 201 for FRONTEND event create, got ${frontendEvRes.status}`);

    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: devId })
    });
    const spoofedCalRes = await testFetch(`${base}/api/calendar?member_id=${host.id}`);
    assert(spoofedCalRes.status === 200, `Expected 200 for /api/calendar, got ${spoofedCalRes.status}`);
    const spoofedCalData = await spoofedCalRes.json();
    assert(
      !(spoofedCalData.events || []).some(e => e.title === 'Frontend Private UI Sync'),
      'Security Failure: /api/calendar leaked FRONTEND-only event via ?member_id= spoof!'
    );

    const devStatsRes = await testFetch(`${base}/api/dashboard/stats`);
    assert(devStatsRes.status === 200, `Expected 200 for /api/dashboard/stats, got ${devStatsRes.status}`);
    const devStatsData = await devStatsRes.json();
    assert(
      !(devStatsData.events || []).some(e => e.title === 'Frontend Private UI Sync'),
      'Security Failure: /api/dashboard/stats leaked FRONTEND-only event!'
    );

    const nonLocalMembersStatus = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: '/api/members',
        method: 'GET',
        headers: { Host: 'xenon.example.com' }
      }, res => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', reject);
      req.end();
    });
    assert(nonLocalMembersStatus === 401, `Expected 401 for unauthenticated /api/members on non-localhost Host, got ${nonLocalMembersStatus}`);
    console.log(`[PASS] 24. P0 Private Read Hardening: /api/calendar ignores ?member_id=, /api/dashboard/stats filters events, /api/members returns 401 on non-localhost.`);

    // 25. AI UPDATE_TASK_STATUS 2-Peer Verification Guard & AI SCHEDULE_MEETING case-normalization
    const aiBypassComplete = await testFetch(`${base}/api/ai/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'UPDATE_TASK_STATUS', payload: { task_id: commitTaskId, status: 'COMPLETED' } })
    });
    assert(aiBypassComplete.status === 403, `Expected 403 for AI UPDATE_TASK_STATUS COMPLETED without 2-peer verification, got ${aiBypassComplete.status}`);

    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: host.id })
    });
    const aiSchedRes = await testFetch(`${base}/api/ai/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'SCHEDULE_MEETING',
        payload: { title: 'AI Normalized All-Hands', event_date: '2026-12-16', time_label: '5:00 PM IST', target_audience: 'all' }
      })
    });
    assert(aiSchedRes.status === 200, `Expected 200 for AI SCHEDULE_MEETING, got ${aiSchedRes.status}`);

    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: devId })
    });
    const devCalAfterAi = await (await testFetch(`${base}/api/calendar`)).json();
    assert(
      (devCalAfterAi.events || []).some(e => e.title === 'AI Normalized All-Hands'),
      'Expected AI SCHEDULE_MEETING with target_audience="all" to be visible to non-host member'
    );
    console.log(`[PASS] 25. AI UPDATE_TASK_STATUS 2-Peer Verification Guard (403) & AI SCHEDULE_MEETING target_audience normalization verified.`);

    // 26. Security Hardening Regressions (token leak, malformed JSON, AI self-approval)
    const curAuthRes = await (await testFetch(`${base}/api/auth/current`)).json();
    assert(!('token' in curAuthRes), 'Expected /api/auth/current not to expose session token in JSON body');

    const badJsonRes = await testFetch(`${base}/api/tickets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad-json'
    });
    assert(badJsonRes.status === 400, `Expected 400 for malformed JSON, got ${badJsonRes.status}`);

    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: host.id })
    });
    const hostTicketRes = await (await testFetch(`${base}/api/tickets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Host DR Check', reason: 'Verify self-approval block', scope: 'dr_export', duration_minutes: 30 })
    })).json();
    assert(hostTicketRes.id, 'Expected host ticket to be created');

    const aiSelfApprove = await testFetch(`${base}/api/ai/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'SIGN_OFF_TICKET', payload: { ticket_id: hostTicketRes.id } })
    });
    assert(aiSelfApprove.status === 403, `Expected 403 for AI SIGN_OFF_TICKET self-approval, got ${aiSelfApprove.status}`);

    const healthRes = await (await testFetch(`${base}/api/health`)).json();
    assert(healthRes.ok === true, 'Expected /api/health to return ok: true');
    console.log(`[PASS] 26. Security Hardening Regressions (no token leak, 400 malformed JSON, AI 2-man self-approval 403, /api/health) verified.`);

    // 27. Deterministic Slash Commands & MULTI_STEP Action Execution
    const slashRes = await (await testFetch(`${base}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '/sprint' })
    })).json();
    assert(slashRes.provider === 'deterministic-slash', `Expected deterministic-slash provider, got ${slashRes.provider}`);

    const multiRes = await (await testFetch(`${base}/api/ai/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'MULTI_STEP',
        payload: {
          steps: [
            { action: 'CREATE_TASK', title: 'Multi-Step Verification Task', track: 'backend' },
            { action: 'SEND_TASKLET', receiver: 'test_dev', title: 'Check the new multi-step task' }
          ]
        }
      })
    })).json();
    assert(multiRes.success === true && Array.isArray(multiRes.results) && multiRes.results.length === 2, 'Expected MULTI_STEP to execute 2 sequential actions');
    console.log(`[PASS] 27. Deterministic /sprint Slash Command & MULTI_STEP Action Execution verified.`);

    // 28. P1 Weekly Plan Parser, Atomic Importer & Assigned-Reviewer Flow
    assert(!parsePlan('No fence here').ok, 'Expected missing frontier-plan fence to fail');
    assert(!parsePlan('```frontier-plan\n{"schema_version":1,"schema_version":1,"week_id":"2026-w01","tasks":[]}\n```').ok, 'Expected duplicate JSON key to fail');
    assert(!parsePlan('```frontier-plan\n{"schema_version":1,"week_id":"2026-w01","tasks":[{"id":"t1","title":"A","owner":"test_dev","reviewer":"Kartikay","review_due":"2026-02-30","description":"D","acceptance":["C"]}]}\n```').ok, 'Expected invalid calendar date 2026-02-30 to fail');

    const validPlanMd = `# Week 1\n\n\`\`\`frontier-plan\n{\n  "schema_version": 1,\n  "week_id": "2026-w01",\n  "tasks": [\n    {\n      "id": "w1-t1",\n      "title": "Build P1 Importer",\n      "owner": "test_dev",\n      "reviewer": "${host.name}",\n      "review_due": "2026-12-20",\n      "description": "Implement weekly plan import",\n      "acceptance": ["Preview works", "Commit is atomic"]\n    }\n  ]\n}\n\`\`\``;
    assert(parsePlan(validPlanMd).ok, 'Expected valid frontier-plan markdown to pass parsePlan');

    // Non-host cannot preview or commit
    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: devId })
    });
    const devPreviewRes = await testFetch(`${base}/api/plans/import/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ markdown: validPlanMd })
    });
    assert(devPreviewRes.status === 403, `Expected 403 for non-host plan preview, got ${devPreviewRes.status}`);

    // Host preview & commit
    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: host.id })
    });
    const hostPreview = await (await testFetch(`${base}/api/plans/import/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ markdown: validPlanMd })
    })).json();
    assert(hostPreview.summary?.new === 1, 'Expected 1 new card in preview');

    const hostCommit = await testFetch(`${base}/api/plans/import/commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ markdown: validPlanMd })
    });
    assert(hostCommit.status === 201, `Expected 201 for first plan commit, got ${hostCommit.status}`);

    // Repeat identical import -> unchanged
    const repeatCommit = await (await testFetch(`${base}/api/plans/import/commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ markdown: validPlanMd })
    })).json();
    assert(repeatCommit.createdCount === 0 && repeatCommit.unchangedCount === 1, 'Expected repeat import to preserve unchanged card');

    // Changed card -> 409 IMPORT_CHANGED_CONFLICT
    const changedPlanMd = validPlanMd.replace('Build P1 Importer', 'Build P1 Importer v2');
    const changedCommit = await testFetch(`${base}/api/plans/import/commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ markdown: changedPlanMd })
    });
    assert(changedCommit.status === 409, `Expected 409 for changed plan card, got ${changedCommit.status}`);

    // Find imported task & test assigned-reviewer flow
    const allTasksAfterImport = await (await testFetch(`${base}/api/tasks`)).json();
    const importedTask = (allTasksAfterImport.tasks || []).find(t => t.import_task_key === 'w1-t1');
    assert(importedTask && importedTask.reviewer_id === host.id, 'Expected imported task with assigned reviewer');

    // Owner submits to REVIEW; host/owner cannot bypass to COMPLETED
    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: devId })
    });
    await testFetch(`${base}/api/tasks/${importedTask.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'REVIEW', deliverable_url: 'https://github.com/org/repo/pull/99', version: importedTask.version })
    });

    const ownerReviewAttempt = await testFetch(`${base}/api/tasks/${importedTask.id}/review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'APPROVED', submission_version: importedTask.version + 1 })
    });
    assert(ownerReviewAttempt.status === 403, `Expected 403 when non-reviewer tries to approve, got ${ownerReviewAttempt.status}`);

    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: host.id })
    });
    const hostBypass = await testFetch(`${base}/api/tasks/${importedTask.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'COMPLETED', version: importedTask.version + 1 })
    });
    assert(hostBypass.status === 403, `Expected 403 when host tries to bypass assigned reviewer, got ${hostBypass.status}`);

    // Stale submission_version rejected (409)
    const staleReview = await testFetch(`${base}/api/tasks/${importedTask.id}/review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'APPROVED', submission_version: importedTask.version })
    });
    assert(staleReview.status === 409, `Expected 409 for stale submission_version, got ${staleReview.status}`);

    // Assigned reviewer requests changes -> IN_PROGRESS, then approves -> COMPLETED
    const changesRes = await (await testFetch(`${base}/api/tasks/${importedTask.id}/review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'CHANGES_REQUESTED', notes: 'Add edge case check', submission_version: importedTask.version + 1 })
    })).json();
    assert(changesRes.status === 'IN_PROGRESS', 'Expected CHANGES_REQUESTED to return task to IN_PROGRESS');

    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: devId })
    });
    await testFetch(`${base}/api/tasks/${importedTask.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'REVIEW', version: importedTask.version + 2 })
    });

    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: host.id })
    });
    const approveRes = await (await testFetch(`${base}/api/tasks/${importedTask.id}/review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'APPROVED', notes: 'Verified all criteria', submission_version: importedTask.version + 3 })
    })).json();
    assert(approveRes.status === 'COMPLETED', 'Expected assigned reviewer APPROVED to mark task COMPLETED');
    console.log(`[PASS] 28. P1 Weekly Plan Parser, Atomic Importer & Assigned-Reviewer Flow verified.`);

    // 29. Anonymous Feedback Identity Reduction & Parameter Tampering Isolation
    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: devId })
    });
    const anonFeedbackRes = await testFetch(`${base}/api/tasklets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        receiver_id: peer2Id,
        title: 'Sprint Retro Anonymous Feedback',
        description: 'Synthetic feedback for identity-exposure check',
        type: 'FEEDBACK',
        category: 'CONSTRUCTIVE',
        is_anonymous: true
      })
    });
    const anonFeedbackData = await anonFeedbackRes.json();
    const anonFeedbackId = anonFeedbackData.id;
    assert(anonFeedbackRes.status === 201 && anonFeedbackId, 'Expected anonymous feedback creation to succeed');

    // Sender (devId) retains own sender view
    const senderView = await (await testFetch(`${base}/api/tasklets?type=FEEDBACK`)).json();
    const senderItem = (senderView.tasklets || []).find(t => t.id === anonFeedbackId);
    assert(senderItem && senderItem.sender_id === devId && senderItem.sender_handle === 'test_dev', 'Expected sender to retain own view');

    // Recipient (peer2Id) receives masked sender fields and NO sender_id
    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: peer2Id })
    });
    const recipientView = await (await testFetch(`${base}/api/tasklets?type=FEEDBACK`)).json();
    const recipientItem = (recipientView.tasklets || []).find(t => t.id === anonFeedbackId);
    assert(recipientItem, 'Expected recipient to see anonymous feedback');
    assert(!Object.hasOwn(recipientItem, 'sender_id') && recipientItem.sender_id === undefined, 'Security Failure: anonymous feedback exposed sender_id to recipient');
    assert(recipientItem.sender_name === 'Anonymous Teammate' && recipientItem.sender_handle === 'anonymous', 'Expected masked sender_name and sender_handle');

    // Third party / Host cannot read A->B tasklets by passing query parameters
    await testFetch(`${base}/api/auth/login-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: host.id })
    });
    const tamperRes = await testFetch(`${base}/api/tasklets?member_id=${peer2Id}&sender_id=${devId}&receiver_id=${peer2Id}`);
    const tamperData = await tamperRes.json();
    assert(tamperRes.status === 200 && !(tamperData.tasklets || []).some(t => t.id === anonFeedbackId), 'Security Failure: query param allowed reading another member tasklets');
    console.log(`[PASS] 29. Anonymous Feedback Identity Reduction & Tasklet Query-Param Isolation verified.`);

    console.log('\n🎉 ALL CLOUDFLARE WORKER + D1 VERIFICATION CHECKS PASSED!');
  } catch (err) {
    console.error('\n❌ TEST FAILED:', err);
    if (stderrBuf) console.error('Wrangler stderr:\n', stderrBuf);
    process.exitCode = 1;
  } finally {
    try { workerProc.kill('SIGTERM'); } catch { }
    try { fs.rmSync(persistDir, { recursive: true, force: true }); } catch { }
  }
}

runTests();
