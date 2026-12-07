import { jsonResponse } from '../lib/http.js';
import { getAuthMember } from '../lib/auth.js';

export async function handleDashboardRoutes(ctx) {
  const { request, env, pathname, method } = ctx;

  if (pathname === '/api/dashboard/personal' && method === 'GET') {
    const member = await getAuthMember(request, env);
    if (!member) return jsonResponse({ error: 'Authentication required' }, 401);

    const tasksRes = await env.DB.prepare(`
      SELECT t.*, m.name as assignee_name
      FROM tasks t
      LEFT JOIN members m ON t.assignee_id = m.id
      WHERE t.assignee_id = ?
      ORDER BY t.id ASC
    `).bind(member.id).all();
    const myTasks = tasksRes.results || [];

    const rawEventsRes = await env.DB.prepare(`
      SELECT c.*, m.name as assignee_name, s.slot_name, s.slot_code
      FROM calendar_events c
      LEFT JOIN members m ON c.assignee_id = m.id
      LEFT JOIN meeting_slots s ON c.meeting_slot_id = s.id
      ORDER BY c.event_date ASC, c.id ASC
    `).all();
    const rawEvents = rawEventsRes.results || [];

    const myEvents = rawEvents.filter(ev => {
      if (member.is_host === 1) return true;
      if (ev.target_audience === 'ALL') return true;
      if (ev.target_audience === 'BACKEND' && member.team_track === 'backend') return true;
      if (ev.target_audience === 'FRONTEND' && member.team_track === 'frontend') return true;
      if (ev.assignee_id && ev.assignee_id === member.id) return true;
      if (ev.assignee_id === null && !ev.target_audience) return true;
      if (ev.target_audience && ev.target_audience.startsWith('[')) {
        try {
          const list = JSON.parse(ev.target_audience);
          if (Array.isArray(list) && list.map(Number).includes(member.id)) return true;
        } catch { }
      }
      return false;
    }).map(ev => {
      const hasMeet = !!(ev.meeting_link);
      return {
        ...ev,
        meeting_link: hasMeet ? `/api/meetings/join/${ev.id}` : null,
        join_url: hasMeet ? `/api/meetings/join/${ev.id}` : null
      };
    });

    const liveMeeting = myEvents.find(ev => ev.is_live === 1 && (ev.event_type === 'MEETING' || ev.event_type === 'RETRO')) || null;
    const activeVote = await env.DB.prepare("SELECT * FROM voting_sessions WHERE status = 'ACTIVE' ORDER BY id DESC LIMIT 1").first();
    const hasVoted = activeVote ? await env.DB.prepare('SELECT * FROM voting_eligibility WHERE session_id = ? AND member_id = ?').bind(activeVote.id, member.id).first() : null;

    const completed = myTasks.filter(t => t.status === 'COMPLETED').length;
    const inProgress = myTasks.filter(t => t.status === 'IN_PROGRESS').length;
    const todo = myTasks.filter(t => t.status === 'TODO').length;

    const recentAuditRes = await env.DB.prepare(
      'SELECT id, timestamp, actor_handle, action, target, status FROM audit_events ORDER BY id DESC LIMIT 6'
    ).all().catch(() => ({ results: [] }));

    return jsonResponse({
      user: member,
      tasks: myTasks,
      events: myEvents,
      liveMeeting,
      hasVoted: !!hasVoted,
      votingSession: activeVote || null,
      recentActivity: recentAuditRes.results || [],
      stats: {
        total: myTasks.length,
        completed,
        inProgress,
        todo,
        completionRate: myTasks.length > 0 ? Math.round((completed / myTasks.length) * 100) : 0
      }
    });
  }

  if (pathname === '/api/dashboard/stats' && method === 'GET') {
    const member = await getAuthMember(request, env);
    if (!member) return jsonResponse({ error: 'Authentication required' }, 401);

    const tasksCount = await env.DB.prepare('SELECT status, count(*) as count FROM tasks WHERE assignee_id = ? GROUP BY status').bind(member.id).all();
    const taskletsCount = await env.DB.prepare('SELECT status, count(*) as count FROM tasklets WHERE receiver_id = ? GROUP BY status').bind(member.id).all();
    const events = await env.DB.prepare(`
      SELECT c.*, m.handle as creator_handle, s.slot_name
      FROM calendar_events c
      LEFT JOIN members m ON c.created_by = m.id
      LEFT JOIN meeting_slots s ON c.meeting_slot_id = s.id
      ORDER BY c.event_date ASC
    `).all();
    return jsonResponse({ tasksStats: tasksCount.results || [], taskletsStats: taskletsCount.results || [], events: events.results || [] });
  }

  return null;
}
