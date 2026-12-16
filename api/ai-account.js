// /api/ai-account.js — accounts for Apricity (username + password, or email code).
//
// Sign in with a username and password (no email needed), or type an email,
// get six digits and type them back. An account keeps the things that
// otherwise live in one browser:
//   * the chats, stored under the account instead of only in localStorage
//   * the boost, because the account remembers the gateway uid it was made with
//     and signing in sets that uid again (the Pi keys boosts by uid)
//
// Endpoints, all same-origin:
//   GET  /api/ai-account?action=me             { email, username, chats }
//   POST /api/ai-account?action=register       { username, password } -> session cookie
//   POST /api/ai-account?action=login          { username, password } -> session cookie
//   POST /api/ai-account?action=start          { email }        -> mails a code
//   POST /api/ai-account?action=verify         { email, code }  -> session cookie
//   POST /api/ai-account?action=logout
//   POST /api/ai-account?action=chats          { chats }        -> replaced
//   GET  /api/ai-account?action=data           -> saved site data
//   POST /api/ai-account?action=data           { data }         -> save site data
//
// SETUP — Vercel → Settings → Environment Variables:
//   RESEND_API_KEY              from resend.com
//   MAIL_FROM                   "Apricity <hello@yourdomain.com>" (verified there)
//   AI_SHARED_SECRET            already set; it also peppers the code hashes
//   AI_SUPABASE_URL / AI_SUPABASE_SERVICE_KEY   already set
// And run supabase/account.sql once in the Supabase SQL editor.

import { createClient } from '@supabase/supabase-js';
import { createHash, randomBytes, randomInt, scryptSync, timingSafeEqual } from 'crypto';
import {
  supabaseAdmin,
  readUidCookie,
  mintUid,
  setUidCookie,
  addCookie,
} from './_lib/identity.js';
import { sendCode, mailReady } from './_lib/mail.js';

const SESSION_COOKIE = 'apricity_ai_account';
const SESSION_DAYS = 180;
const CODE_MINUTES = 10;
const RESEND_WAIT_MS = 60_000;
const MAX_ATTEMPTS = 6;
const MAX_CHATS = 40;
const MAX_CHAT_BYTES = 900 * 1024;
const MAX_SITE_DATA_BYTES = 300 * 1024;
const EMAIL_RE = /^[^@\s]+@[^@\s.]+\.[a-z]{2,}$/i;
const USERNAME_RE = /^[A-Za-z0-9_.-]{3,30}$/;
const PASSWORD_MIN = 6;
const PASSWORD_MAX = 200;

const fail = (res, status, error) => res.status(status).json({ error });
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

function normalizeEmail(value) {
  const email = String(value || '').trim().toLowerCase().replace(/\s+/g, '');
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) return null;
  return email;
}

// The code is hashed with a secret, so a leaked table still does not hand out
// working codes. The email is part of the hash, so one code never fits another
// address.
function codeHash(email, code) {
  return sha256(email + ':' + code + ':' + (process.env.AI_SHARED_SECRET || 'apricity'));
}

function validateUsernamePassword(usernameRaw, passwordRaw) {
  const username = String(usernameRaw || '').trim();
  const password = String(passwordRaw == null ? '' : passwordRaw);
  if (!USERNAME_RE.test(username)) {
    return { error: 'Username must be 3 to 30 characters: letters, numbers, dots, dashes or underscores.' };
  }
  if (password.length < PASSWORD_MIN) return { error: 'Password must be at least 6 characters.' };
  if (password.length > PASSWORD_MAX) return { error: 'Password is too long.' };
  return { username, password };
}

function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(password, salt, 64).toString('hex');
  return 'scrypt$' + salt + '$' + hash;
}

function checkPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt' || !parts[1] || !parts[2]) return false;
  try {
    const want = Buffer.from(parts[2], 'hex');
    const got = scryptSync(password, parts[1], want.length);
    return got.length === want.length && timingSafeEqual(got, want);
  } catch {
    return false;
  }
}

async function issueSession(res, sb, account) {
  const token = randomBytes(32).toString('base64url');
  const { error } = await sb.from('ai_sessions').insert({
    token_hash: sha256(token),
    account_id: account.id,
    expires_at: new Date(Date.now() + SESSION_DAYS * 86_400_000).toISOString(),
  });
  if (error) return 'Could not open a session: ' + error.message;
  addCookie(res, sessionCookie(token));
  return null;
}

