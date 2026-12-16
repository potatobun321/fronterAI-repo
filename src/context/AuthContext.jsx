import React, { createContext, useContext, useState, useEffect } from 'react';
import { api } from '../api';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [currentUser, setCurrentUser] = useState(null);
  const [members, setMembers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [oauthConfigured, setOauthConfigured] = useState(true);
  const [devRosterStatus, setDevRosterStatus] = useState('idle');
  const [authNotice, setAuthNotice] = useState(null);
  const [authBanner, setAuthBanner] = useState(null);
  const [theme, setTheme] = useState(() => localStorage.getItem('frontier_theme') || 'dark');

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('frontier_theme', theme);
  }, [theme]);

  const toggleTheme = () => {
    setTheme(prev => prev === 'dark' ? 'light' : 'dark');
  };

  const isLocalhost = typeof window !== 'undefined' && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');

  const loadMembers = async () => {
    setDevRosterStatus('loading');
    try {
      const res = await api.getMembers();
      if (res && Array.isArray(res.members)) {
        setMembers(res.members);
        setDevRosterStatus(res.members.length > 0 ? 'ready' : 'empty');
      } else {
        setMembers([]);
        setDevRosterStatus('empty');
      }
    } catch (e) {
      console.warn('Failed to load members:', e);
      setMembers([]);
      setDevRosterStatus('error');
    }
  };

  const refreshUser = async () => {
    try {
      const res = await api.getCurrentUser();
      if (typeof res?.oauthConfigured === 'boolean') {
        setOauthConfigured(res.oauthConfigured);
      }
      if (res && res.authenticated && res.user) {
        setCurrentUser(res.user);
        await loadMembers();
      } else {
        setCurrentUser(null);
        if (isLocalhost) {
          await loadMembers();
        } else {
          setMembers([]);
          setDevRosterStatus('idle');
        }
      }
    } catch (e) {
      setCurrentUser(null);
      if (isLocalhost) {
        await loadMembers();
      } else {
        setMembers([]);
        setDevRosterStatus('error');
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const authParam = params.get('auth');
    const errorParam = params.get('error');
    const emailParam = params.get('email');

    if (authParam === 'pending_approval') {
      const notice = {
        type: 'info',
        message: `Access request for ${emailParam || 'your account'} is pending Host approval.`
      };
      setAuthNotice(notice);
      setAuthBanner(notice);
      params.delete('auth');
      params.delete('email');
    } else if (authParam === 'oauth_success') {
      setAuthNotice({ type: 'success', message: 'Signed in with Google.' });
      params.delete('auth');
    } else if (authParam === 'login_required') {
      const notice = { type: 'info', message: 'Please sign in to join the meeting.' };
      setAuthNotice(notice);
      setAuthBanner(notice);
      params.delete('auth');
    } else if (errorParam) {
      const errorMessages = {
        oauth_not_configured: 'Google OAuth is not configured on the server.',
        csrf_state_mismatch: 'Sign-in state expired or mismatched. Please try again.',
        token_exchange_failed: 'Google token exchange failed. Please try again.',
        access_denied: 'Google Sign-In was denied (check if the OAuth app is in Testing mode or access was cancelled).',
        oauth_internal_error: 'Authentication failed due to a server error.'
      };
      const notice = {
        type: 'error',
        message: errorMessages[errorParam] || `Sign-in error: ${errorParam}`
      };
      setAuthNotice(notice);
      setAuthBanner(notice);
      params.delete('error');
    }

    if (authParam || errorParam) {
      const remaining = params.toString();
      const nextUrl = window.location.pathname + (remaining ? `?${remaining}` : '') + window.location.hash;
      window.history.replaceState({}, '', nextUrl);
    }

    refreshUser();
  }, []);

  const loginAs = async (identifier) => {
    try {
      let payload = {};
      if (typeof identifier === 'number') {
        payload = { member_id: identifier };
      } else if (typeof identifier === 'string') {
        payload = identifier.includes('@') ? { email: identifier } : { member_id: parseInt(identifier, 10) };
      } else if (typeof identifier === 'object' && identifier !== null) {
        payload = identifier;
      }
      const res = await api.loginAs(payload);
      if (res && res.user) {
        setCurrentUser(res.user);
        setAuthBanner(null);
        await loadMembers();
      }
      return res;
    } catch (err) {
      console.error('Login failed:', err);
      throw err;
    }
  };

  const logout = async () => {
    try {
      await api.logout();
    } catch (_) {}
    setCurrentUser(null);
    setAuthBanner(null);
    setMembers([]);
    if (isLocalhost) {
      await loadMembers();
    } else {
      setDevRosterStatus('idle');
    }
  };

  const isHost = Boolean(currentUser && Number(currentUser.is_host) === 1);

  return (
    <AuthContext.Provider value={{
      currentUser,
      isHost,
      members,
      loading,
      oauthConfigured,
      devRosterStatus,
      theme,
      toggleTheme,
      loginAs,
      logout,
      refreshUser,
      loadMembers,
      authNotice,
      authBanner,
      clearAuthNotice: () => setAuthNotice(null),
      clearAuthBanner: () => setAuthBanner(null)
    }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}
