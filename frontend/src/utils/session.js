/**
 * Session & Security Timing Utilities
 * ====================================
 * Shared helpers for decoding JWT expiration, enforcing the 1-minute
 * session timing, isolating sessions to a single browser tab, and
 * blocking direct address-bar URL changes.
 */

export const DEFAULT_SESSION_DURATION_MS = 60 * 1000; // 1 minute
export const SESSION_EXPIRES_AT_KEY = 'session_expires_at';
export const SESSION_EXPIRED_FLAG_KEY = 'session_expired';
export const SESSION_EXPIRED_EVENT = 'sf:session-expired';

export const TAB_ID_KEY = 'sf_tab_id';
export const LAST_ROUTE_KEY = 'sf_last_route';
export const SECURITY_BLOCK_KEY = 'sf_security_block';
export const TAB_SECURITY_CHANNEL = 'sf_session_guard';

/**
 * Get or create a unique per-tab identifier stored in window.name
 * (survives same-tab F5 reloads, isolated from other tabs).
 */
export function getOrCreateTabId() {
  if (typeof window === 'undefined') return 'sf_tab_ssr';
  if (window.name && window.name.startsWith('sf_tab_')) {
    return window.name;
  }
  const randomPart =
    typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID()
      : `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const newTabId = `sf_tab_${randomPart}`;
  window.name = newTabId;
  return newTabId;
}

/**
 * Decode the `exp` claim from a JWT token and return it in milliseconds.
 */
export function getTokenExpirationMs(token) {
  if (!token || typeof token !== 'string') return null;
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
    const payload = JSON.parse(atob(padded));
    return typeof payload.exp === 'number' ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

/**
 * Compute effective session expiration timestamp in ms for a stored token.
 */
export function getEffectiveSessionExpiryMs(token) {
  if (!token) return null;
  const tokenExpMs = getTokenExpirationMs(token);
  const storedRaw = sessionStorage.getItem(SESSION_EXPIRES_AT_KEY);
  const storedExpMs = storedRaw ? Number(storedRaw) : null;

  if (tokenExpMs && Number.isFinite(storedExpMs) && storedExpMs > 0) {
    return Math.min(tokenExpMs, storedExpMs);
  }
  if (tokenExpMs) return tokenExpMs;
  if (Number.isFinite(storedExpMs) && storedExpMs > 0) return storedExpMs;
  return null;
}

/**
 * Check whether the current token/session has expired.
 */
export function isSessionExpired(token) {
  const expMs = getEffectiveSessionExpiryMs(token);
  if (!expMs) return true;
  return Date.now() >= expMs;
}

/**
 * Remove all session-related items from both sessionStorage and legacy localStorage.
 */
export function clearSessionStorage() {
  sessionStorage.removeItem('access_token');
  sessionStorage.removeItem('user');
  sessionStorage.removeItem(SESSION_EXPIRES_AT_KEY);
  sessionStorage.removeItem(TAB_ID_KEY);
  sessionStorage.removeItem(LAST_ROUTE_KEY);

  // Clean up any legacy localStorage auth keys so other tabs cannot reuse them
  localStorage.removeItem('access_token');
  localStorage.removeItem('user');
  localStorage.removeItem(SESSION_EXPIRES_AT_KEY);
}

/**
 * Normalize pathname (strip trailing slash except for root).
 */
export function normalizePath(pathname) {
  if (!pathname || pathname === '/') return '/';
  return pathname.replace(/\/+$/, '') || '/';
}

/**
 * Format remaining seconds as MM:SS for UI countdown display.
 */
export function formatRemainingTime(seconds) {
  const clamped = Math.max(0, Math.floor(seconds || 0));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}
