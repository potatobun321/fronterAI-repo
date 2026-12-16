// ==============================================================================
// FRONTIER AI — CLOUDFLARE WORKER & STATIC ASSETS ENTRY POINT (v1.0.2)
// ==============================================================================

import { onRequest } from './functions/api/[[catchall]].js';
import { logAudit } from './functions/api/lib/audit.js';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Route API requests to the serverless edge router
    if (url.pathname.startsWith('/api/')) {
      return onRequest({ request, env, params: {}, ctx });
    }

    // Serve public Privacy Policy page for Google OAuth verification
    if (url.pathname === '/privacy') {
      const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Privacy Policy — Frontier AI / Xenon</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 720px; margin: 48px auto; padding: 0 20px; line-height: 1.6; color: #1f2937; }
    h1 { font-size: 1.6rem; margin-bottom: 8px; }
    h2 { font-size: 1.1rem; margin-top: 24px; }
    a { color: #2563eb; }
  </style>
</head>
<body>
  <h1>Privacy Policy — Frontier AI Collective (Xenon)</h1>
  <p><strong>Last updated:</strong> December 7, 2026</p>
  <p>Frontier AI Collective uses Google OAuth 2.0 solely to authenticate authorized members and access applicants to the Xenon team workspace.</p>
  <h2>Information We Collect</h2>
  <p>When you sign in with Google, we receive your Google account identifier (<code>sub</code>), name, and email address. We do not access your Gmail messages, contacts, Drive files, or other Google services.</p>
  <h2>How We Use Information</h2>
  <p>Your name and email are used only to verify workspace allowlist membership, maintain your login session cookie, and attribute sprint tasks and peer reviews inside the team workspace.</p>
  <h2>Contact</h2>
  <p>For questions or data removal requests, contact <a href="mailto:kart123.san@gmail.com">kart123.san@gmail.com</a>.</p>
  <p><a href="/">← Back to Frontier AI</a></p>
</body>
</html>`;
      return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }

    // Serve static assets from dist/ via Cloudflare Assets binding
    if (env.ASSETS) {
      const assetRes = await env.ASSETS.fetch(request);
      if (url.pathname.startsWith('/assets/') && assetRes.ok) {
        const cached = new Response(assetRes.body, assetRes);
        cached.headers.set('Cache-Control', 'public, max-age=31536000, immutable');
        return cached;
      }
      return assetRes;
    }

    return new Response('Not Found', { status: 404 });
  },

  async scheduled(event, env) {
    if (!env.DB) return;
    try {
      const openTasks = await env.DB.prepare("SELECT COUNT(*) as cnt FROM tasks WHERE status != 'COMPLETED'").first();
      const pendingVerify = await env.DB.prepare("SELECT COUNT(*) as cnt FROM access_tickets WHERE scope = 'SPRINT_VERIFY' AND status = 'PENDING_APPROVAL'").first();
      await logAudit(
        env,
        'oracle_cron',
        'DAILY_STANDUP_BRIEF',
        'workspace',
        `Scheduled brief: ${openTasks?.cnt || 0} active sprint tasks, ${pendingVerify?.cnt || 0} deliverables awaiting 2-peer verification.`,
        'SUCCESS'
      );
    } catch (err) {
      console.error('Scheduled standup brief error:', err);
    }
  }
};
