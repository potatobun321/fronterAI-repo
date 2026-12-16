import { jsonResponse, isLocalHostname, readJsonBody } from '../lib/http.js';
import { getAuthMember } from '../lib/auth.js';
import { logAudit } from '../lib/audit.js';
import { sendEmailNotification } from '../lib/email.js';

async function purgeMemberCascade(env, targetId, fallbackHostId = 1) {
  await env.DB.prepare('DELETE FROM sessions WHERE member_id = ?').bind(targetId).run().catch(() => {});
  await env.DB.prepare('DELETE FROM ai_messages WHERE thread_id IN (SELECT id FROM ai_threads WHERE member_id = ?)').bind(targetId).run().catch(() => {});
  await env.DB.prepare('DELETE FROM ai_threads WHERE member_id = ?').bind(targetId).run().catch(() => {});
  await env.DB.prepare('DELETE FROM member_memories WHERE member_id = ?').bind(targetId).run().catch(() => {});
  await env.DB.prepare('DELETE FROM ballots WHERE option_id IN (SELECT id FROM voting_options WHERE candidate_member_id = ?)').bind(targetId).run().catch(() => {});
  await env.DB.prepare('UPDATE ballots SET candidate_member_id = NULL WHERE candidate_member_id = ?').bind(targetId).run().catch(() => {});
  await env.DB.prepare('DELETE FROM voting_options WHERE candidate_member_id = ?').bind(targetId).run().catch(() => {});
  await env.DB.prepare('DELETE FROM voting_eligibility WHERE member_id = ?').bind(targetId).run().catch(() => {});
  await env.DB.prepare('UPDATE voting_sessions SET target_member_id = NULL WHERE target_member_id = ?').bind(targetId).run().catch(() => {});
  await env.DB.prepare('UPDATE voting_sessions SET created_by = ? WHERE created_by = ?').bind(fallbackHostId, targetId).run().catch(() => {});
  await env.DB.prepare('UPDATE tasks SET assignee_id = NULL WHERE assignee_id = ?').bind(targetId).run().catch(() => {});
  await env.DB.prepare('UPDATE calendar_events SET assignee_id = NULL WHERE assignee_id = ?').bind(targetId).run().catch(() => {});
  await env.DB.prepare('UPDATE calendar_events SET created_by = ? WHERE created_by = ?').bind(fallbackHostId, targetId).run().catch(() => {});
  await env.DB.prepare('DELETE FROM tasklets WHERE sender_id = ? OR receiver_id = ?').bind(targetId, targetId).run().catch(() => {});
  await env.DB.prepare('DELETE FROM ticket_reviews WHERE reviewer_id = ?').bind(targetId).run().catch(() => {});
  await env.DB.prepare('DELETE FROM access_tickets WHERE requester_id = ? OR approver_id = ?').bind(targetId, targetId).run().catch(() => {});
  await env.DB.prepare('DELETE FROM members WHERE id = ?').bind(targetId).run();
}

