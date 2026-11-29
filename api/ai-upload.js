// /api/ai-upload.js — takes an image from the browser and parks it in Supabase.
//
// The bytes never touch the Pi's disk and never touch Vercel's build output:
// browser -> this function -> Supabase Storage -> (later) the Pi reads it over
// a short-lived signed URL. That keeps a 3 MB JPEG out of the Pi's memory and
// off its SD card entirely.
//
// The body is JSON with a base64 data URL rather than multipart, because
// Vercel's function body limit is 4.5 MB either way and JSON avoids any
// binary-body-parsing surprises. MAX_UPLOAD_BYTES is 3 MB raw, which is ~4 MB
// once base64-encoded, so it fits.

import { createClient } from '@supabase/supabase-js';
import { randomUUID } from 'crypto';
import {
  getIdentity,
  supabaseAdmin,
  AI_BUCKET,
  MAX_UPLOAD_BYTES,
  ALLOWED_IMAGE_TYPES,
} from './_lib/identity.js';

const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const id = getIdentity(req, res);
  if (!id) return res.status(500).json({ error: 'AI_SHARED_SECRET not set in Vercel env vars' });

  const cfg = supabaseAdmin();
  if (!cfg) {
    return res.status(500).json({ error: 'AI_SUPABASE_URL / AI_SUPABASE_SERVICE_KEY not set' });
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const dataUrl = String(body.dataUrl || '');
  const m = dataUrl.match(/^data:([a-z0-9.+/-]+);base64,(.+)$/i);
  if (!m) return res.status(400).json({ error: 'Expected a base64 data URL.' });

  const mime = m[1].toLowerCase();
  if (!ALLOWED_IMAGE_TYPES.has(mime)) {
    return res.status(415).json({ error: 'Images only (png, jpeg, webp, gif).' });
  }

  let buffer;
  try {
    buffer = Buffer.from(m[2], 'base64');
  } catch {
    return res.status(400).json({ error: 'That file could not be decoded.' });
  }
  if (!buffer.length) return res.status(400).json({ error: 'Empty file.' });
  if (buffer.length > MAX_UPLOAD_BYTES) {
    return res.status(413).json({
      error: `That image is ${(buffer.length / 1048576).toFixed(1)} MB. The limit is 3 MB.`,
    });
  }

  const sb = createClient(cfg.url, cfg.key, { auth: { persistSession: false } });
  const fileId = randomUUID();
  // Path is namespaced by chat id so a purge is a single prefix delete.
  const path = `${id.uid}/${fileId}.${EXT[mime] || 'bin'}`;

  const now = new Date().toISOString();
  const { error: chatErr } = await sb
    .from('ai_chats')
    .upsert({ chat_id: id.uid, last_used_at: now }, { onConflict: 'chat_id' });
  if (chatErr) return res.status(500).json({ error: 'Could not open the chat: ' + chatErr.message });

  const { error: upErr } = await sb.storage
    .from(AI_BUCKET)
    .upload(path, buffer, { contentType: mime, upsert: false });
  if (upErr) return res.status(500).json({ error: 'Upload failed: ' + upErr.message });

  const { error: rowErr } = await sb.from('ai_files').insert({
    id: fileId,
    chat_id: id.uid,
    path,
    mime,
    bytes: buffer.length,
  });
  if (rowErr) {
    await sb.storage.from(AI_BUCKET).remove([path]);
    return res.status(500).json({ error: 'Could not record the file: ' + rowErr.message });
  }

  return res.status(200).json({
    id: fileId,
    name: String(body.name || '').slice(0, 120),
    mime,
    bytes: buffer.length,
  });
}
