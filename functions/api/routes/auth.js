import { jsonResponse, isLocalHostname } from '../lib/http.js';
import { getOAuthSecret, createSignedState, verifySignedState, constantTimeEqual } from '../lib/crypto.js';
import { getAuthMember } from '../lib/auth.js';
import { logAudit } from '../lib/audit.js';
import { sendEmailNotification } from '../lib/email.js';

export async function handleAuthRoutes(ctx) {
  const { request, env, url, pathname, method, cookies } = ctx;

  if ((pathname === '/api/auth/current' || pathname === '/api/auth/session') && method === 'GET') {
    const member = await getAuthMember(request, env);
    const authHeader = request.headers.get('Authorization') || request.headers.get('authorization') || '';
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
    const token = bearerToken || cookies.frontier_session || null;
    return jsonResponse({
      authenticated: !!member,
      member: member || null,
      user: member || null,
      token: member ? token : null,
      oauthConfigured: !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET)
    });
  }

  if (pathname === '/api/auth/google' && method === 'GET') {
    const clientId = env.GOOGLE_CLIENT_ID;
    if (!clientId) return jsonResponse({ error: 'GOOGLE_CLIENT_ID not configured on Cloudflare' }, 500);

    const secret = getOAuthSecret(env, url);
    const state = await createSignedState(secret);
    const redirectUri = `${url.origin}/api/auth/google/callback`;
    const googleUrl = `https://accounts.google.com/o/oauth2/v2/auth?` +
      `client_id=${clientId}` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}` +
      `&response_type=code` +
      `&scope=${encodeURIComponent('openid email profile')}` +
      `&access_type=offline` +
      `&state=${state}`;

    const secureFlag = url.protocol === 'https:' ? '; Secure' : '';
    const headers = new Headers();
    headers.set('Location', googleUrl);
    headers.append('Set-Cookie', `oauth_state=${state}; Path=/; HttpOnly${secureFlag}; SameSite=Lax; Max-Age=900`);

    return new Response(null, { status: 302, headers });
  }

  if (pathname === '/api/auth/google/callback' && method === 'GET') {
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    const oauthError = url.searchParams.get('error');

    if (oauthError) {
      await logAudit(env, 'anonymous', 'OAUTH_PROVIDER_ERROR', 'auth', `Google OAuth returned error: ${oauthError}`, 'DENIED');
      return new Response(null, { status: 302, headers: { 'Location': `${url.origin}/?error=${encodeURIComponent(oauthError)}` } });
    }

    const secret = getOAuthSecret(env, url);
    const sigValid = await verifySignedState(secret, state);
    const cookieMatches = !cookies.oauth_state || constantTimeEqual(state || '', cookies.oauth_state);

    if (!state || !sigValid || !cookieMatches) {
      await logAudit(env, 'anonymous', 'OAUTH_CSRF_FAILED', 'auth', 'Google OAuth state mismatch or expired', 'DENIED');
      return new Response(null, { status: 302, headers: { 'Location': `${url.origin}/?error=csrf_state_mismatch` } });
    }

    const clientId = env.GOOGLE_CLIENT_ID;
    if (!clientId || !env.GOOGLE_CLIENT_SECRET) {
      return new Response(null, { status: 302, headers: { 'Location': `${url.origin}/?error=oauth_not_configured` } });
    }

    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        redirect_uri: `${url.origin}/api/auth/google/callback`,
        grant_type: 'authorization_code'
      }).toString()
    });
    const tokenData = await tokenRes.json();
    if (!tokenData.access_token) {
      await logAudit(env, 'anonymous', 'OAUTH_TOKEN_EXCHANGE_FAILED', 'auth', `Google token exchange failed: ${tokenData.error || 'no_access_token'}`, 'DENIED');
      return new Response(null, { status: 302, headers: { 'Location': `${url.origin}/?error=token_exchange_failed` } });
    }

    const userRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { 'Authorization': `Bearer ${tokenData.access_token}` }
    });
    const googleUser = await userRes.json();
    const googleSub = googleUser.sub;
    const googleEmail = googleUser.email;
    const googleName = googleUser.name || googleUser.given_name || (googleEmail ? googleEmail.split('@')[0] : 'Member');

    let member = null;
    const hostEmailClean = (env && env.HOST_EMAIL) ? env.HOST_EMAIL.toLowerCase().trim() : '';
    const isHostEmail = Boolean(googleEmail && hostEmailClean && googleEmail.toLowerCase() === hostEmailClean);

    if (isHostEmail) {
      try {
        member = await env.DB.prepare('SELECT * FROM members WHERE is_host = 1 OR id = 1').first();
        if (member) {
          try {
            await env.DB.prepare('UPDATE members SET name = ?, email = ?, google_sub = ?, is_host = 1, is_allowed = 1 WHERE id = ?')
              .bind(googleName, googleEmail, googleSub, member.id).run();
            member = await env.DB.prepare('SELECT * FROM members WHERE id = ?').bind(member.id).first();
          } catch (err) { }
        }
      } catch (e) { }
    }

    if (!member) {
      try {
        member = await env.DB.prepare('SELECT * FROM members WHERE google_sub = ?').bind(googleSub).first();
        if (member) {
          await env.DB.prepare('UPDATE members SET name = COALESCE(?, name), email = COALESCE(email, ?) WHERE id = ?')
            .bind(googleName, googleEmail || null, member.id).run();
          member = await env.DB.prepare('SELECT * FROM members WHERE id = ?').bind(member.id).first();
        }
      } catch (e) { }
    }

    if (!member && googleEmail) {
      try {
        member = await env.DB.prepare('SELECT * FROM members WHERE LOWER(email) = LOWER(?) ORDER BY is_allowed DESC').bind(googleEmail).first();
      } catch (e) { }
    }
    if (member && googleSub && !member.google_sub) {
      try {
        await env.DB.prepare('UPDATE members SET name = COALESCE(?, name), google_sub = COALESCE(google_sub, ?), email = COALESCE(email, ?) WHERE id = ?')
          .bind(googleName, googleSub, googleEmail || null, member.id).run();
      } catch (e) { }
    }

    if (!member) {
      const baseHandle = (googleEmail ? googleEmail.split('@')[0] : 'user').replace(/[^a-zA-Z0-9_]/g, '').slice(0, 26) || 'user';
      let cleanHandle = baseHandle;
      try {
        const handleExists = await env.DB.prepare('SELECT id FROM members WHERE LOWER(handle) = LOWER(?)').bind(cleanHandle).first();
        if (handleExists) {
          cleanHandle = `${baseHandle}_${Math.floor(100 + Math.random() * 900)}`;
        }
      } catch (e) { }
      const displayName = googleUser.name || googleUser.given_name || cleanHandle;
      try {
        await env.DB.prepare(`
          INSERT INTO members (handle, name, role, team_track, email, google_sub, is_host, is_allowed)
          VALUES (?, ?, 'Pending Review', 'unassigned', ?, ?, 0, 0)
        `).bind(cleanHandle, displayName, googleEmail, googleSub).run();
      } catch (e) {
        try {
          await env.DB.prepare(`
            INSERT INTO members (github_numeric_id, handle, name, role, team_track, email, google_sub, is_host, is_allowed)
            VALUES (0, ?, ?, 'Pending Review', 'unassigned', ?, ?, 0, 0)
          `).bind(cleanHandle, displayName, googleEmail, googleSub).run();
        } catch (e2) { }
      }

      await logAudit(env, `google_${googleEmail}`, 'ACCESS_REQUEST_SUBMITTED', 'auth',
        `New user ${displayName} (${googleEmail}) requested access to workspace. Queued for Host approval.`, 'SUCCESS');

      return new Response(null, { status: 302, headers: { 'Location': `${url.origin}/?auth=pending_approval&email=${encodeURIComponent(googleEmail || '')}` } });
    }

    if (!member.is_allowed) {
      await logAudit(env, member.handle, 'LOGIN_AWAITING_APPROVAL', 'auth',
        `User ${member.name} (${googleEmail}) attempted login while access request is awaiting Host approval.`, 'PENDING');
      return new Response(null, { status: 302, headers: { 'Location': `${url.origin}/?auth=pending_approval&email=${encodeURIComponent(googleEmail || '')}` } });
    }

    const sessionToken = crypto.randomUUID() + '-' + crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 86400000 * 30).toISOString();
    await env.DB.prepare("INSERT INTO sessions (token, member_id, created_at, expires_at) VALUES (?, ?, datetime('now'), ?)")
      .bind(sessionToken, member.id, expiresAt).run();
    await logAudit(env, member.handle, 'OAUTH_LOGIN_SUCCESS', 'auth',
      `Google OAuth login: ${member.name} (${googleEmail}). Role: ${member.is_host ? 'AUTHORATOR' : 'PARTICIPANT'}.`, 'SUCCESS');

    const secureFlag = url.protocol === 'https:' ? '; Secure' : '';
    const headers = new Headers();
    headers.set('Location', `${url.origin}/?auth=oauth_success`);
    headers.append('Set-Cookie', `frontier_session=${sessionToken}; Path=/; HttpOnly${secureFlag}; SameSite=Lax; Max-Age=2592000`);
    headers.append('Set-Cookie', `oauth_state=; Path=/; HttpOnly${secureFlag}; SameSite=Lax; Max-Age=0`);

    return new Response(null, { status: 302, headers });
  }

  if (pathname === '/api/auth/logout' && method === 'POST') {
    const authHeader = request.headers.get('Authorization') || request.headers.get('authorization') || '';
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
    const token = bearerToken || cookies.frontier_session;
    if (token) {
      await env.DB.prepare('DELETE FROM sessions WHERE token = ?').bind(token).run();
    }
    const secureFlag = url.protocol === 'https:' ? '; Secure' : '';
    const headers = new Headers();
    headers.set('Content-Type', 'application/json');
    headers.append('Set-Cookie', `frontier_session=; Path=/; HttpOnly${secureFlag}; SameSite=Lax; Max-Age=0`);
    return new Response(JSON.stringify({ success: true }), { status: 200, headers });
  }

  if (pathname === '/api/auth/apply' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const cleanName = String(body.name || '').trim();
    const cleanEmail = String(body.email || '').trim().toLowerCase();
    const cleanRole = String(body.role || 'Contributor').trim().slice(0, 60);
    const validTrack = ['frontend', 'backend'].includes(body.team_track) ? body.team_track : 'backend';

    if (!cleanName || !cleanEmail || !cleanEmail.includes('@') || cleanEmail.length < 5) {
      return jsonResponse({ error: 'Valid name and email address are required.' }, 400);
    }

    const existing = await env.DB.prepare('SELECT id, is_allowed, name FROM members WHERE LOWER(email) = LOWER(?)').bind(cleanEmail).first();
    if (existing) {
      if (existing.is_allowed === 1) {
        return jsonResponse({ status: 'APPROVED', message: 'This email is already approved. Please sign in with Google.' });
      }
      return jsonResponse({ status: 'PENDING', message: 'Your registration request is already pending Team Lead approval.' });
    }

    const baseHandle = (cleanEmail.split('@')[0] || 'user').replace(/[^a-zA-Z0-9_]/g, '').slice(0, 26) || 'user';
    let uniqueHandle = baseHandle;
    const handleExists = await env.DB.prepare('SELECT id FROM members WHERE LOWER(handle) = LOWER(?)').bind(uniqueHandle).first();
    if (handleExists) {
      uniqueHandle = `${baseHandle}_${Math.floor(100 + Math.random() * 900)}`;
    }

    try {
      await env.DB.prepare(`
        INSERT INTO members (handle, name, role, team_track, email, is_host, is_allowed)
        VALUES (?, ?, ?, ?, ?, 0, 0)
      `).bind(uniqueHandle, cleanName, cleanRole, validTrack, cleanEmail).run();
    } catch (e) {
      await env.DB.prepare(`
        INSERT INTO members (github_numeric_id, handle, name, role, team_track, email, is_host, is_allowed)
        VALUES (0, ?, ?, ?, ?, ?, 0, 0)
      `).bind(uniqueHandle, cleanName, cleanRole, validTrack, cleanEmail).run();
    }

    await logAudit(env, `apply_${cleanEmail}`, 'ACCESS_REQUEST_SUBMITTED', 'auth_allowlist',
      `${cleanName} (${cleanEmail}) applied for ${cleanRole} [${validTrack}]. Queued for Team Lead approval.`, 'PENDING');

    if (env.HOST_EMAIL) {
      await sendEmailNotification(
        env,
        env.HOST_EMAIL,
        `[Xenon] New registration request from ${cleanName}`,
        `${cleanName} (${cleanEmail}) applied to join Xenon as ${cleanRole} (${validTrack}).\n\nReview and approve/decline in Team & Peers: ${url.origin}`
      );
    }

    return jsonResponse({
      status: 'PENDING',
      message: 'Registration request submitted! The Team Lead has been notified.'
    }, 201);
  }

  if (pathname === '/api/auth/application-status' && method === 'GET') {
    const email = String(url.searchParams.get('email') || '').trim().toLowerCase();
    if (!email || !email.includes('@')) {
      return jsonResponse({ error: 'Valid email is required.' }, 400);
    }
    const member = await env.DB.prepare('SELECT is_allowed, role FROM members WHERE LOWER(email) = LOWER(?)').bind(email).first();
    if (member) {
      return jsonResponse({
        status: member.is_allowed === 1 ? 'APPROVED' : 'PENDING',
        role: member.role
      });
    }
    const rejected = await env.DB.prepare(
      "SELECT id FROM audit_events WHERE action = 'ACCESS_REQUEST_REJECTED' AND target = ? ORDER BY id DESC LIMIT 1"
    ).bind(email).first();
    if (rejected) {
      return jsonResponse({ status: 'REJECTED' });
    }
    return jsonResponse({ status: 'NOT_FOUND' });
  }

  if (pathname === '/api/auth/login-as' && method === 'POST') {
    if (!isLocalHostname(url)) {
      return jsonResponse({ error: 'Not found' }, 404);
    }
    const body = await request.json().catch(() => ({}));
    const { member_id, email, github_numeric_id } = body;
    let target = null;
    if (member_id) {
      target = await env.DB.prepare('SELECT * FROM members WHERE id = ?').bind(member_id).first();
    } else if (email) {
      target = await env.DB.prepare('SELECT * FROM members WHERE LOWER(email) = LOWER(?)').bind(email).first();
    } else if (github_numeric_id !== undefined && github_numeric_id !== null) {
      target = await env.DB.prepare('SELECT * FROM members WHERE github_numeric_id = ?').bind(github_numeric_id).first();
    }
    if (!target || !target.is_allowed) {
      return jsonResponse({ error: 'Access Denied: Account is not in the Frontier AI membership allowlist.' }, 403);
    }
    const sessionToken = crypto.randomUUID() + crypto.randomUUID().replace(/-/g, '');
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    await env.DB.prepare(
      "INSERT INTO sessions (token, member_id, created_at, expires_at) VALUES (?, ?, datetime('now'), ?)"
    ).bind(sessionToken, target.id, expiresAt).run();
    await logAudit(env, target.handle, 'LOGIN_SUCCESS', 'auth_session', `Local wrangler dev login as ${target.name}.`);
    const headers = new Headers();
    headers.set('Content-Type', 'application/json');
    headers.append('Set-Cookie', `frontier_session=${sessionToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`);
    return new Response(JSON.stringify({ user: target, token: sessionToken, message: 'Logged in successfully' }), { status: 200, headers });
  }

  return null;
}