export async function handleMemberRoutes(ctx) {
  const { request, env, url, pathname, method } = ctx;

  if (pathname === '/api/members' && method === 'GET') {
    const authUser = await getAuthMember(request, env);
    if (!authUser) {
      if (!isLocalHostname(url)) {
        return jsonResponse({ error: 'Authentication required' }, 401);
      }
      // Localhost dev quick-login roster (omit emails & sensitive IDs)
      const res = await env.DB.prepare(
        'SELECT id, handle, name, role, team_track, is_host, is_allowed FROM members WHERE is_allowed = 1'
      ).all();
      return jsonResponse({ members: res.results || [] });
    }
    const query = authUser.is_host
      ? 'SELECT id, handle, name, role, team_track, is_host, is_allowed, email FROM members'
      : 'SELECT id, handle, name, role, team_track, is_host, is_allowed, email FROM members WHERE is_allowed = 1';
    const res = await env.DB.prepare(query).all();
    return jsonResponse({ members: res.results || [] });
  }

  if (pathname === '/api/members/pending' && method === 'GET') {
    const member = await getAuthMember(request, env);
    if (!member || !member.is_host) return jsonResponse({ error: 'Only Team Lead can view pending access requests' }, 403);
    const res = await env.DB.prepare('SELECT id, handle, name, role, team_track, is_host, is_allowed, email FROM members WHERE is_allowed = 0 ORDER BY id DESC').all();
    return jsonResponse({ pending: res.results || [] });
  }

  if (pathname.match(/^\/api\/members\/\d+\/approve$/) && method === 'POST') {
    const member = await getAuthMember(request, env);
    if (!member || !member.is_host) return jsonResponse({ error: 'Only Team Lead can approve members' }, 403);
    const targetId = pathname.split('/')[3];
    const targetMember = await env.DB.prepare('SELECT id, name, email, role FROM members WHERE id = ?').bind(targetId).first();
    const body = await request.json().catch(() => ({}));
    const role = (body && body.role && body.role.trim()) || (targetMember?.role && targetMember.role !== 'Pending Review' ? targetMember.role : 'Engineer');
    const teamTrack = (body && body.team_track) || 'backend';
    await env.DB.prepare('UPDATE members SET is_allowed = 1, role = ?, team_track = ? WHERE id = ?').bind(role, teamTrack, targetId).run();
    await logAudit(env, member.handle, 'MEMBER_APPROVED', 'members', `Approved member #${targetId} as ${role} [${teamTrack}]`);

    let emailResult = { sent: false };
    if (targetMember?.email) {
      emailResult = await sendEmailNotification(
        env,
        targetMember.email,
        'You have been approved for Xenon',
        `Hi ${targetMember.name || 'there'},\n\nYour registration request for Xenon has been approved by ${member.name} (${role} · ${teamTrack}).\n\nSign in with Google here: ${url.origin}`
      );
    }
    return jsonResponse({ success: true, message: 'Member approved successfully', emailSent: emailResult.sent });
  }

  if (pathname.match(/^\/api\/members\/\d+\/reject$/) && method === 'POST') {
    const member = await getAuthMember(request, env);
    if (!member || !member.is_host) return jsonResponse({ error: 'Only Team Lead can reject members' }, 403);
    const targetId = parseInt(pathname.split('/')[3], 10);
    if (targetId === 1 || targetId === member.id) {
      return jsonResponse({ error: 'Host account cannot be removed or declined.' }, 400);
    }
    const targetMember = await env.DB.prepare('SELECT id, name, email FROM members WHERE id = ?').bind(targetId).first();
    try {
      await purgeMemberCascade(env, targetId, member.id);
      await logAudit(
        env,
        member.handle,
        'ACCESS_REQUEST_REJECTED',
        targetMember?.email ? targetMember.email.toLowerCase() : `member_${targetId}`,
        `Declined registration request for ${targetMember?.name || `member #${targetId}`}`
      );

      let emailResult = { sent: false };
      if (targetMember?.email) {
        emailResult = await sendEmailNotification(
          env,
          targetMember.email,
          'Xenon registration request update',
          `Hi ${targetMember.name || 'there'},\n\nYour registration request for Xenon was declined by the Team Lead.`
        );
      }
      return jsonResponse({ success: true, message: 'Access request permanently rejected', emailSent: emailResult.sent });
    } catch (err) {
      console.error('Failed to purge member:', err);
      return jsonResponse({ error: 'Database purge failed' }, 500);
    }
  }

  if (pathname === '/api/members' && method === 'POST') {
    const member = await getAuthMember(request, env);
    if (!member || !member.is_host) return jsonResponse({ error: 'Only Team Lead can register members' }, 403);
    const body = await request.json().catch(() => ({}));
    const cleanHandle = String(body.handle || '').trim();
    const cleanName = String(body.name || '').trim();
    if (!cleanHandle || !cleanName) return jsonResponse({ error: 'Member handle and name are required.' }, 400);
    const { role, team_track, email } = body;
    let res;
    try {
      res = await env.DB.prepare(
        'INSERT INTO members (handle, name, role, team_track, email, is_host, is_allowed) VALUES (?, ?, ?, ?, ?, 0, 1)'
      ).bind(cleanHandle, cleanName, role || 'Engineer', team_track || 'backend', email || null).run();
    } catch (insertErr) {
      res = await env.DB.prepare(
        'INSERT INTO members (github_numeric_id, handle, name, role, team_track, email, is_host, is_allowed) VALUES (0, ?, ?, ?, ?, ?, 0, 1)'
      ).bind(cleanHandle, cleanName, role || 'Engineer', team_track || 'backend', email || null).run();
    }
    await logAudit(env, member.handle, 'MEMBER_ADD', 'members', `Added ${cleanName} (@${cleanHandle})`);
    return jsonResponse({ success: true, id: res.meta?.last_row_id }, 201);
  }

  if (pathname.startsWith('/api/members/') && method === 'DELETE') {
    const member = await getAuthMember(request, env);
    if (!member || !member.is_host) return jsonResponse({ error: 'Only Team Lead can remove members' }, 403);
    const targetId = parseInt(pathname.split('/')[3], 10);
    if (targetId === 1 || targetId === member.id) {
      return jsonResponse({ error: 'Host account cannot be removed.' }, 400);
    }
    try {
      await purgeMemberCascade(env, targetId, member.id);
      await logAudit(env, member.handle, 'MEMBER_REMOVE', 'members', `Permanently removed member #${targetId}`);
      return jsonResponse({ success: true, message: 'Member permanently removed' });
    } catch (err) {
      console.error('Failed to remove member:', err);
      return jsonResponse({ error: 'Database purge failed' }, 500);
    }
  }

  if (pathname === '/api/members/transfer-host' && method === 'POST') {
    const member = await getAuthMember(request, env);
    if (!member || !member.is_host) return jsonResponse({ error: 'Only current Team Host can transfer host authority' }, 403);
    const parsed = await readJsonBody(request);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    const targetId = parseInt(body.target_member_id, 10);
    if (!targetId) return jsonResponse({ error: 'target_member_id is required' }, 400);
    if (targetId === member.id) return jsonResponse({ error: 'You are already the Team Host' }, 400);

    const targetMember = await env.DB.prepare('SELECT id, name, handle, is_allowed FROM members WHERE id = ?').bind(targetId).first();
    if (!targetMember || targetMember.is_allowed !== 1) return jsonResponse({ error: 'Target member not found or not allowed' }, 404);

    const newRole = (body.new_role && body.new_role.trim()) || 'Software Engineer';
    const newTrack = (body.new_track && ['frontend', 'backend'].includes(body.new_track)) ? body.new_track : 'backend';

    await env.DB.batch([
      env.DB.prepare("UPDATE members SET is_host = 1, role = 'Team Host & Lead', team_track = 'lead' WHERE id = ?").bind(targetId),
      env.DB.prepare('UPDATE members SET is_host = 0, role = ?, team_track = ? WHERE id = ?').bind(newRole, newTrack, member.id),
      env.DB.prepare('DELETE FROM sessions WHERE member_id = ?').bind(targetId)
    ]);

    await logAudit(env, member.handle, 'TRANSFER_HOST', 'members', `Transferred Team Host authority to ${targetMember.name} (@${targetMember.handle}). Former host role: ${newRole} [${newTrack}]`);
    return jsonResponse({ success: true, message: `Host authority transferred to ${targetMember.name}` });
  }

  if (pathname.match(/^\/api\/members\/\d+$/) && method === 'PATCH') {
    const member = await getAuthMember(request, env);
    if (!member || !member.is_host) return jsonResponse({ error: 'Only Team Lead can edit member roles' }, 403);
    const targetId = parseInt(pathname.split('/')[3], 10);
    const parsed = await readJsonBody(request);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    const { role, team_track } = body;
    const targetMember = await env.DB.prepare('SELECT * FROM members WHERE id = ?').bind(targetId).first();
    if (!targetMember) return jsonResponse({ error: 'Member not found' }, 404);
    const updatedRole = (role && role.trim()) || targetMember.role;
    const updatedTrack = (team_track && ['frontend', 'backend', 'lead'].includes(team_track)) ? team_track : targetMember.team_track;
    await env.DB.prepare('UPDATE members SET role = ?, team_track = ? WHERE id = ?').bind(updatedRole, updatedTrack, targetId).run();
    await logAudit(env, member.handle, 'MEMBER_ROLE_UPDATED', 'members', `Updated ${targetMember.name} (@${targetMember.handle}) to ${updatedRole} [${updatedTrack}]`);
    return jsonResponse({ success: true, message: 'Member updated' });
  }

  return null;
}
