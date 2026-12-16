import { jsonResponse, readJsonBody } from '../lib/http.js';
import { getAuthMember, hasActiveApprovedTicket } from '../lib/auth.js';
import { computeAuditHash, logAudit } from '../lib/audit.js';

export async function handleGovernanceRoutes(ctx) {
  const { request, env, pathname, method } = ctx;

  if ((pathname === '/api/tickets' || pathname === '/api/governance/tickets') && method === 'GET') {
    const member = await getAuthMember(request, env);
    if (!member) return jsonResponse({ error: 'Authentication required' }, 401);
    const [res, reviewsRes] = await Promise.all([
      env.DB.prepare(`
        SELECT a.*, r.name as requester_name, r.handle as requester_handle,
               ap.name as approver_name, ap.handle as approver_handle,
               t.deliverable_url as task_deliverable_url, t.commit_links as task_commit_links, t.status as task_status, t.assignee_id as task_assignee_id,
               CASE WHEN a.status = 'APPROVED' AND a.expires_at IS NOT NULL AND a.expires_at <= datetime('now') THEN 1 ELSE 0 END as is_expired
        FROM access_tickets a
        LEFT JOIN members r ON a.requester_id = r.id
        LEFT JOIN members ap ON a.approver_id = ap.id
        LEFT JOIN tasks t ON a.task_id = t.id
        ORDER BY a.id DESC
      `).all(),
      env.DB.prepare(`
        SELECT tr.*, m.name as reviewer_name, m.handle as reviewer_handle
        FROM ticket_reviews tr
        LEFT JOIN members m ON tr.reviewer_id = m.id
        ORDER BY tr.id ASC
      `).all().catch(() => ({ results: [] }))
    ]);

    const reviewsByTicket = new Map();
    for (const rv of (reviewsRes.results || [])) {
      if (!reviewsByTicket.has(rv.ticket_id)) reviewsByTicket.set(rv.ticket_id, []);
      reviewsByTicket.get(rv.ticket_id).push(rv);
    }

    const tickets = (res.results || []).map(tk => {
      const revs = reviewsByTicket.get(tk.id) || [];
      let parsedCommits = [];
      if (tk.task_commit_links) {
        try {
          const p = JSON.parse(tk.task_commit_links);
          if (Array.isArray(p)) parsedCommits = p;
        } catch { }
      }
      return {
        ...tk,
        task_commit_links: parsedCommits,
        approvals_count: revs.filter(r => r.decision === 'APPROVED').length,
        reviews: revs
      };
    });

    return jsonResponse({ tickets });
  }

  if ((pathname === '/api/tickets' || pathname === '/api/governance/tickets') && method === 'POST') {
    const member = await getAuthMember(request, env);
    if (!member) return jsonResponse({ error: 'Authentication required' }, 401);
    const parsed = await readJsonBody(request);
    if (!parsed.ok) return parsed.response;
    const { title, reason, scope, duration_minutes } = parsed.data;
    const cleanTitle = String(title || '').trim();
    const cleanReason = String(reason || '').trim();
    const cleanScope = String(scope || '').trim();
    if (!cleanTitle || !cleanReason || !cleanScope) {
      return jsonResponse({ error: 'Ticket title, reason, and scope are required.' }, 400);
    }
    const duration = Math.max(5, Math.min(1440, parseInt(duration_minutes || 30, 10) || 30));
    const res = await env.DB.prepare(`
      INSERT INTO access_tickets (requester_id, title, reason, scope, duration_minutes, status, created_at)
      VALUES (?, ?, ?, ?, ?, 'PENDING_APPROVAL', datetime('now'))
    `).bind(member.id, cleanTitle, cleanReason, cleanScope, duration).run();
    await logAudit(env, member.handle, 'RAISE_TICKET', 'governance', `Created ticket "${cleanTitle}"`);
    return jsonResponse({ success: true, id: res.meta?.last_row_id }, 201);
  }

  if (pathname.startsWith('/api/tickets/') && (pathname.endsWith('/approve') || pathname.endsWith('/review')) && method === 'POST') {
    const member = await getAuthMember(request, env);
    if (!member) return jsonResponse({ error: 'Authentication required' }, 401);
    const ticketId = parseInt(pathname.split('/')[3], 10);
    const ticket = await env.DB.prepare('SELECT * FROM access_tickets WHERE id = ?').bind(ticketId).first();
    if (!ticket) return jsonResponse({ error: 'Ticket not found' }, 404);
    if (ticket.status !== 'PENDING_APPROVAL') return jsonResponse({ error: `Ticket already ${ticket.status}` }, 400);

    const linkedTask = ticket.task_id
      ? await env.DB.prepare('SELECT id, assignee_id, title FROM tasks WHERE id = ?').bind(ticket.task_id).first()
      : null;

    if (ticket.requester_id === member.id || (linkedTask && linkedTask.assignee_id === member.id)) {
      await logAudit(env, member.handle, 'TICKET_APPROVE_VIOLATION', 'governance', `2-Man rule violation: tried to self-verify ticket #${ticketId}`, 'DENIED');
      return jsonResponse({ error: '2-Man Rule Violation: You cannot approve or verify your own deliverable/ticket.' }, 403);
    }

    const body = await request.json().catch(() => ({}));
    const decision = body.decision === 'CHANGES_REQUESTED' ? 'CHANGES_REQUESTED' : 'APPROVED';
    const feedback = String(body.feedback || '').trim();

    if (ticket.scope === 'SPRINT_VERIFY') {
      const existingReview = await env.DB.prepare(
        'SELECT id FROM ticket_reviews WHERE ticket_id = ? AND reviewer_id = ?'
      ).bind(ticketId, member.id).first();
      if (existingReview) {
        return jsonResponse({ error: 'You have already submitted a verification review for this deliverable.' }, 409);
      }

      await env.DB.prepare(
        "INSERT INTO ticket_reviews (ticket_id, reviewer_id, decision, feedback, created_at) VALUES (?, ?, ?, ?, datetime('now'))"
      ).bind(ticketId, member.id, decision, feedback).run();

      if (decision === 'CHANGES_REQUESTED') {
        await env.DB.prepare(
          "UPDATE access_tickets SET status = 'DENIED', approver_id = ?, resolved_at = datetime('now') WHERE id = ?"
        ).bind(member.id, ticketId).run();
        if (linkedTask) {
          await env.DB.prepare(
            "UPDATE tasks SET status = 'IN_PROGRESS', version = version + 1, updated_at = datetime('now') WHERE id = ?"
          ).bind(linkedTask.id).run();
        }
        await logAudit(env, member.handle, 'SPRINT_VERIFY_CHANGES_REQUESTED', `task_${ticket.task_id}`, `Requested changes on ticket #${ticketId}: ${feedback || 'No comment'}`, 'DENIED');
        return jsonResponse({ success: true, ticketId, status: 'DENIED', decision, taskCompleted: false });
      }

      const approvedRow = await env.DB.prepare(
        "SELECT COUNT(*) as cnt FROM ticket_reviews WHERE ticket_id = ? AND decision = 'APPROVED'"
      ).bind(ticketId).first();
      const approvalsCount = approvedRow?.cnt || 1;
      const requiredApprovals = ticket.required_approvals || 2;

      if (approvalsCount >= requiredApprovals) {
        await env.DB.prepare(`
          UPDATE access_tickets
          SET status = 'APPROVED',
              approver_id = ?,
              resolved_at = datetime('now'),
              expires_at = datetime('now', '+' || COALESCE(duration_minutes, 1440) || ' minutes')
          WHERE id = ?
        `).bind(member.id, ticketId).run();
        if (linkedTask) {
          await env.DB.prepare(
            "UPDATE tasks SET status = 'COMPLETED', version = version + 1, updated_at = datetime('now') WHERE id = ?"
          ).bind(linkedTask.id).run();
        }
        await logAudit(env, member.handle, 'TASK_VERIFIED_COMPLETED', `task_${ticket.task_id}`, `2-Peer verification complete (${approvalsCount}/${requiredApprovals}) for ticket #${ticketId}`);
        return jsonResponse({ success: true, ticketId, status: 'APPROVED', approvalsCount, requiredApprovals, taskCompleted: true });
      }

      await logAudit(env, member.handle, 'TASK_PARTIAL_VERIFY', `task_${ticket.task_id}`, `Verified ticket #${ticketId} (${approvalsCount}/${requiredApprovals})`);
      return jsonResponse({ success: true, ticketId, status: 'PENDING_APPROVAL', approvalsCount, requiredApprovals, taskCompleted: false });
    }

    await env.DB.prepare(`
      UPDATE access_tickets
      SET status = 'APPROVED',
          approver_id = ?,
          resolved_at = datetime('now'),
          expires_at = datetime('now', '+' || COALESCE(duration_minutes, 30) || ' minutes')
      WHERE id = ?
    `).bind(member.id, ticketId).run();
    await logAudit(env, member.handle, 'APPROVE_TICKET', 'governance', `Approved ticket #${ticketId} (${ticket.scope}, ${ticket.duration_minutes || 30}m)`);
    return jsonResponse({ success: true, ticketId });
  }

  if (pathname.startsWith('/api/tickets/') && pathname.endsWith('/deny') && method === 'POST') {
    const member = await getAuthMember(request, env);
    if (!member) return jsonResponse({ error: 'Authentication required' }, 401);
    const ticketId = parseInt(pathname.split('/')[3], 10);
    const ticket = await env.DB.prepare('SELECT * FROM access_tickets WHERE id = ?').bind(ticketId).first();
    if (!ticket) return jsonResponse({ error: 'Ticket not found' }, 404);
    if (ticket.status !== 'PENDING_APPROVAL') return jsonResponse({ error: `Ticket already ${ticket.status}` }, 400);
    if (ticket.requester_id === member.id && !member.is_host) {
      return jsonResponse({ error: 'You cannot deny your own ticket as non-host.' }, 403);
    }
    await env.DB.prepare("UPDATE access_tickets SET status = 'DENIED', approver_id = ?, resolved_at = datetime('now') WHERE id = ?").bind(member.id, ticketId).run();
    await logAudit(env, member.handle, 'DENY_TICKET', 'governance', `Denied ticket #${ticketId}`, 'DENIED');
    return jsonResponse({ success: true, ticketId });
  }

  if ((pathname === '/api/audit' || pathname === '/api/audit/logs') && method === 'GET') {
    const member = await getAuthMember(request, env);
    if (!member || !member.is_host) return jsonResponse({ error: 'Restricted to Team Lead' }, 403);
    const res = await env.DB.prepare('SELECT * FROM audit_events ORDER BY id DESC LIMIT 100').all();
    return jsonResponse({ events: res.results || [], logs: res.results || [] });
  }

  if (pathname === '/api/audit/verify' && method === 'GET') {
    const member = await getAuthMember(request, env);
    if (!member || !member.is_host) return jsonResponse({ error: 'Restricted to Team Lead' }, 403);
    const res = await env.DB.prepare('SELECT * FROM audit_events ORDER BY id ASC').all();
    const rows = res.results || [];
    let expectedPrev = 'GENESIS';
    for (const row of rows) {
      if (!row.entry_hash) {
        return jsonResponse({ valid: false, brokenAtId: row.id, totalChecked: rows.length });
      }
      if (row.prev_hash !== expectedPrev) {
        return jsonResponse({ valid: false, brokenAtId: row.id, totalChecked: rows.length });
      }
      const recomputed = await computeAuditHash(row.prev_hash, row.timestamp, row.actor_handle, row.action, row.target, row.details, row.status);
      if (recomputed !== row.entry_hash) {
        return jsonResponse({ valid: false, brokenAtId: row.id, totalChecked: rows.length });
      }
      expectedPrev = row.entry_hash;
    }
    return jsonResponse({ valid: true, totalChecked: rows.length });
  }

  if (pathname === '/api/disaster-recovery/export' && method === 'POST') {
    const member = await getAuthMember(request, env);
    if (!member) return jsonResponse({ error: 'Authentication required' }, 401);
    const activeTicket = member.is_host ? null : await hasActiveApprovedTicket(env, member.id, ['dr_export', 'elevated_host_temp']);
    if (!member.is_host && !activeTicket) {
      return jsonResponse({ error: 'Restricted to Team Lead or an approved 2-Man Ticket (dr_export)' }, 403);
    }

    const [
      members, tasks, slots, events, audit,
      votingSessions, votingOptions, votingEligibility, ballots,
      tasklets, tickets, ticketReviews, aiThreads, aiMessages, memberMemories
    ] = await Promise.all([
      env.DB.prepare('SELECT id, handle, name, role, team_track, email, is_host, is_allowed FROM members').all(),
      env.DB.prepare('SELECT * FROM tasks').all(),
      env.DB.prepare('SELECT * FROM meeting_slots').all(),
      env.DB.prepare('SELECT * FROM calendar_events').all(),
      env.DB.prepare('SELECT * FROM audit_events ORDER BY id ASC').all(),
      env.DB.prepare('SELECT * FROM voting_sessions').all(),
      env.DB.prepare('SELECT * FROM voting_options').all(),
      env.DB.prepare('SELECT * FROM voting_eligibility').all(),
      env.DB.prepare('SELECT * FROM ballots').all(),
      env.DB.prepare('SELECT * FROM tasklets').all(),
      env.DB.prepare('SELECT * FROM access_tickets').all(),
      env.DB.prepare('SELECT * FROM ticket_reviews').all(),
      env.DB.prepare('SELECT * FROM ai_threads').all(),
      env.DB.prepare('SELECT * FROM ai_messages').all(),
      env.DB.prepare('SELECT * FROM member_memories').all()
    ]);

    return jsonResponse({
      success: true,
      filename: `snapshot_${Date.now()}.json`,
      snapshot: {
        platform: 'Xenon Cloudflare Edition',
        timestamp: new Date().toISOString(),
        exported_by: member.handle,
        tables: {
          members: members.results || [],
          tasks: tasks.results || [],
          meeting_slots: slots.results || [],
          calendar_events: events.results || [],
          audit_events: audit.results || [],
          voting_sessions: votingSessions.results || [],
          voting_options: votingOptions.results || [],
          voting_eligibility: votingEligibility.results || [],
          ballots: ballots.results || [],
          tasklets: tasklets.results || [],
          access_tickets: tickets.results || [],
          ticket_reviews: ticketReviews.results || [],
          ai_threads: aiThreads.results || [],
          ai_messages: aiMessages.results || [],
          member_memories: memberMemories.results || []
        }
      }
    });
  }

  return null;
}
