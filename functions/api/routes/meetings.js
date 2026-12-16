import { jsonResponse, readJsonBody } from '../lib/http.js';
import { getAuthMember, isHostMember } from '../lib/auth.js';
import { filterAndMaskEvents } from '../lib/calendar.js';
import { logAudit } from '../lib/audit.js';

export async function handleMeetingRoutes(ctx) {
  const { request, env, url, pathname, method } = ctx;

  if (pathname === '/api/meetings/slots' && method === 'GET') {
    const member = await getAuthMember(request, env);
    if (!member) return jsonResponse({ error: 'Authentication required' }, 401);
    const res = await env.DB.prepare('SELECT id, slot_code, slot_name, last_used_at FROM meeting_slots ORDER BY id ASC').all();
    return jsonResponse({ slots: res.results || [] });
  }

  if (pathname.startsWith('/api/meetings/slots/') && method === 'PATCH') {
    const member = await getAuthMember(request, env);
    if (!member || !isHostMember(member)) {
      return jsonResponse({ error: 'Forbidden: Only the Team Host can edit meeting bridges.' }, 403);
    }
    const slotId = parseInt(pathname.split('/')[4], 10);
    if (!slotId) return jsonResponse({ error: 'Invalid slot ID' }, 400);

    const { slot_name, raw_url } = await request.json().catch(() => ({}));
    if (raw_url !== undefined) {
      const cleanUrl = String(raw_url).trim();
      if (!cleanUrl.startsWith('https://')) {
        return jsonResponse({ error: 'Meeting bridge URL must start with https://' }, 400);
      }
    }

    const existing = await env.DB.prepare('SELECT * FROM meeting_slots WHERE id = ?').bind(slotId).first();
    if (!existing) return jsonResponse({ error: 'Meeting slot not found' }, 404);

    const nextName = slot_name !== undefined ? String(slot_name).trim() || existing.slot_name : existing.slot_name;
    const nextUrl = raw_url !== undefined ? String(raw_url).trim() : existing.raw_url;

    await env.DB.prepare('UPDATE meeting_slots SET slot_name = ?, raw_url = ? WHERE id = ?')
      .bind(nextName, nextUrl, slotId).run();
    await logAudit(env, member.handle, 'MEETING_SLOT_UPDATED', `slot_${slotId}`, `Updated bridge ${existing.slot_code} (${nextName})`);
    return jsonResponse({ success: true, slot: { id: slotId, slot_code: existing.slot_code, slot_name: nextName } });
  }

  if (pathname.startsWith('/api/meetings/join-slot/') && method === 'GET') {
    const member = await getAuthMember(request, env);
    if (!member) return new Response(null, { status: 302, headers: { 'Location': `${url.origin}/?error=unauthorized` } });
    const slotId = pathname.split('/')[4];
    const slot = await env.DB.prepare('SELECT * FROM meeting_slots WHERE id = ? OR slot_code = ?').bind(slotId, slotId).first();
    if (!slot || !slot.raw_url || !String(slot.raw_url).startsWith('https://')) {
      return jsonResponse({ error: 'Meeting bridge slot not found or invalid' }, 404);
    }
    await env.DB.prepare('UPDATE meeting_slots SET last_used_at = ? WHERE id = ?').bind(new Date().toISOString(), slot.id).run();
    await logAudit(env, member.handle, 'MEETING_JOIN', 'meetings', `Joined ${slot.slot_name}`);
    return new Response(null, { status: 302, headers: { 'Location': slot.raw_url } });
  }

  if (pathname.startsWith('/api/meetings/join/') && method === 'GET') {
    const member = await getAuthMember(request, env);
    if (!member) return new Response(null, { status: 302, headers: { 'Location': `${url.origin}/?error=unauthorized` } });
    const targetId = pathname.split('/')[4];
    let rawUrl = null;
    let slotName = 'Meeting Bridge';
    const ev = await env.DB.prepare('SELECT * FROM calendar_events WHERE id = ?').bind(targetId).first();
    if (ev && ev.meeting_link) {
      rawUrl = ev.meeting_link;
      slotName = ev.title;
    } else {
      const slot = await env.DB.prepare('SELECT * FROM meeting_slots WHERE id = ? OR slot_code = ?').bind(targetId, targetId).first();
      if (slot) {
        rawUrl = slot.raw_url;
        slotName = slot.slot_name;
      }
    }

    if (!rawUrl || !String(rawUrl).startsWith('https://')) return jsonResponse({ error: 'Meeting link not found or invalid' }, 404);
    await logAudit(env, member.handle, 'MEETING_JOIN', 'meetings', `Joined ${slotName}`);
    return new Response(null, { status: 302, headers: { 'Location': rawUrl } });
  }

  if ((pathname === '/api/calendar' || pathname === '/api/calendar/events') && method === 'GET') {
    const member = await getAuthMember(request, env);
    if (!member) return jsonResponse({ error: 'Authentication required' }, 401);

    const res = await env.DB.prepare(`
      SELECT c.*, m.name as assignee_name, m.handle as creator_handle, s.slot_name, s.slot_code
      FROM calendar_events c
      LEFT JOIN members m ON c.assignee_id = m.id
      LEFT JOIN meeting_slots s ON c.meeting_slot_id = s.id
      ORDER BY c.event_date ASC, c.id ASC
    `).all();

    const events = filterAndMaskEvents(res.results || [], member);
    return jsonResponse({ events });
  }

  if (pathname === '/api/calendar' && method === 'POST') {
    const member = await getAuthMember(request, env);
    if (!member || !member.is_host) return jsonResponse({ error: 'Permission Denied: Only Team Lead can schedule events.' }, 403);
    const parsed = await readJsonBody(request);
    if (!parsed.ok) return parsed.response;
    const { title, description, event_type, event_date, time_label, target_audience, assignee_id, meeting_slot_id } = parsed.data;
    const cleanTitle = String(title || '').trim();
    const cleanDate = String(event_date || '').trim();
    if (!cleanTitle || !cleanDate) return jsonResponse({ error: 'Event title and date are required.' }, 400);
    let meeting_link = null;
    if (meeting_slot_id) {
      const slot = await env.DB.prepare('SELECT raw_url FROM meeting_slots WHERE id = ?').bind(meeting_slot_id).first();
      if (slot) meeting_link = slot.raw_url;
    }
    const res = await env.DB.prepare(`
      INSERT INTO calendar_events (title, description, event_type, event_date, time_label, target_audience, assignee_id, meeting_slot_id, meeting_link, is_live, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
    `).bind(cleanTitle, description || '', event_type || 'MEETING', cleanDate, time_label || '', target_audience || 'ALL', assignee_id || null, meeting_slot_id || null, meeting_link, member.id).run();
    await logAudit(env, member.handle, 'SCHEDULE_EVENT', 'calendar', `Scheduled ${event_type || 'MEETING'}: ${cleanTitle} on ${cleanDate}`);
    return jsonResponse({ success: true, eventId: res.meta?.last_row_id }, 201);
  }

  if (pathname.startsWith('/api/calendar/') && pathname.endsWith('/ping') && method === 'POST') {
    const member = await getAuthMember(request, env);
    if (!member || !member.is_host) return jsonResponse({ error: 'Unauthorized' }, 403);
    const evId = pathname.split('/')[3];
    await env.DB.prepare('UPDATE calendar_events SET is_live = 1 WHERE id = ?').bind(evId).run();
    await logAudit(env, member.handle, 'MEETING_PING', 'calendar', `Started live meeting #${evId}`);
    return jsonResponse({ success: true });
  }

  if (pathname.startsWith('/api/calendar/') && pathname.endsWith('/end') && method === 'POST') {
    const member = await getAuthMember(request, env);
    if (!member || !member.is_host) return jsonResponse({ error: 'Unauthorized' }, 403);
    const evId = pathname.split('/')[3];
    await env.DB.prepare('UPDATE calendar_events SET is_live = 0 WHERE id = ?').bind(evId).run();
    await logAudit(env, member.handle, 'MEETING_END', 'calendar', `Ended live meeting #${evId}`);
    return jsonResponse({ success: true });
  }

  if (pathname.startsWith('/api/calendar/') && method === 'DELETE') {
    const member = await getAuthMember(request, env);
    if (!member || !member.is_host) return jsonResponse({ error: 'Unauthorized' }, 403);
    const evId = pathname.split('/')[3];
    await env.DB.prepare('DELETE FROM calendar_events WHERE id = ?').bind(evId).run();
    await logAudit(env, member.handle, 'CALENDAR_DELETE', 'calendar', `Deleted event #${evId}`);
    return jsonResponse({ success: true });
  }

  return null;
}
