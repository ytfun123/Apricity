// Shared visitor identity for the AI functions.
//
// The underscore prefix keeps this out of Vercel's route table: files in /api
// starting with "_" are not turned into endpoints.
//
// One stable, anonymous id per browser. An account is optional: it stores the
// uid it was made with, so signing in on another device restores the same one
// (and with it the boost and the files). HttpOnly so page scripts cannot read
// or rewrite it, and signed so the Pi knows the uid came from us rather than
// from someone editing a header by hand.

import { createHmac, randomUUID } from 'crypto';

export const UID_COOKIE = 'apricity_ai_uid';
const UID_RE = /^[a-f0-9]{32}$/;
const YEAR_SECONDS = 60 * 60 * 24 * 365;

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function signedUid(uid, secret) {
  return uid + '.' + createHmac('sha256', secret).update(uid).digest('base64url');
}

export function readUidCookie(req) {
  const uid = parseCookies(req.headers.cookie)[UID_COOKIE];
  return uid && UID_RE.test(uid) ? uid : null;
}

export function mintUid() {
  return randomUUID().replace(/-/g, '');
}

// A response can carry more than one cookie (account session + uid), so the
// header is kept as a list instead of being overwritten.
export function addCookie(res, cookie) {
  const prev = res.getHeader('Set-Cookie');
  if (!prev) res.setHeader('Set-Cookie', cookie);
  else res.setHeader('Set-Cookie', Array.isArray(prev) ? [...prev, cookie] : [prev, cookie]);
}

export function setUidCookie(res, uid) {
  const secure = process.env.VERCEL_ENV === 'production' ? '; Secure' : '';
  addCookie(
    res,
    `${UID_COOKIE}=${uid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${YEAR_SECONDS}${secure}`
  );
}

// Returns { uid, identity } or null if the function is misconfigured.
export function getIdentity(req, res) {
  const secret = process.env.AI_SHARED_SECRET;
  if (!secret) return null;

  let uid = parseCookies(req.headers.cookie)[UID_COOKIE];
  if (!uid || !UID_RE.test(uid)) {
    uid = mintUid();
    setUidCookie(res, uid);
  }
  return { uid, identity: signedUid(uid, secret) };
}

// Files and chat history belong to exactly one uid, so the uid doubled as the
// chat id. That keeps "delete my chat" a single, unambiguous operation.
export function supabaseAdmin() {
  // The AI has its own Supabase project ("ai-files"), deliberately separate
  // from the ChillCord one behind SUPABASE_URL/SUPABASE_KEY. Uploads must never
  // be able to touch site data, and a leaked site key must never reach them.
  const url = process.env.AI_SUPABASE_URL;
  // Storage writes and these tables have no RLS policies on purpose, so a
  // publishable key cannot do it -- the service key is required.
  const key = process.env.AI_SUPABASE_SERVICE_KEY;
  if (!url || !key) return null;
  return { url, key };
}

export const AI_BUCKET = 'ai-uploads';
export const MAX_UPLOAD_BYTES = 3 * 1024 * 1024;
export const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
