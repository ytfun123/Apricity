// /api/ai-cleanup.js — the 90-day retention sweep.
//
// Runs once a day from vercel.json crons. A chat is deleted when it has not
// been used for RETENTION_DAYS, which is the rule you asked for: files stay
// until the chat is deleted outright, or until it goes quiet for three months.
//
// Vercel sends `Authorization: Bearer <CRON_SECRET>` on scheduled runs, so a
// stranger calling this URL gets a 401 instead of an empty database.

import { createClient } from '@supabase/supabase-js';
import { supabaseAdmin, AI_BUCKET } from './_lib/identity.js';

const RETENTION_DAYS = 90;
const BATCH = 200;

export default async function handler(req, res) {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.authorization !== `Bearer ${secret}`) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  const cfg = supabaseAdmin();
  if (!cfg) {
    return res.status(500).json({ error: 'AI_SUPABASE_URL / AI_SUPABASE_SERVICE_KEY not set' });
  }
  const sb = createClient(cfg.url, cfg.key, { auth: { persistSession: false } });

  const cutoff = new Date(Date.now() - RETENTION_DAYS * 86_400_000).toISOString();

  const { data: chats, error } = await sb
    .from('ai_chats')
    .select('chat_id')
    .lt('last_used_at', cutoff)
    .limit(BATCH);

  if (error) return res.status(500).json({ error: error.message });
  if (!chats || !chats.length) {
    return res.status(200).json({ ok: true, cutoff, chats: 0, files: 0 });
  }

  let removedFiles = 0;

  for (const chat of chats) {
    const { data: files } = await sb.from('ai_files').select('path').eq('chat_id', chat.chat_id);
    const paths = (files || []).map((f) => f.path);
    if (paths.length) {
      // Storage first: if this half fails we keep the rows and the next run
      // retries, rather than orphaning objects nothing points at.
      const { error: rmErr } = await sb.storage.from(AI_BUCKET).remove(paths);
      if (rmErr) continue;
      removedFiles += paths.length;
    }
    await sb.from('ai_files').delete().eq('chat_id', chat.chat_id);
    await sb.from('ai_chats').delete().eq('chat_id', chat.chat_id);
  }

  return res.status(200).json({ ok: true, cutoff, chats: chats.length, files: removedFiles });
}