function sessionCookie(token) {
  const secure = process.env.VERCEL_ENV === 'production' ? '; Secure' : '';
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${
    SESSION_DAYS * 24 * 60 * 60
  }${secure}`;
}

function clearSessionCookie(res) {
  const secure = process.env.VERCEL_ENV === 'production' ? '; Secure' : '';
  addCookie(res, `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`);
}

function readSessionToken(req) {
  const raw = String(req.headers.cookie || '');
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === SESSION_COOKIE) {
      return decodeURIComponent(part.slice(i + 1).trim());
    }
  }
  return null;
}

function makeClient(res) {
  const cfg = supabaseAdmin();
  if (!cfg) {
    fail(res, 500, 'AI_SUPABASE_URL / AI_SUPABASE_SERVICE_KEY not set in Vercel env vars');
    return null;
  }
  return createClient(cfg.url, cfg.key, { auth: { persistSession: false } });
}

async function currentAccount(sb, req) {
  const token = readSessionToken(req);
  if (!token) return null;

  const { data: rows } = await sb
    .from('ai_sessions')
    .select('account_id, expires_at')
    .eq('token_hash', sha256(token))
    .limit(1);

  const session = rows && rows[0];
  if (!session) return null;
  if (Date.parse(session.expires_at) < Date.now()) {
    await sb.from('ai_sessions').delete().eq('token_hash', sha256(token));
    return null;
  }

  const { data: account } = await sb
    .from('ai_accounts')
    .select('id, email, username, uid, chats')
    .eq('id', session.account_id)
    .maybeSingle();

  return account || null;
}

// One chat, in the same shape the browser uses. Anything unexpected from a
// client is dropped here rather than trusted later.
function cleanChat(c) {
  if (!c || typeof c !== 'object') return null;
  const id = String(c.id || '').replace(/[^a-z0-9]/gi, '').slice(0, 40);
  if (!id) return null;

  const messages = Array.isArray(c.messages)
    ? c.messages
        .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
        .slice(-40)
        .map((m) => ({ role: m.role, content: m.content.slice(0, 20_000) }))
    : [];

  return {
    id,
    title: String(c.title || 'Chat').slice(0, 60),
    messages,
    files: Array.isArray(c.files) ? c.files.filter((x) => typeof x === 'string').slice(0, 200) : [],
    updatedAt: Number(c.updatedAt) || Date.now(),
  };
}

// Newest first, at most MAX_CHATS, and the oldest chats go first if the whole
// list would not fit. A chat is always kept whole or dropped whole.
function trimChats(list) {
  if (!Array.isArray(list)) return null;
  const out = list
    .map(cleanChat)
    .filter(Boolean)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_CHATS);

  while (out.length && Buffer.byteLength(JSON.stringify(out)) > MAX_CHAT_BYTES) out.pop();
  return out;
}

// Everything a visitor's browser keeps for the site: localStorage entries and
// readable cookies. Game progress, app settings and preferences live there, so
// saving them to the account makes them follow the person to another link.
function cleanSiteData(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const localIn = raw.local && typeof raw.local === 'object' && !Array.isArray(raw.local) ? raw.local : {};
  const local = {};
  for (const [k, v] of Object.entries(localIn)) {
    if (typeof k !== 'string' || !k || k.length > 200) continue;
    if (typeof v !== 'string' || v.length > 150_000) continue;
    local[k] = v;
  }
  const cookies = [];
  for (const c of Array.isArray(raw.cookies) ? raw.cookies.slice(0, 150) : []) {
    if (!c || typeof c !== 'object') continue;
    const name = String(c.name || '').trim();
    const value = String(c.value == null ? '' : c.value);
    if (!name || name.length > 100 || /[;\s]/.test(name) || value.length > 3000) continue;
    cookies.push({ name, value });
  }
  const snap = { local, cookies };
  const size = () => JSON.stringify(snap).length;
  const keys = Object.keys(local).sort((a, b) => local[b].length - local[a].length);
  while (keys.length && (size() > MAX_SITE_DATA_BYTES || keys.length > 350)) {
    delete local[keys.shift()];
  }
  while (cookies.length && size() > MAX_SITE_DATA_BYTES) cookies.pop();
  if (size() > MAX_SITE_DATA_BYTES) return null;
  return snap;
}

async function handleStart(res, sb, body) {
  const email = normalizeEmail(body.email);
  if (!email) return fail(res, 400, 'That does not look like an email address.');

  if (!mailReady()) {
    return fail(res, 503, 'Email is not set up yet: RESEND_API_KEY and MAIL_FROM are missing.');
  }

  const { data: prev } = await sb
    .from('ai_login_codes')
    .select('sent_at')
    .eq('email', email)
    .maybeSingle();

  if (prev) {
    const waited = Date.now() - Date.parse(prev.sent_at);
    if (waited < RESEND_WAIT_MS) {
      const left = Math.ceil((RESEND_WAIT_MS - waited) / 1000);
      return fail(res, 429, 'Wait ' + left + 's before asking for another code.');
    }
  }

  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const now = new Date();
  const { error } = await sb.from('ai_login_codes').upsert({
    email,
    code_hash: codeHash(email, code),
    expires_at: new Date(now.getTime() + CODE_MINUTES * 60_000).toISOString(),
    attempts: 0,
    sent_at: now.toISOString(),
  });
  if (error) return fail(res, 500, 'Could not store the code: ' + error.message);

  const sent = await sendCode(email, code);
  if (!sent.ok) {
    // No point keeping a code nobody received.
    await sb.from('ai_login_codes').delete().eq('email', email);
    return fail(res, 502, 'The email could not be sent. ' + sent.error);
  }

  return res.status(200).json({ ok: true, email, minutes: CODE_MINUTES });
}

async function handleVerify(req, res, sb, body) {
  const email = normalizeEmail(body.email);
  if (!email) return fail(res, 400, 'That does not look like an email address.');
  const code = String(body.code || '').replace(/\D/g, '').slice(0, 6);
  if (code.length !== 6) return fail(res, 400, 'The code is six numbers.');

  const { data: row } = await sb
    .from('ai_login_codes')
    .select('code_hash, expires_at, attempts')
    .eq('email', email)
    .maybeSingle();

  if (!row) return fail(res, 400, 'That code has expired. Ask for a new one.');
  if (Date.parse(row.expires_at) < Date.now()) {
    await sb.from('ai_login_codes').delete().eq('email', email);
    return fail(res, 400, 'That code has expired. Ask for a new one.');
  }
  if (row.attempts >= MAX_ATTEMPTS) {
    return fail(res, 429, 'Too many wrong tries. Ask for a new code.');
  }
  if (row.code_hash !== codeHash(email, code)) {
    await sb
      .from('ai_login_codes')
      .update({ attempts: row.attempts + 1 })
      .eq('email', email);
    return fail(res, 400, 'That code is not right.');
  }

  await sb.from('ai_login_codes').delete().eq('email', email);

  const browserUid = readUidCookie(req);
  const now = new Date().toISOString();

  const { data: existing } = await sb
    .from('ai_accounts')
    .select('id, uid, chats')
    .eq('email', email)
    .maybeSingle();

  let account;
  if (existing) {
    // The uid on the account wins: that is the one the boost and the uploads
    // belong to, even when this browser has its own by now.
    const uid = existing.uid || browserUid || mintUid();
    const { data: updated, error } = await sb
      .from('ai_accounts')
      .update({ uid, last_login_at: now })
      .eq('id', existing.id)
      .select('id, uid, chats')
      .single();
    if (error) return fail(res, 500, 'Could not sign you in: ' + error.message);
    account = updated;
  } else {
    const { data: created, error } = await sb
      .from('ai_accounts')
      .insert({ email, uid: browserUid || mintUid(), last_login_at: now })
      .select('id, uid, chats')
      .single();
    if (error) return fail(res, 500, 'Could not create the account: ' + error.message);
    account = created;
  }

  if (account.uid !== browserUid) setUidCookie(res, account.uid);

  const token = randomBytes(32).toString('base64url');
  const { error: sessErr } = await sb.from('ai_sessions').insert({
    token_hash: sha256(token),
    account_id: account.id,
    expires_at: new Date(Date.now() + SESSION_DAYS * 86_400_000).toISOString(),
  });
  if (sessErr) return fail(res, 500, 'Could not open a session: ' + sessErr.message);

  addCookie(res, sessionCookie(token));

  return res.status(200).json({
    ok: true,
    email,
    chats: Array.isArray(account.chats) ? account.chats : [],
  });
}

async function handleRegister(req, res, sb, body) {
  const v = validateUsernamePassword(body.username, body.password);
  if (v.error) return fail(res, 400, v.error);
  const username = v.username;
  const usernameKey = username.toLowerCase();

  const { data: existing } = await sb
    .from('ai_accounts')
    .select('id')
    .eq('username_key', usernameKey)
    .maybeSingle();
  if (existing) return fail(res, 409, 'That username is taken. Pick another one.');

  const browserUid = readUidCookie(req);
  const now = new Date().toISOString();
  const { data: created, error } = await sb
    .from('ai_accounts')
    .insert({
      username,
      password_hash: hashPassword(v.password),
      uid: browserUid || mintUid(),
      last_login_at: now,
    })
    .select('id, username, uid, chats')
    .single();
  if (error) {
    if (error.code === '23505') return fail(res, 409, 'That username is taken. Pick another one.');
    return fail(res, 500, 'Could not create the account: ' + error.message);
  }
  if (created.uid !== browserUid) setUidCookie(res, created.uid);
  const sessErr = await issueSession(res, sb, created);
  if (sessErr) return fail(res, 500, sessErr);
  return res.status(200).json({
    ok: true,
    username: created.username,
    chats: Array.isArray(created.chats) ? created.chats : [],
  });
}

async function handleLogin(req, res, sb, body) {
  const username = String(body.username || '').trim();
  const password = String(body.password == null ? '' : body.password);
  if (!username || !password) return fail(res, 400, 'Enter your username and password.');

  const { data: account } = await sb
    .from('ai_accounts')
    .select('id, username, password_hash, uid, chats')
    .eq('username_key', username.toLowerCase())
    .maybeSingle();
  if (!account || !account.password_hash || !checkPassword(password, account.password_hash)) {
    return fail(res, 401, 'Wrong username or password.');
  }

  const browserUid = readUidCookie(req);
  const uid = account.uid || browserUid || mintUid();
  const now = new Date().toISOString();
  const { data: updated, error } = await sb
    .from('ai_accounts')
    .update({ uid, last_login_at: now })
    .eq('id', account.id)
    .select('id, username, uid, chats')
    .single();
  if (error) return fail(res, 500, 'Could not sign you in: ' + error.message);
  if (updated.uid !== browserUid) setUidCookie(res, updated.uid);
  const sessErr = await issueSession(res, sb, updated);
  if (sessErr) return fail(res, 500, sessErr);
  return res.status(200).json({
    ok: true,
    username: updated.username,
    chats: Array.isArray(updated.chats) ? updated.chats : [],
  });
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  const sb = makeClient(res);
  if (!sb) return;

  const action = String(req.query.action || 'me').toLowerCase();
  const body = req.body && typeof req.body === 'object' ? req.body : {};

  if (action === 'me' && req.method === 'GET') {
    const account = await currentAccount(sb, req);
    if (!account) return res.status(200).json({ email: null, username: null, chats: [] });
    return res.status(200).json({
      email: account.email || null,
      username: account.username || null,
      chats: Array.isArray(account.chats) ? account.chats : [],
    });
  }

  if (action === 'register' && req.method === 'POST') return handleRegister(req, res, sb, body);
  if (action === 'login' && req.method === 'POST') return handleLogin(req, res, sb, body);
  if (action === 'start' && req.method === 'POST') return handleStart(res, sb, body);
  if (action === 'verify' && req.method === 'POST') return handleVerify(req, res, sb, body);

  if (action === 'logout' && req.method === 'POST') {
    const token = readSessionToken(req);
    if (token) await sb.from('ai_sessions').delete().eq('token_hash', sha256(token));
    clearSessionCookie(res);
    return res.status(200).json({ ok: true });
  }

  if (action === 'chats' && req.method === 'POST') {
    const account = await currentAccount(sb, req);
    if (!account) return fail(res, 401, 'Sign in first.');

    const chats = trimChats(body.chats);
    if (!chats) return fail(res, 400, 'Expected a list of chats.');

    const { error } = await sb
      .from('ai_accounts')
      .update({ chats, updated_at: new Date().toISOString() })
      .eq('id', account.id);
    if (error) return fail(res, 500, 'Could not save the chats: ' + error.message);

    return res.status(200).json({ ok: true, chats: chats.length });
  }

  // Site data (localStorage + readable cookies) saved under the account.
  if (action === 'data' && req.method === 'GET') {
    const account = await currentAccount(sb, req);
    if (!account) return fail(res, 401, 'Sign in first.');
    const { data: row } = await sb
      .from('ai_site_data')
      .select('data, updated_at')
      .eq('account_id', account.id)
      .maybeSingle();
    return res.status(200).json({
      ok: true,
      email: account.email,
      data: row ? row.data : null,
      updatedAt: row ? row.updated_at : null,
    });
  }

  if (action === 'data' && req.method === 'POST') {
    const account = await currentAccount(sb, req);
    if (!account) return fail(res, 401, 'Sign in first.');
    const snapshot = cleanSiteData(body.data);
    if (!snapshot) return fail(res, 400, 'That data is too big or not valid.');
    const now = new Date().toISOString();
    const { error } = await sb
      .from('ai_site_data')
      .upsert({ account_id: account.id, data: snapshot, updated_at: now }, { onConflict: 'account_id' });
    if (error) return fail(res, 500, 'Could not save your data: ' + error.message);
    return res.status(200).json({ ok: true, updatedAt: now });
  }

  return fail(res, 400, 'Unknown or missing action: ' + action);
}
