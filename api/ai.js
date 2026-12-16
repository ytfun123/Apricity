// /api/ai.js — the only public face of the Pi-hosted AI.
//
// The Pi is reachable through a tunnel (Tailscale Funnel or a Cloudflare
// tunnel). This function is what the browser talks to, so the tunnel hostname
// and the shared secret never leave the server.
//
// SETUP — Vercel → Settings → Environment Variables:
//   PI_AI_URL             https://pi.your-tailnet.ts.net   (no trailing slash)
//   AI_SHARED_SECRET      long random string, identical to the gateway's
//   AI_SUPABASE_URL       https://<ref>.supabase.co  (the ai-files project)
//   AI_SUPABASE_SERVICE_KEY  that project's service_role key (storage + tables)
//   CRON_SECRET           any random string; Vercel sends it to /api/ai-cleanup
//
// Endpoints, all same-origin so there is no CORS and no cookie weirdness:
//   GET  /api/ai?action=status   queue length + how busy it is (CDN cached)
//   POST /api/ai?action=chat     { messages, files } -> SSE stream
//   GET  /api/ai?action=boost    the caller's boost state
//   POST /api/ai?action=boost    { code, speedPref } or { action:"trade", ... }
//   POST /api/ai?action=delete   drop this chat's files and history rows
//
// Uploads live in /api/ai-upload; the 90-day sweep lives in /api/ai-cleanup.
// maxDuration is raised in vercel.json — a slow local model needs it.

import { createClient } from '@supabase/supabase-js';
import { createHash } from 'crypto';
import { getIdentity, supabaseAdmin, AI_BUCKET } from './_lib/identity.js';

const SIGNED_URL_TTL = 120;

async function forwardJson(res, url, init) {
  const upstream = await fetch(url, init).catch(() => null);
  if (!upstream) {
    return res.status(503).json({ error: 'The AI box is unreachable right now.' });
  }
  const text = await upstream.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  return res.status(upstream.status).json(data);
}

// Remember the chat so the 90-day sweep knows how long it has been idle.
async function touchChat(sb, chatId) {
  const now = new Date().toISOString();
  await sb
    .from('ai_chats')
    .upsert({ chat_id: chatId, last_used_at: now }, { onConflict: 'chat_id', ignoreDuplicates: false })
    .select();
}

// Turn stored file ids into short-lived signed URLs. The Pi fetches the bytes
// from Supabase directly, so nothing is ever written to its disk, and the
// bucket stays private.
async function resolveFiles(sb, chatId, ids) {
  if (!Array.isArray(ids) || !ids.length) return { urls: [], error: null };

  const { data, error } = await sb
    .from('ai_files')
    .select('id, path')
    .in('id', ids.slice(0, 3))
    .eq('chat_id', chatId);

  if (error) return { urls: [], error: error.message };
  if (!data || !data.length) return { urls: [], error: null };

  const urls = [];
  for (const row of data) {
    const { data: signed, error: signErr } = await sb.storage
      .from(AI_BUCKET)
      .createSignedUrl(row.path, SIGNED_URL_TTL);
    if (!signErr && signed?.signedUrl) urls.push(signed.signedUrl);
  }
  return { urls, error: null };
}

