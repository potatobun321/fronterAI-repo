import { jsonResponse } from '../lib/http.js';
import { getAuthMember, hasActiveApprovedTicket } from '../lib/auth.js';
import { logAudit } from '../lib/audit.js';

function parseCommitLinks(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function normalizeCommitLinksInput(input) {
  if (input === undefined) return { provided: false, value: null };
  const rawList = Array.isArray(input)
    ? input
    : String(input || '').split(/[\n,]+/);
  const cleaned = [];
  const seen = new Set();
  for (const item of rawList) {
    const url = String(item || '').trim();
    if (!url) continue;
    if (!url.startsWith('https://')) {
      return { error: 'All commit links must start with https://' };
    }
    if (!seen.has(url)) {
      seen.add(url);
      cleaned.push(url);
    }
    if (cleaned.length >= 10) break;
  }
  return { provided: true, value: JSON.stringify(cleaned) };
}

export async function handleTaskRoutes(ctx) {
  const { request, env, pathname, method } = ctx;

  if (pathname === '/api/tasks' && method === 'GET') {
    const member = await getAuthMember(request, env);
    if (!member) return jsonResponse({ error: 'Authentication required' }, 401);

    const [tasksRes, ticketsRes, reviewsRes, assignedReviewsRes] = await Promise.all([
      env.DB.prepare(`
        SELECT t.*, m.name as assignee_name, m.handle as assignee_handle,
               rm.name as reviewer_name, rm.handle as reviewer_handle
        FROM tasks t
        LEFT JOIN members m ON t.assignee_id = m.id
        LEFT JOIN members rm ON t.reviewer_id = rm.id
        ORDER BY t.id DESC
      `).all(),
      env.DB.prepare(`
        SELECT id, task_id, requester_id, status, required_approvals, created_at, resolved_at
        FROM access_tickets
        WHERE task_id IS NOT NULL AND scope = 'SPRINT_VERIFY'
        ORDER BY id DESC
      `).all(),
      env.DB.prepare(`
        SELECT tr.*, m.name as reviewer_name, m.handle as reviewer_handle
        FROM ticket_reviews tr
        LEFT JOIN members m ON tr.reviewer_id = m.id
        ORDER BY tr.id ASC
      `).all().catch(() => ({ results: [] })),
      env.DB.prepare(`
        SELECT d.*, m.name as reviewer_name, m.handle as reviewer_handle
        FROM task_review_decisions d
        LEFT JOIN members m ON d.reviewer_id = m.id
        ORDER BY d.id DESC
      `).all().catch(() => ({ results: [] }))
    ]);

    const reviewsByTicket = new Map();
    for (const r of (reviewsRes.results || [])) {
      if (!reviewsByTicket.has(r.ticket_id)) reviewsByTicket.set(r.ticket_id, []);
      reviewsByTicket.get(r.ticket_id).push(r);
    }

    const latestTicketByTask = new Map();
    for (const tk of (ticketsRes.results || [])) {
      if (!latestTicketByTask.has(tk.task_id)) {
        const revs = reviewsByTicket.get(tk.id) || [];
        const approvalsCount = revs.filter(r => r.decision === 'APPROVED').length;
        latestTicketByTask.set(tk.task_id, {
          ticket_id: tk.id,
          requester_id: tk.requester_id,
          status: tk.status,
          required_approvals: tk.required_approvals || 2,
          approvals_count: approvalsCount,
          reviews: revs
        });
      }
    }

    const assignedReviewsByTask = new Map();
    for (const d of (assignedReviewsRes.results || [])) {
      if (!assignedReviewsByTask.has(d.task_id)) assignedReviewsByTask.set(d.task_id, []);
      assignedReviewsByTask.get(d.task_id).push(d);
    }

    const tasks = (tasksRes.results || []).map(t => {
      let acceptance = [];
      if (t.acceptance_json) {
        try { acceptance = JSON.parse(t.acceptance_json); } catch {}
      }
      return {
        ...t,
        acceptance,
        commit_links: parseCommitLinks(t.commit_links),
        verification: latestTicketByTask.get(t.id) || null,
        review_history: assignedReviewsByTask.get(t.id) || []
      };
    });

    return jsonResponse({ tasks });
  }

  if (pathname === '/api/tasks' && method === 'POST') {
    const member = await getAuthMember(request, env);
    if (!member) return jsonResponse({ error: 'Authentication required' }, 401);
    const activeTicket = member.is_host ? null : await hasActiveApprovedTicket(env, member.id, ['elevated_host_temp', 'task_admin']);
    if (!member.is_host && !activeTicket) return jsonResponse({ error: 'Only Team Host can create sprint tasks' }, 403);
    const body = await request.json().catch(() => ({}));
    const { title, description, track, assignee_id, deadline } = body;
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle) return jsonResponse({ error: 'Task title is required.' }, 400);
    const res = await env.DB.prepare(
      "INSERT INTO tasks (title, description, track, assignee_id, status, deadline, version, updated_at) VALUES (?, ?, ?, ?, 'TODO', ?, 1, datetime('now'))"
    ).bind(cleanTitle, description || '', track || 'general', assignee_id || null, deadline || null).run();
    await logAudit(env, member.handle, 'TASK_CREATE', 'tasks', `Task #${res.meta?.last_row_id} created`);
    return jsonResponse({ success: true, taskId: res.meta?.last_row_id }, 201);
  }

  if (pathname.startsWith('/api/tasks/') && method === 'PATCH') {
    const member = await getAuthMember(request, env);
    if (!member) return jsonResponse({ error: 'Unauthorized' }, 401);
    const taskId = parseInt(pathname.split('/')[3], 10);
    const body = await request.json();
    const { status, deliverable_url, deliverable_notes, commit_links, version } = body;
    const existing = await env.DB.prepare('SELECT * FROM tasks WHERE id = ?').bind(taskId).first();
    if (!existing) return jsonResponse({ error: 'Task not found' }, 404);
    if (!member.is_host && existing.assignee_id !== member.id) {
      return jsonResponse({ error: 'Permission Denied: You can only update tasks assigned to you.' }, 403);
    }
    if (version !== undefined && existing.version !== version) {
      return jsonResponse({ error: 'OCC Conflict: Task was modified by another teammate. Refresh.', code: 'CONCURRENCY_CONFLICT' }, 409);
    }

    const commitLinksNorm = normalizeCommitLinksInput(commit_links);
    if (commitLinksNorm.error) {
      return jsonResponse({ error: commitLinksNorm.error }, 400);
    }

    if (status === 'COMPLETED' && existing.reviewer_id) {
      return jsonResponse({
        error: 'Assigned Reviewer Required: This task can only be marked COMPLETED by its assigned reviewer.'
      }, 403);
    }

    if (status === 'COMPLETED' && !member.is_host) {
      const verifiedTicket = await env.DB.prepare(
        "SELECT id FROM access_tickets WHERE task_id = ? AND scope = 'SPRINT_VERIFY' AND status = 'APPROVED' ORDER BY id DESC LIMIT 1"
      ).bind(taskId).first();
      if (!verifiedTicket) {
        return jsonResponse({
          error: '2-Peer Verification Required: Submit task to REVIEW and obtain peer verifications before completing.'
        }, 403);
      }
    }

    const expectedVersion = version !== undefined ? version : existing.version;
    const updateRes = await env.DB.prepare(`
      UPDATE tasks SET status = COALESCE(?, status), deliverable_url = COALESCE(?, deliverable_url),
      deliverable_notes = COALESCE(?, deliverable_notes),
      commit_links = COALESCE(?, commit_links),
      version = version + 1, updated_at = datetime('now')
      WHERE id = ? AND version = ?
    `).bind(
      status || null,
      deliverable_url !== undefined ? deliverable_url : null,
      deliverable_notes !== undefined ? deliverable_notes : null,
      commitLinksNorm.provided ? commitLinksNorm.value : null,
      taskId,
      expectedVersion
    ).run();

    if (!updateRes?.meta?.changes) {
      return jsonResponse({ error: 'OCC Conflict: Task was modified by another teammate. Refresh.', code: 'CONCURRENCY_CONFLICT' }, 409);
    }

    let verificationTicketId = null;
    if (status === 'REVIEW') {
      const existingPending = await env.DB.prepare(
        "SELECT id FROM access_tickets WHERE task_id = ? AND scope = 'SPRINT_VERIFY' AND status = 'PENDING_APPROVAL' ORDER BY id DESC LIMIT 1"
      ).bind(taskId).first();

      if (existingPending) {
        verificationTicketId = existingPending.id;
      } else {
        const countRes = await env.DB.prepare('SELECT COUNT(*) as cnt FROM members WHERE is_allowed = 1').first();
        const requiredApprovals = Math.min(2, Math.max(1, (countRes?.cnt || 2) - 1));
        const notes = deliverable_notes || existing.deliverable_notes || 'Deliverable submitted for 2-peer verification.';
        const ins = await env.DB.prepare(`
          INSERT INTO access_tickets (requester_id, title, reason, scope, duration_minutes, status, task_id, required_approvals, created_at)
          VALUES (?, ?, ?, 'SPRINT_VERIFY', 1440, 'PENDING_APPROVAL', ?, ?, datetime('now'))
        `).bind(member.id, `Verify Task #${taskId}: ${existing.title}`, notes, taskId, requiredApprovals).run();
        verificationTicketId = ins.meta?.last_row_id || null;
      }
    }

    await logAudit(env, member.handle, 'TASK_UPDATE', 'tasks', `Task #${taskId} updated${status ? ` (${status})` : ''}`);
    return jsonResponse({ success: true, verificationTicketId });
  }

  if (pathname.startsWith('/api/tasks/') && method === 'DELETE') {
    const member = await getAuthMember(request, env);
    if (!member || !member.is_host) return jsonResponse({ error: 'Unauthorized' }, 403);
    const taskId = parseInt(pathname.split('/')[3], 10);
    await env.DB.prepare('DELETE FROM ticket_reviews WHERE ticket_id IN (SELECT id FROM access_tickets WHERE task_id = ?)').bind(taskId).run().catch(() => {});
    await env.DB.prepare('DELETE FROM access_tickets WHERE task_id = ?').bind(taskId).run().catch(() => {});
    await env.DB.prepare('DELETE FROM tasks WHERE id = ?').bind(taskId).run();
    await logAudit(env, member.handle, 'TASK_DELETE', 'tasks', `Task #${taskId} deleted`);
    return jsonResponse({ success: true });
  }

  return null;
}
