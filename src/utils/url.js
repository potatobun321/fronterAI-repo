/**
 * Normalize user-entered external URLs and allow only http/https schemes.
 * Returns null for empty strings, non-URL text, or unsafe schemes (e.g. javascript:).
 */
export function normalizeExternalUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;

  let candidate = trimmed;
  if (!/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(candidate)) {
    // Only auto-prepend https:// for hostnames with an alphabetic TLD (avoids e.g. "v1.0")
    if (!/^(?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}(?::\d+)?(?:[/?#].*)?$/.test(candidate)) {
      return null;
    }
    candidate = `https://${candidate}`;
  }

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * True when running on local dev hostnames (localhost / 127.0.0.1).
 */
export function isLocalhostClient() {
  return typeof window !== 'undefined' && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');
}