async function handleChat(req, res, identity) {
  const base = String(process.env.PI_AI_URL || '').replace(/\/+$/, '');
  const cfg = supabaseAdmin();
  if (!cfg) return res.status(500).json({ error: 'AI_SUPABASE_URL / AI_SUPABASE_SERVICE_KEY not set' });

  const sb = createClient(cfg.url, cfg.key, { auth: { persistSession: false } });
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const chatId = identity.uid;

  await touchChat(sb, chatId);

  const { urls, error } = await resolveFiles(sb, chatId, body.files);
  if (error) return res.status(500).json({ error: 'Could not read those files: ' + error });

  const upstream = await fetch(`${base}/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-apricity-uid': identity.identity },
    body: JSON.stringify({ messages: body.messages, images: urls }),
  }).catch(() => null);

  if (!upstream) return res.status(503).json({ error: 'The AI box is unreachable right now.' });

  res.status(upstream.status);
  res.setHeader('Content-Type', upstream.headers.get('content-type') || 'text/event-stream');
  res.setHeader('Cache-Control', 'no-store, no-transform');
  res.setHeader('X-Accel-Buffering', 'no');

  if (!upstream.body) return res.end();

  // Stream straight through so tokens appear as the Pi produces them.
  try {
    for await (const chunk of upstream.body) res.write(chunk);
  } catch {
    /* client hung up */
  }
  return res.end();
}

// "Chat is deleted" — remove the files and the history rows for this browser.
// With several chats per browser the page sends only the file ids that one chat
// uploaded, so deleting it cannot wipe another chat's images. No ids means the
// old behaviour: drop everything this browser owns.
async function handleDelete(res, identity, ids) {
  const cfg = supabaseAdmin();
  if (!cfg) return res.status(500).json({ error: 'AI_SUPABASE_URL / AI_SUPABASE_SERVICE_KEY not set' });
  const sb = createClient(cfg.url, cfg.key, { auth: { persistSession: false } });

  const wanted = Array.isArray(ids) ? ids.filter((x) => typeof x === 'string').slice(0, 100) : [];

  let query = sb.from('ai_files').select('path').eq('chat_id', identity.uid);
  if (wanted.length) query = query.in('id', wanted);
  const { data: files } = await query;
  const paths = (files || []).map((f) => f.path);
  if (paths.length) await sb.storage.from(AI_BUCKET).remove(paths);

  if (wanted.length) {
    // Keep the ai_chats row: the browser still has other chats to track.
    await sb.from('ai_files').delete().eq('chat_id', identity.uid).in('id', wanted);
    return res.status(200).json({ deleted: paths.length });
  }

  await sb.from('ai_files').delete().eq('chat_id', identity.uid);
  await sb.from('ai_chats').delete().eq('chat_id', identity.uid);

  return res.status(200).json({ deleted: paths.length });
}

// Codes can live in a private Google Sheet instead of on the Pi. The sheet is
// the source of truth: it validates the code, binds it to this browser, and
// hands back the level and duration. The Pi is only told the outcome, so there
// is nothing to copy onto it any more.
async function redeemViaSheet(res, base, body, id) {
  const url = process.env.SHEET_WEBAPP_URL;
  const token = process.env.SHEET_TOKEN;
  if (!token) return res.status(500).json({ error: 'SHEET_TOKEN not set in Vercel env vars' });

  const hash = createHash('sha256').update(String(body.code).trim().toUpperCase()).digest('hex');

  const lookup = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token, action: 'redeem', hash, uid: id.uid, fp: String(body.fp || '').slice(0, 80) }),
  }).catch(() => null);

  if (!lookup) return res.status(503).json({ error: 'The code list is unreachable right now.' });

  const data = await lookup.json().catch(() => ({}));
  if (!data.ok) {
    const map = {
      notfound: [404, "That code isn't valid."],
      revoked: [403, 'That code was revoked.'],
      taken: [409, 'That code is already in use.'],
      unauthorized: [500, 'The sheet token does not match the script.'],
      busy: [503, 'The code list is busy. Try again in a second.'],
    };
    const [status, message] = map[data.error] || [502, 'The code list refused that request.'];
    return res.status(status).json({ error: message });
  }

  const grant = await fetch(`${base}/grant`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-shared-secret': process.env.AI_SHARED_SECRET },
    body: JSON.stringify({
      uid: id.uid,
      level: data.level,
      days: data.days,
      speedPref: Number(body.speedPref) || 0,
    }),
  }).catch(() => null);

  if (!grant || !grant.ok) {
    // The code was marked used a moment ago. Give it back so a dead Pi does not
    // cost someone their boost. Fire and forget: the user's next attempt will
    // simply try again.
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, action: 'release', hash, uid: id.uid }),
    }).catch(() => {});
    return res.status(503).json({ error: 'Your code is valid but the AI box is offline. Try again shortly.' });
  }

  const result = await grant.json().catch(() => ({}));
  return res.status(200).json(result);
}

export default async function handler(req, res) {
  const id = getIdentity(req, res);
  if (!id) {
    return res.status(500).json({ error: 'AI_SHARED_SECRET not set in Vercel env vars' });
  }

  const base = String(process.env.PI_AI_URL || '').replace(/\/+$/, '');
  const action = String(req.query.action || 'status').toLowerCase();

  if (action === 'status' && req.method === 'GET') {
    const upstream = await fetch(`${base}/status`, { cache: 'no-store' }).catch(() => null);
    // Every visitor polls this, so let the edge absorb almost all of it: the
    // function runs once per couple of seconds per region, not once per visitor.
    // Keep the stale window short: after the Pi comes back, the page should say
    // so within a few seconds instead of up to half a minute later.
    res.setHeader('Cache-Control', 'public, s-maxage=2, stale-while-revalidate=4');
    if (!upstream) {
      return res.status(200).json({ state: 'offline', activeUsers: 0, queued: 0, etaSeconds: 0 });
    }
    return res.status(200).json(await upstream.json().catch(() => ({ state: 'offline' })));
  }

  if (action === 'boost' && req.method === 'GET') {
    return forwardJson(res, `${base}/boost`, {
      headers: { 'x-apricity-uid': id.identity },
      cache: 'no-store',
    });
  }

  if (action === 'boost' && req.method === 'POST') {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const isTrade = String(body.action || 'redeem') === 'trade';

    // Redemption can be sheet-backed; trading is always handled by the Pi,
    // because it depends on what that person already holds.
    if (process.env.SHEET_WEBAPP_URL && !isTrade && body.code) {
      return redeemViaSheet(res, base, body, id);
    }

    return forwardJson(res, `${base}/boost`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-apricity-uid': id.identity },
      body: JSON.stringify(body),
    });
  }

  // Cut this person's answer short: the gateway aborts the model's stream and
  // lets the next visitor in line go. The page also drops its own connection,
  // so this only has to be best effort.
  if (action === 'stop' && req.method === 'POST') {
    return forwardJson(res, `${base}/stop`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-apricity-uid': id.identity },
      body: '{}',
    });
  }

  if (action === 'chat') {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return res.status(405).json({ error: 'Method not allowed' });
    }
    return handleChat(req, res, id);
  }

  if (action === 'delete' && req.method === 'POST') {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    return handleDelete(res, id, body.files);
  }

  return res.status(400).json({ error: 'Unknown or missing action: ' + action });
}
