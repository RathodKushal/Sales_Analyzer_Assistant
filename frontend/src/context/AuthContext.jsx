/**
 * Auth Context — Global Authentication, Session Timing & URL/Tab Security
 * ========================================================================
 * Provides login/logout/register functions, current user info, enforces the
 * 1-minute session timing across all pages, isolates sessions to a single
 * browser tab, and blocks direct address-bar URL tampering.
 */

import { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import { authAPI } from '../api/client';
import {
  DEFAULT_SESSION_DURATION_MS,
  SESSION_EXPIRES_AT_KEY,
  SESSION_EXPIRED_FLAG_KEY,
  SESSION_EXPIRED_EVENT,
  TAB_ID_KEY,
  LAST_ROUTE_KEY,
  SECURITY_BLOCK_KEY,
  TAB_SECURITY_CHANNEL,
  getOrCreateTabId,
  getTokenExpirationMs,
  getEffectiveSessionExpiryMs,
  clearSessionStorage,
  normalizePath,
} from '../utils/session';

const AuthContext = createContext(null);

function createInitialAuthState() {
  const currentTabId = getOrCreateTabId();
  const currentPath = normalizePath(window.location.pathname);

  // Clean up any legacy localStorage session keys from older builds
  localStorage.removeItem('access_token');
  localStorage.removeItem('user');
  localStorage.removeItem(SESSION_EXPIRES_AT_KEY);

  const savedToken = sessionStorage.getItem('access_token');
  const savedUserRaw = sessionStorage.getItem('user');

  if (!savedToken || !savedUserRaw) {
    clearSessionStorage();
    if (currentPath !== '/login' && currentPath !== '/' && !sessionStorage.getItem(SECURITY_BLOCK_KEY)) {
      sessionStorage.setItem(
        SECURITY_BLOCK_KEY,
        'Direct URL access or opening this page in another tab is blocked for security. Please sign in.'
      );
    }
    return {
      user: null,
      token: null,
      sessionExpiresAt: null,
      remainingSeconds: 0,
      tabId: currentTabId,
    };
  }

  // 1. Verify single-tab ownership (blocks duplicated/other tabs)
  const savedTabId = sessionStorage.getItem(TAB_ID_KEY);
  if (!savedTabId || savedTabId !== currentTabId) {
    clearSessionStorage();
    sessionStorage.setItem(
      SECURITY_BLOCK_KEY,
      'Opening an active session in another tab is blocked for security. Please sign in.'
    );
    return {
      user: null,
      token: null,
      sessionExpiresAt: null,
      remainingSeconds: 0,
      tabId: currentTabId,
    };
  }

  // 2. Block direct address-bar URL changes to any other page
  const lastRoute = normalizePath(sessionStorage.getItem(LAST_ROUTE_KEY));
  if (lastRoute && lastRoute !== '/' && currentPath !== lastRoute) {
    clearSessionStorage();
    sessionStorage.setItem(
      SECURITY_BLOCK_KEY,
      'Direct URL change detected. Navigating to other pages by editing the URL is blocked for security. Please sign in again.'
    );
    return {
      user: null,
      token: null,
      sessionExpiresAt: null,
      remainingSeconds: 0,
      tabId: currentTabId,
    };
  }

  // 3. Enforce 1-minute session expiration
  const expMs = getEffectiveSessionExpiryMs(savedToken);
  if (!expMs || expMs <= Date.now()) {
    clearSessionStorage();
    sessionStorage.setItem(SESSION_EXPIRED_FLAG_KEY, '1');
    return {
      user: null,
      token: null,
      sessionExpiresAt: null,
      remainingSeconds: 0,
      tabId: currentTabId,
    };
  }

  try {
    const parsedUser = JSON.parse(savedUserRaw);
    return {
      user: parsedUser,
      token: savedToken,
      sessionExpiresAt: expMs,
      remainingSeconds: Math.max(1, Math.ceil((expMs - Date.now()) / 1000)),
      tabId: currentTabId,
    };
  } catch {
    clearSessionStorage();
    return {
      user: null,
      token: null,
      sessionExpiresAt: null,
      remainingSeconds: 0,
      tabId: currentTabId,
    };
  }
}

export function AuthProvider({ children }) {
  const [initialAuth] = useState(createInitialAuthState);
  const [user, setUser] = useState(initialAuth.user);
  const [token, setToken] = useState(initialAuth.token);
  const [sessionExpiresAt, setSessionExpiresAt] = useState(initialAuth.sessionExpiresAt);
  const [remainingSeconds, setRemainingSeconds] = useState(initialAuth.remainingSeconds);
  const [loading] = useState(false);

  const location = useLocation();
  const navigate = useNavigate();
  const expiringRef = useRef(false);
  const runtimeIdRef = useRef(null);

  // ── Logout ──────────────────────────────────────────────
  const logout = useCallback((reason = 'manual') => {
    clearSessionStorage();
    if (reason === 'expired') {
      sessionStorage.setItem(SESSION_EXPIRED_FLAG_KEY, '1');
    } else {
      sessionStorage.removeItem(SESSION_EXPIRED_FLAG_KEY);
    }
    if (reason !== 'security') {
      sessionStorage.removeItem(SECURITY_BLOCK_KEY);
    }
    setToken(null);
    setUser(null);
    setSessionExpiresAt(null);
    setRemainingSeconds(0);
  }, []);

  const handleSessionExpired = useCallback(() => {
    if (expiringRef.current) return;
    expiringRef.current = true;
    logout('expired');
    toast.error('Session expired (1 min limit). Please sign in again.', {
      id: 'session-expired',
      duration: 5000,
    });
    if (!location.pathname.includes('/login')) {
      navigate('/login', { replace: true, state: { sessionExpired: true } });
    }
  }, [logout, navigate, location.pathname]);

  const handleSecurityBlock = useCallback(
    (message) => {
      if (expiringRef.current) return;
      expiringRef.current = true;
      sessionStorage.setItem(SECURITY_BLOCK_KEY, message);
      logout('security');
      toast.error(message, {
        id: 'security-blocked',
        duration: 5000,
      });
      if (!location.pathname.includes('/login')) {
        navigate('/login', { replace: true, state: { securityBlocked: message } });
      }
    },
    [logout, navigate, location.pathname]
  );

  // ── Track current in-app route for URL-tampering detection ──
  useEffect(() => {
    const normalized = normalizePath(location.pathname);
    if (token && normalized !== '/login') {
      sessionStorage.setItem(LAST_ROUTE_KEY, normalized);
    }
  }, [token, location.pathname]);

  // ── Cross-Tab Conflict Detection (blocks duplicated tabs) ──
  useEffect(() => {
    if (!token || typeof BroadcastChannel === 'undefined') {
      return undefined;
    }

    const tabId = getOrCreateTabId();
    if (!runtimeIdRef.current) {
      runtimeIdRef.current =
        typeof crypto !== 'undefined' && crypto.randomUUID
          ? crypto.randomUUID()
          : `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    }
    const runtimeId = runtimeIdRef.current;
    const channel = new BroadcastChannel(TAB_SECURITY_CHANNEL);

    const handleMessage = (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'PING_TAB' && msg.tabId === tabId && msg.runtimeId !== runtimeId) {
        channel.postMessage({
          type: 'TAB_CONFLICT',
          tabId,
          targetRuntimeId: msg.runtimeId,
        });
      } else if (msg.type === 'TAB_CONFLICT' && msg.targetRuntimeId === runtimeId) {
        handleSecurityBlock(
          'Opening this session in another tab is blocked for security. Please sign in.'
        );
      }
    };

    channel.addEventListener('message', handleMessage);
    channel.postMessage({ type: 'PING_TAB', tabId, runtimeId });

    return () => {
      channel.removeEventListener('message', handleMessage);
      channel.close();
    };
  }, [token, handleSecurityBlock]);

  // ── Enforce 1-Minute Session Timing Across All Pages ────
  useEffect(() => {
    if (!token || !sessionExpiresAt) {
      return undefined;
    }

    expiringRef.current = false;

    const checkSession = () => {
      const msLeft = sessionExpiresAt - Date.now();
      if (msLeft <= 0) {
        handleSessionExpired();
        return true;
      }
      setRemainingSeconds(Math.max(1, Math.ceil(msLeft / 1000)));
      return false;
    };

    if (checkSession()) {
      return undefined;
    }

    const intervalId = setInterval(checkSession, 1000);

    const handleVisibilityOrFocus = () => {
      checkSession();
    };

    window.addEventListener('visibilitychange', handleVisibilityOrFocus);
    window.addEventListener('focus', handleVisibilityOrFocus);
    window.addEventListener(SESSION_EXPIRED_EVENT, handleSessionExpired);

    return () => {
      clearInterval(intervalId);
      window.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      window.removeEventListener('focus', handleVisibilityOrFocus);
      window.removeEventListener(SESSION_EXPIRED_EVENT, handleSessionExpired);
    };
  }, [token, sessionExpiresAt, location.pathname, handleSessionExpired]);

  // ── Login ───────────────────────────────────────────────
  const login = useCallback(async (username, password) => {
    const response = await authAPI.login(username, password);
    const { access_token, user: userData, expires_in_seconds } = response.data;

    const tokenExpMs = getTokenExpirationMs(access_token);
    const fallbackExpMs =
      Date.now() +
      (Number(expires_in_seconds) > 0
        ? Number(expires_in_seconds) * 1000
        : DEFAULT_SESSION_DURATION_MS);
    const expiresAt = tokenExpMs ? Math.min(tokenExpMs, fallbackExpMs) : fallbackExpMs;
    const tabId = getOrCreateTabId();

    expiringRef.current = false;
    sessionStorage.removeItem(SESSION_EXPIRED_FLAG_KEY);
    sessionStorage.removeItem(SECURITY_BLOCK_KEY);
    sessionStorage.setItem('access_token', access_token);
    sessionStorage.setItem('user', JSON.stringify(userData));
    sessionStorage.setItem(SESSION_EXPIRES_AT_KEY, String(expiresAt));
    sessionStorage.setItem(TAB_ID_KEY, tabId);

    setToken(access_token);
    setUser(userData);
    setSessionExpiresAt(expiresAt);
    setRemainingSeconds(Math.max(1, Math.ceil((expiresAt - Date.now()) / 1000)));
    return userData;
  }, []);

  // ── Register ────────────────────────────────────────────
  const register = useCallback(async (username, email, password, role) => {
    const response = await authAPI.register(username, email, password, role);
    return response.data;
  }, []);

  const isAuthenticated = !!token;
  const isAdmin = user?.role === 'admin';

  return (
    <AuthContext.Provider
      value={{
        user,
        token,
        loading,
        isAuthenticated,
        isAdmin,
        sessionExpiresAt,
        remainingSeconds,
        login,
        register,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
