// Apricity Account — one sign-in for the site, used to save browser data to
// the account. Uses the email + six-digit code account (api/ai-account.js).
//
// What is saved: localStorage entries and readable cookies for this site
// (themes, settings, game progress, app data). HttpOnly cookies stay on the
// server and are never included. Signing in on another link restores the data
// that is not already on that link.
(function () {
  'use strict';

  const MARKER_KEY = '__apricity_acct_sync';
  const MAX_BYTES = 280 * 1024;
  const POLL_MS = 5000;
  const SLOW_POLL_MS = 5 * 60 * 1000;
  const SLOW_KEY = 'apricity-account-sync-5min';
  const RELOAD_KEY = '__apricity_acct_restored';

  const state = {
    email: null,
    username: null,
    identity: null,
    signedIn: false,
    status: '',
    timer: null,
    lastSent: '',
    busy: false,
    listeners: new Set(),
  };

  function notify() {
    state.listeners.forEach((fn) => {
      try { fn(Object.assign({}, state)); } catch (e) {}
    });
  }

  async function acctApi(action, body, method) {
    const init = {
      method: method || (body ? 'POST' : 'GET'),
      cache: 'no-store',
      credentials: 'same-origin',
    };
    if (body !== undefined) {
      init.headers = { 'content-type': 'application/json' };
      init.body = JSON.stringify(body);
    }
    try {
      const r = await fetch('/api/ai-account?action=' + encodeURIComponent(action), init);
      let data = {};
      try { data = await r.json(); } catch (e) {}
      return { ok: r.ok, status: r.status, data: data || {} };
    } catch (e) {
      return { ok: false, status: 0, data: { error: 'Cannot reach the account server.' } };
    }
  }

  function readLocal() {
    const local = {};
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k || k === MARKER_KEY) continue;
        const v = localStorage.getItem(k);
        if (typeof v === 'string') local[k] = v;
      }
    } catch (e) {}
    return local;
  }

  function readCookies() {
    const out = [];
    try {
      String(document.cookie || '').split(';').forEach((part) => {
        const i = part.indexOf('=');
        if (i <= 0) return;
        const name = part.slice(0, i).trim();
        const value = part.slice(i + 1).trim();
        if (name && !out.some((c) => c.name === name)) out.push({ name: name, value: value });
      });
    } catch (e) {}
    return out;
  }

  function snapshot() {
    const snap = { local: readLocal(), cookies: readCookies() };
    const size = () => JSON.stringify(snap).length;
    const keys = Object.keys(snap.local).sort((a, b) => snap.local[b].length - snap.local[a].length);
    while (keys.length && (size() > MAX_BYTES || keys.length > 350)) {
      delete snap.local[keys.shift()];
    }
    while (snap.cookies.length && size() > MAX_BYTES) snap.cookies.pop();
    return snap;
  }

  function applyCloud(data, overwrite) {
    if (!data || typeof data !== 'object') return 0;
    let changed = 0;
    const local = data.local && typeof data.local === 'object' ? data.local : {};
    Object.keys(local).forEach((k) => {
      const v = local[k];
      if (typeof v !== 'string') return;
      try {
        if (overwrite || localStorage.getItem(k) === null) {
          localStorage.setItem(k, v);
          changed++;
        }
      } catch (e) {}
    });
    const have = new Set(readCookies().map((c) => c.name));
    (Array.isArray(data.cookies) ? data.cookies : []).forEach((c) => {
      if (!c || typeof c.name !== 'string' || typeof c.value !== 'string') return;
      if (!overwrite && have.has(c.name)) return;
      try {
        document.cookie =
          c.name + '=' + c.value.replace(/[;\r\n]/g, '') + '; path=/; max-age=31536000; SameSite=Lax';
        changed++;
      } catch (e) {}
    });
    return changed;
  }

  function readMarker() {
    try { return JSON.parse(localStorage.getItem(MARKER_KEY) || 'null'); } catch (e) { return null; }
  }

  function writeMarker(email) {
    try {
      localStorage.setItem(MARKER_KEY, JSON.stringify({ email: email, lastSync: Date.now() }));
    } catch (e) {}
  }

  async function push(force) {
    if (!state.signedIn || !state.identity || state.busy) return;
    const snap = snapshot();
    const raw = JSON.stringify(snap);
    if (!force && raw === state.lastSent) return;
    state.busy = true;
    state.status = 'Saving…';
    notify();
    const r = await acctApi('data', { data: snap }, 'POST');
    state.busy = false;
    if (r.ok) {
      state.lastSent = raw;
      state.status = 'Saved ' + new Date().toLocaleTimeString();
      writeMarker(state.identity);
    } else if (r.status === 401) {
      signedOut('Your session ended. Sign in again.');
    } else {
      state.status = 'Could not save: ' + (r.data.error || ('HTTP ' + r.status));
    }
    notify();
  }

  function pollMs() {
    try {
      return localStorage.getItem(SLOW_KEY) === '1' ? SLOW_POLL_MS : POLL_MS;
    } catch (e) {
      return POLL_MS;
    }
  }

  function startPolling() {
    stopPolling();
    state.timer = setInterval(() => {
      if (state.signedIn && document.visibilityState !== 'hidden') push(false);
    }, pollMs());
  }

  function stopPolling() {
    if (state.timer) clearInterval(state.timer);
    state.timer = null;
  }

  function signedOut(message) {
    stopPolling();
    state.signedIn = false;
    state.email = null;
    state.username = null;
    state.identity = null;
    state.lastSent = '';
    state.status = message || '';
    notify();
  }

  async function refresh() {
    const me = await acctApi('me');
    const info = me.data || {};
    const identity = info.email || (info.username ? '@' + info.username : '');
    if (!me.ok || !identity) {
      signedOut('');
      return false;
    }
    state.email = info.email || '';
    state.username = info.username || '';
    state.identity = identity;
    state.signedIn = true;
    state.status = 'Syncing…';
    notify();

    const res = await acctApi('data');
    if (res.status === 401) {
      signedOut('Sign in again.');
      return false;
    }
    if (!res.ok) {
      state.status = 'Could not load saved data: ' + (res.data.error || ('HTTP ' + res.status));
      notify();
      return true;
    }

    const cloud = res.data && res.data.data ? res.data.data : null;
    const marker = readMarker();
    const newLink = !marker || marker.email !== state.identity;
    const restored = cloud ? applyCloud(cloud, newLink) : 0;

    state.lastSent = '';
    await push(true);
    startPolling();

    // On a new link, restored settings may only apply after a reload (theme,
    // activation key, app layout). Reload once so the restored data takes effect.
    if (newLink && restored > 0) {
      try {
        if (!sessionStorage.getItem(RELOAD_KEY)) {
          sessionStorage.setItem(RELOAD_KEY, '1');
          location.reload();
        }
      } catch (e) {}
    }
    return true;
  }

  function sendCode(email) {
    return acctApi('start', { email: email });
  }

  async function verify(email, code) {
    const r = await acctApi('verify', { email: email, code: code });
    if (r.ok) await refresh();
    return r;
  }

  async function register(username, password) {
    const r = await acctApi('register', { username: username, password: password });
    if (r.ok) await refresh();
    return r;
  }

  async function login(username, password) {
    const r = await acctApi('login', { username: username, password: password });
    if (r.ok) await refresh();
    return r;
  }

  async function signOut() {
    await acctApi('logout', {}, 'POST');
    signedOut('Signed out. Your data stays on this device.');
  }

  function bindUi() {
    const $ = (id) => document.getElementById(id);
    const emailEl = $('acctEmail');
    const codeEl = $('acctCode');
    const codeWrap = $('acctCodeWrap');
    const note = $('acctNote');
    if (!emailEl || !$('acctSend')) return;

    function setNote(msg, ok) {
      if (!note) return;
      note.textContent = msg || '';
      note.style.color = ok ? 'var(--md-sys-color-primary)' : '#c0392b';
      note.style.display = msg ? 'block' : 'none';
    }

    function paint(s) {
      const signedOutBox = $('acctSignedOut');
      const signedBox = $('acctSigned');
      if (signedOutBox) signedOutBox.style.display = s.signedIn ? 'none' : 'block';
      if (signedBox) signedBox.style.display = s.signedIn ? 'block' : 'none';
      const who = $('acctWho');
      if (who) who.textContent = s.username ? s.username : (s.email || '');
      const st = $('acctStatus');
      if (st) st.textContent = s.status || '';
    }

    state.listeners.add(paint);
    paint(state);

    const sync5 = $('acctSync5');
    if (sync5) {
      try { sync5.checked = localStorage.getItem(SLOW_KEY) === '1'; } catch (e) {}
      sync5.addEventListener('change', () => {
        try { localStorage.setItem(SLOW_KEY, sync5.checked ? '1' : '0'); } catch (e) {}
        if (state.signedIn) {
          startPolling();
          push(false);
        }
        setNote(sync5.checked ? 'Auto-sync is now every 5 minutes.' : 'Auto-sync is now live.', true);
      });
    }

    const methodUser = $('acctMethodUser');
    const methodEmail = $('acctMethodEmail');
    const userPane = $('acctUserPane');
    const emailPane = $('acctEmailPane');
    const signinTab = $('acctTabSignin');
    const signupTab = $('acctTabSignup');
    const confirmWrap = $('acctConfirmWrap');
    const usernameEl = $('acctUsername');
    const passwordEl = $('acctPassword');
    const confirmEl = $('acctConfirm');
    const userSubmit = $('acctUserSubmit');
    let authMode = 'signin';

    function styleTab(btn, active) {
      if (!btn) return;
      if (active) {
        btn.style.background = 'var(--md-sys-color-primary)';
        btn.style.color = 'var(--md-sys-color-on-primary)';
        btn.style.borderColor = 'transparent';
      } else {
        btn.style.background = 'transparent';
        btn.style.color = 'var(--md-sys-color-on-surface)';
        btn.style.borderColor = 'var(--yt-border2)';
      }
    }
    function setMethod(m) {
      if (userPane) userPane.style.display = m === 'user' ? 'block' : 'none';
      if (emailPane) emailPane.style.display = m === 'email' ? 'block' : 'none';
      styleTab(methodUser, m === 'user');
      styleTab(methodEmail, m === 'email');
      setNote('');
    }
    function setAuthMode(m) {
      authMode = m;
      if (confirmWrap) confirmWrap.style.display = m === 'signup' ? 'block' : 'none';
      if (userSubmit) userSubmit.textContent = m === 'signup' ? 'Create account' : 'Sign in';
      styleTab(signinTab, m === 'signin');
      styleTab(signupTab, m === 'signup');
      setNote('');
    }
    if (methodUser && methodEmail) {
      methodUser.addEventListener('click', () => setMethod('user'));
      methodEmail.addEventListener('click', () => setMethod('email'));
      setMethod('user');
    }
    if (signinTab && signupTab) {
      signinTab.addEventListener('click', () => setAuthMode('signin'));
      signupTab.addEventListener('click', () => setAuthMode('signup'));
      setAuthMode('signin');
    }

    async function submitUserAuth() {
      if (!usernameEl || !passwordEl || !userSubmit) return;
      const username = usernameEl.value.trim();
      const password = passwordEl.value || '';
      if (!username || !password) {
        setNote('Enter your username and password.');
        return;
      }
      if (authMode === 'signup') {
        if (username.length < 3) { setNote('Username must be at least 3 characters.'); return; }
        if (password.length < 6) { setNote('Password must be at least 6 characters.'); return; }
        if (password !== ((confirmEl && confirmEl.value) || '')) { setNote('Passwords do not match.'); return; }
      }
      userSubmit.disabled = true;
      setNote(authMode === 'signin' ? 'Signing in…' : 'Creating account…', true);
      const r = authMode === 'signin' ? await login(username, password) : await register(username, password);
      userSubmit.disabled = false;
      if (!r.ok) {
        setNote(r.data.error || 'That did not work.');
        return;
      }
      passwordEl.value = '';
      if (confirmEl) confirmEl.value = '';
      usernameEl.value = '';
      setNote(authMode === 'signin' ? 'Signed in. Your data is saved to this account.' : 'Account created. Your data is saved to this account.', true);
    }
    if (userSubmit) userSubmit.addEventListener('click', submitUserAuth);
    [passwordEl, confirmEl].forEach((el) => {
      if (el) el.addEventListener('keydown', (e) => { if (e.key === 'Enter') submitUserAuth(); });
    });

    $('acctSend').addEventListener('click', async () => {
      const email = emailEl.value.replace(/\s+/g, '').trim();
      if (!/^[^@\s]+@[^@\s.]+\.[a-z]{2,}$/i.test(email)) {
        setNote('Type an email first, like you@example.com.');
        return;
      }
      const btn = $('acctSend');
      btn.disabled = true;
      setNote('Sending code…', true);
      const r = await sendCode(email);
      btn.disabled = false;
      if (!r.ok) {
        setNote(r.data.error || 'Could not send the code.');
        return;
      }
      if (codeWrap) codeWrap.style.display = 'flex';
      if (codeEl) {
        codeEl.value = '';
        codeEl.focus();
      }
      setNote('Code sent to ' + (r.data.email || email) + '. It works for ' + (r.data.minutes || 10) + ' minutes.', true);
    });

    $('acctVerify').addEventListener('click', async () => {
      const email = emailEl.value.replace(/\s+/g, '').trim();
      const code = (codeEl.value || '').replace(/\D/g, '').slice(0, 6);
      if (code.length !== 6) {
        setNote('Type the six numbers from the email.');
        return;
      }
      const btn = $('acctVerify');
      btn.disabled = true;
      setNote('Signing in…', true);
      const r = await verify(email, code);
      btn.disabled = false;
      if (!r.ok) {
        setNote(r.data.error || 'That did not work.');
        return;
      }
      setNote('Signed in. Your data is saved to this account.', true);
    });

    $('acctSyncNow').addEventListener('click', async () => {
      setNote('Syncing…', true);
      await push(true);
      setNote('Saved.', true);
    });
    $('acctSignOut').addEventListener('click', async () => {
      await signOut();
      setNote('Signed out. Your data stays on this device.', true);
    });
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && state.signedIn) {
      const snap = snapshot();
      const raw = JSON.stringify(snap);
      if (raw !== state.lastSent && navigator.sendBeacon) {
        try {
          const blob = new Blob([JSON.stringify({ data: snap })], { type: 'application/json' });
          if (navigator.sendBeacon('/api/ai-account?action=data', blob)) state.lastSent = raw;
        } catch (e) {}
      }
    }
  });
  window.addEventListener('pagehide', () => {
    if (state.signedIn) push(false);
  });

  window.ApricityAccount = {
    refresh: refresh,
    sendCode: sendCode,
    verify: verify,
    register: register,
    login: login,
    signOut: signOut,
    syncNow: function () { return push(true); },
    getState: function () {
      return {
        email: state.email,
        username: state.username,
        identity: state.identity,
        signedIn: state.signedIn,
        status: state.status,
      };
    },
    onChange: function (fn) { state.listeners.add(fn); },
  };

  function boot() {
    bindUi();
    refresh();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
