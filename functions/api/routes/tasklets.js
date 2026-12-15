import { jsonResponse } from '../lib/http.js';
import { getAuthMember } from '../lib/auth.js';
import { logAudit } from '../lib/audit.js';

export async function handleTaskletRoutes(ctx) {
  const { request, env, url, pathname, method } = ctx;

  if (pathname === '/api/tasklets' && method === 'GET') {
    const member = await getAuthMember(request, env);
    if (!member) return jsonResponse({ error: 'Authentication required' }, 401);

    const memberId = member.id;
    const filterType = url.searchParams.get('type');

    let query = `
      SELECT t.*, 
        s.handle as sender_handle, s.name as sender_name, 
        r.handle as receiver_handle, r.name as receiver_name
      FROM tasklets t 
      LEFT JOIN members s ON t.sender_id = s.id 
      LEFT JOIN members r ON t.receiver_id = r.id
      WHERE (t.sender_id = ? OR t.receiver_id = ?)
    `;
    const params = [memberId, memberId];
    if (filterType) {
      query += " AND (t.type = ? OR (t.type IS NULL AND ? = 'TASKLET'))";
      params.push(filterType, filterType);
    }
    query += ' ORDER BY t.id DESC';

    const res = await env.DB.prepare(query).bind(...params).all();

    const items = (res.results || []).map(item => {
      if (item.is_anonymous && item.receiver_id === memberId && item.sender_id !== memberId) {
        const { sender_id, ...safeItem } = item;
        return {
          ...safeItem,
          sender_name: 'Anonymous Teammate',
          sender_handle: 'anonymous'
        };
      }
      return item;
    });

    return jsonResponse({ tasklets: items });
  }

  if (pathname === '/api/tasklets' && method === 'POST') {
    const member = await getAuthMember(request, env);
    if (!member) return jsonResponse({ error: 'Unauthorized' }, 401);
    const { receiver_id, title, description, type, category, is_anonymous } = await request.json();
    const itemType = type || 'TASKLET';
    const itemCategory = category || (itemType === 'FEEDBACK' ? 'KUDOS' : 'GENERAL');
    const isAnon = is_anonymous ? 1 : 0;

    const res = await env.DB.prepare(
      "INSERT INTO tasklets (sender_id, receiver_id, title, description, status, type, category, is_anonymous, created_at, updated_at) VALUES (?, ?, ?, ?, 'PENDING', ?, ?, ?, datetime('now'), datetime('now'))"
    ).bind(member.id, receiver_id, title, description || '', itemType, itemCategory, isAnon).run();

    await logAudit(env, isAnon ? 'ANONYMOUS' : member.handle, itemType === 'FEEDBACK' ? 'FEEDBACK_SHARE' : 'TASKLET_CREATE', 'tasklets', `Sent ${itemType.toLowerCase()} to member #${receiver_id}`);
    return jsonResponse({ success: true, id: res.meta?.last_row_id }, 201);
  }

  if (pathname.startsWith('/api/tasklets/') && method === 'PATCH') {
    const member = await getAuthMember(request, env);
    if (!member) return jsonResponse({ error: 'Unauthorized' }, 401);
    const id = parseInt(pathname.split('/')[3], 10);
    const tasklet = await env.DB.prepare('SELECT * FROM tasklets WHERE id = ?').bind(id).first();
    if (!tasklet) return jsonResponse({ error: 'Tasklet not found' }, 404);
    if (tasklet.sender_id !== member.id && tasklet.receiver_id !== member.id && !member.is_host) {
      return jsonResponse({ error: 'Forbidden: Only sender, recipient, or Host can update this tasklet.' }, 403);
    }
    const { status } = await request.json();
    await env.DB.prepare("UPDATE tasklets SET status = ?, updated_at = datetime('now') WHERE id = ?").bind(status, id).run();
    return jsonResponse({ success: true });
  }

  if (pathname.startsWith('/api/tasklets/') && method === 'DELETE') {
    const member = await getAuthMember(request, env);
    if (!member) return jsonResponse({ error: 'Unauthorized' }, 401);
    const id = parseInt(pathname.split('/')[3], 10);
    const tasklet = await env.DB.prepare('SELECT * FROM tasklets WHERE id = ?').bind(id).first();
    if (!tasklet) return jsonResponse({ error: 'Tasklet not found' }, 404);
    if (tasklet.sender_id !== member.id && tasklet.receiver_id !== member.id && !member.is_host) {
      return jsonResponse({ error: 'Forbidden: Only sender, recipient, or Host can delete this tasklet.' }, 403);
    }
    await env.DB.prepare('DELETE FROM tasklets WHERE id = ?').bind(id).run();
    await logAudit(env, member.handle, 'DELETE_TASKLET', `tasklet_${id}`, `Deleted tasklet "${tasklet.title}"`);
    return jsonResponse({ success: true, message: 'Tasklet deleted.' });
  }

  return null;
}
