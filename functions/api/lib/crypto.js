import { isLocalHostname } from './http.js';

export async function hmacSha256(secret, message) {
  if (!secret || typeof secret !== 'string') {
    throw new Error('HMAC secret is required.');
  }
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return Array.from(new Uint8Array(signature)).map(b => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256(message) {
  const enc = new TextEncoder();
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(message));
  return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
}

export function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const enc = new TextEncoder();
  const bufA = enc.encode(a);
  const bufB = enc.encode(b);
  if (bufA.length !== bufB.length) return false;
  let diff = 0;
  for (let i = 0; i < bufA.length; i++) {
    diff |= bufA[i] ^ bufB[i];
  }
  return diff === 0;
}

export function getVotingSecret(env, url) {
  if (env && env.VOTING_SECRET && String(env.VOTING_SECRET).trim()) {
    return String(env.VOTING_SECRET).trim();
  }
  if (isLocalHostname(url)) {
    return 'local-dev-voting-secret-32-chars-minimum';
  }
  throw new Error('VOTING_SECRET is required in Cloudflare Worker production environment.');
}

export function getOAuthSecret(env, url) {
  const secret = (env && (env.JWT_SECRET || env.GOOGLE_CLIENT_SECRET))
    ? String(env.JWT_SECRET || env.GOOGLE_CLIENT_SECRET).trim()
    : '';
  if (secret) return secret;
  if (isLocalHostname(url)) {
    return 'local-dev-oauth-secret-32-chars-minimum';
  }
  throw new Error('GOOGLE_CLIENT_SECRET (or JWT_SECRET) is required in production.');
}

export async function createSignedState(secret) {
  const nonce = crypto.randomUUID().replace(/-/g, '');
  const ts = Date.now().toString();
  const sig = await hmacSha256(secret, `${nonce}.${ts}`);
  return `${nonce}.${ts}.${sig}`;
}

export async function verifySignedState(secret, stateToken) {
  if (!stateToken || typeof stateToken !== 'string') return false;
  const parts = stateToken.split('.');
  if (parts.length !== 3) return false;
  const [nonce, tsStr, sig] = parts;
  const ts = parseInt(tsStr, 10);
  if (isNaN(ts)) return false;
  // 15-minute validity window
  if (Date.now() - ts > 15 * 60 * 1000 || ts > Date.now() + 60 * 1000) return false;
  const expectedSig = await hmacSha256(secret, `${nonce}.${tsStr}`);
  return constantTimeEqual(sig, expectedSig);
}
