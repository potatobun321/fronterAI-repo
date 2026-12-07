import { parseCookies } from './http.js';

export function isHostMember(member) {
  if (!member) return false;
  return Number(member.is_host) === 1;
}

export async function hasActiveApprovedTicket(env, memberId, scopes = []) {
  if (!env?.DB || !memberId || !Array.isArray(scopes) || scopes.length === 0) return null;
  const placeholders = scopes.map(() => '?').join(',');
  try {
    return await env.DB.prepare(`
      SELECT id, scope, expires_at
      FROM access_tickets
      WHERE requester_id = ?
        AND scope IN (${placeholders})
        AND status = 'APPROVED'
        AND (expires_at IS NULL OR expires_at > datetime('now'))
      ORDER BY id DESC LIMIT 1
    `).bind(memberId, ...scopes).first();
  } catch {
    return null;
  }
}

export async function resolveMemberId(env, identifier) {
  if (!identifier) return null;
  const str = String(identifier).trim();
  const handleMatch = str.match(/@([a-zA-Z0-9_.-]+)/);
  if (handleMatch) {
    const h = handleMatch[1].toLowerCase();
    const byHandle = await env.DB.prepare('SELECT id FROM members WHERE is_allowed = 1 AND LOWER(handle) = ? LIMIT 1').bind(h).first();
    if (byHandle) return byHandle.id;
  }
  const cleanName = str.replace(/\([^)]*\)/g, '').replace(/^@/, '').trim().toLowerCase();
  if (!cleanName) return null;
  const exact = await env.DB.prepare('SELECT id FROM members WHERE is_allowed = 1 AND (LOWER(handle) = ? OR LOWER(name) = ?) LIMIT 1')
    .bind(cleanName, cleanName).first();
  if (exact) return exact.id;
  const fuzzy = await env.DB.prepare('SELECT id FROM members WHERE is_allowed = 1 AND (LOWER(handle) LIKE ? OR LOWER(name) LIKE ?) LIMIT 1')
    .bind(`%${cleanName}%`, `%${cleanName}%`).first();
  return fuzzy ? fuzzy.id : null;
}

export async function getAuthMember(request, env) {
  const authHeader = request.headers.get('Authorization') || request.headers.get('authorization') || '';
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
  const cookies = parseCookies(request);
  const token = bearerToken || cookies.frontier_session;
  if (!token || !env.DB) return null;
  try {
    const nowIso = new Date().toISOString();
    const session = await env.DB.prepare(
      "SELECT member_id FROM sessions WHERE token = ? AND (expires_at > datetime('now') OR expires_at > ?)"
    ).bind(token, nowIso).first();
    if (!session || !session.member_id) return null;

    let member = await env.DB.prepare(
      'SELECT * FROM members WHERE id = ? AND is_allowed = 1'
    ).bind(session.member_id).first();
    if (!member && session.member_id === 1) {
      const hostEmail = (env && env.HOST_EMAIL) ? env.HOST_EMAIL.toLowerCase().trim() : null;
      const hostGithubId = (env && env.HOST_GITHUB_ID) ? Number(env.HOST_GITHUB_ID) : null;
      const hostHandle = (env && env.HOST_HANDLE) ? env.HOST_HANDLE.trim() : 'host';
      const hostName = (env && env.HOST_NAME) ? env.HOST_NAME.trim() : 'Team Host';
      try {
        await env.DB.prepare(`
          INSERT OR IGNORE INTO members (id, github_numeric_id, handle, name, role, team_track, email, is_host, is_allowed)
          VALUES (1, ?, ?, ?, 'Team Host & Lead', 'lead', ?, 1, 1)
        `).bind(hostGithubId, hostHandle, hostName, hostEmail).run();
        if (hostEmail) {
          await env.DB.prepare("UPDATE members SET is_host = 1, is_allowed = 1, email = ? WHERE id = 1").bind(hostEmail).run();
        } else {
          await env.DB.prepare("UPDATE members SET is_host = 1, is_allowed = 1 WHERE id = 1").run();
        }
        member = await env.DB.prepare('SELECT * FROM members WHERE id = 1 AND is_allowed = 1').first();
      } catch (e) { }
    }
    if (member) {
      member.is_host = isHostMember(member) ? 1 : 0;
    }
    return member || null;
  } catch (err) {
    console.error('Session auth error:', err);
    return null;
  }
}
