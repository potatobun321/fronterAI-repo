// ==============================================================================
// XENON — CLOUDFLARE WORKER & PAGES FUNCTIONS EDGE ROUTER
// ==============================================================================

import { jsonResponse, parseCookies, isLocalHostname, verifySameOrigin } from './lib/http.js';
import { ensureSchema } from './lib/schema.js';
import { handleAuthRoutes } from './routes/auth.js';
import { handleDashboardRoutes } from './routes/dashboard.js';
import { handleMemberRoutes } from './routes/members.js';
import { handleTaskRoutes } from './routes/tasks.js';
import { handlePlanRoutes } from './routes/plans.js';
import { handleMeetingRoutes } from './routes/meetings.js';
import { handleVotingRoutes } from './routes/voting.js';
import { handleTaskletRoutes } from './routes/tasklets.js';
import { handleGovernanceRoutes } from './routes/governance.js';
import { handleAiRoutes } from './routes/ai.js';

const ROUTE_HANDLERS = [
  handleAuthRoutes,
  handleDashboardRoutes,
  handleMemberRoutes,
  handlePlanRoutes,
  handleTaskRoutes,
  handleMeetingRoutes,
  handleVotingRoutes,
  handleTaskletRoutes,
  handleGovernanceRoutes,
  handleAiRoutes
];

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const pathname = url.pathname;
  const method = request.method;
  const cookies = parseCookies(request);

  if (method === 'OPTIONS') {
    const allowedOrigin = env.BASE_URL || url.origin;
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': allowedOrigin,
        'Access-Control-Allow-Credentials': 'true',
        'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'Vary': 'Origin'
      }
    });
  }

  if (pathname === '/api/health' && method === 'GET') {
    return jsonResponse({ ok: true, db: Boolean(env.DB) });
  }

  if (!verifySameOrigin(request, url, env)) {
    return jsonResponse({ error: 'Cross-origin request rejected' }, 403);
  }

  if (!env.DB) {
    return jsonResponse({
      error: 'Cloudflare D1 binding [DB] is missing. Please add it in Cloudflare Worker Settings > Bindings.'
    }, 500);
  }

  await ensureSchema(env);

  try {
    const ctx = { request, env, url, pathname, method, cookies };
    for (const handler of ROUTE_HANDLERS) {
      const res = await handler(ctx);
      if (res) return res;
    }
    return jsonResponse({ error: 'Not Found', path: pathname }, 404);
  } catch (err) {
    console.error('Edge Function unhandled error:', err);
    const msg = isLocalHostname(url) ? (err.message || 'Internal Server Error') : 'Internal Server Error';
    return jsonResponse({ error: msg }, 500);
  }
}
