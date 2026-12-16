export function jsonResponse(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers }
  });
}

export function parseCookies(request) {
  const cookieHeader = request.headers.get('Cookie') || '';
  const cookies = {};
  cookieHeader.split(';').forEach(cookie => {
    const parts = cookie.split('=');
    if (parts.length >= 2) {
      cookies[parts[0].trim()] = decodeURIComponent(parts.slice(1).join('=').trim());
    }
  });
  return cookies;
}

export function isLocalHostname(url) {
  return Boolean(url && (url.hostname === 'localhost' || url.hostname === '127.0.0.1'));
}

export async function readJsonBody(request) {
  try {
    const data = await request.json();
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { ok: false, response: jsonResponse({ error: 'Invalid JSON object payload' }, 400) };
    }
    return { ok: true, data };
  } catch {
    return { ok: false, response: jsonResponse({ error: 'Malformed JSON payload' }, 400) };
  }
}

export function verifySameOrigin(request, url, env) {
  const method = request.method;
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  const authHeader = request.headers.get('Authorization') || request.headers.get('authorization') || '';
  if (authHeader.startsWith('Bearer ')) return true;
  const cookies = parseCookies(request);
  if (!cookies.frontier_session) return true;

  const origin = request.headers.get('Origin');
  const referer = request.headers.get('Referer');
  const allowedOrigins = new Set([url.origin]);
  if (env?.BASE_URL) {
    try {
      allowedOrigins.add(new URL(env.BASE_URL).origin);
    } catch {}
  }
  if (origin) {
    return allowedOrigins.has(origin);
  }
  if (referer) {
    try {
      return allowedOrigins.has(new URL(referer).origin);
    } catch {
      return false;
    }
  }
  return true;
}
