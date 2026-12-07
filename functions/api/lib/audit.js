import { sha256 } from './crypto.js';

export async function computeAuditHash(prevHash, timestamp, actorHandle, action, target, details, status) {
  const payload = `${prevHash || 'GENESIS'}|${timestamp}|${actorHandle}|${action}|${target}|${details || ''}|${status}`;
  return sha256(payload);
}

// Serialize audit writes within an isolate so concurrent requests don't fork prev_hash
let auditQueue = Promise.resolve();

export function logAudit(env, actorHandle, action, target, details, status = 'SUCCESS') {
  if (!env.DB) return Promise.resolve();
  const task = auditQueue.then(async () => {
    try {
      const timestamp = new Date().toISOString();
      const prev = await env.DB.prepare('SELECT entry_hash FROM audit_events ORDER BY id DESC LIMIT 1').first();
      const prevHash = prev?.entry_hash || 'GENESIS';
      const entryHash = await computeAuditHash(prevHash, timestamp, actorHandle, action, target, details, status);
      await env.DB.prepare(
        'INSERT INTO audit_events (timestamp, actor_handle, action, target, details, status, prev_hash, entry_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      ).bind(timestamp, actorHandle, action, target, details, status, prevHash, entryHash).run();
    } catch (e) {
      console.error('Audit log error:', e);
    }
  });
  auditQueue = task.catch(() => {});
  return task;
}
