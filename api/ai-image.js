// /api/ai-image — fetch one picture from the open web for the chat.
//
// The browser never loads a pasted image URL itself: that hands the visitor's IP
// to a stranger, and a 1x1 pixel is a tracking beacon. This function fetches it
// instead, but only after deciding the address is public, the answer really is
// an image, and the file is small enough to be worth a local model's time.
//
// Rules, all of them deliberate:
//   https only            no plain http, no logins, no odd ports
//   public hosts only     checked on every hop, so it cannot reach the LAN
//   redirects followed    but re-checked, and never to a private address
//   four types only       png, jpeg, webp, gif — never svg, which can carry script
//   magic bytes checked   the content-type header is a claim, not proof
//   3 MB cap              streamed, so a huge file cannot fill the function
//   Wikimedia originals   asked for at a modest width first, because a 4.9 MB
//                         map is useless in a chat bubble and Vercel cannot
//                         return more than 4.5 MB anyway
//
// Shared by two callers: the picture answers the gateway produces, and any image
// link a visitor pastes into the composer.

import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

const MAX_BYTES = 3 * 1024 * 1024;
const TIMEOUT_MS = 12_000;
const MAX_HOPS = 3;
const OK_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

function privateIpv4(ip) {
  const [a, b] = ip.split('.').map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    (a === 169 && b === 254) || // link-local
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224 // multicast and reserved
  );
}

function publicAddress(ip) {
  if (isIP(ip) === 4) return !privateIpv4(ip);
  const low = String(ip).toLowerCase();
  if (low === '::1' || low === '::') return false;
  if (low.startsWith('fe80') || low.startsWith('fc') || low.startsWith('fd')) return false;
  const mapped = low.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return !privateIpv4(mapped[1]);
  return true;
}

function looksLikeImage(buf, type) {
  if (buf.length < 12) return false;
  if (type === 'image/png') return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  if (type === 'image/jpeg') return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (type === 'image/gif') return buf.slice(0, 4).toString('latin1') === 'GIF8';
  if (type === 'image/webp') {
    return buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP';
  }
  return false;
}

// A full-size Wikimedia original is often several megabytes. Asking Commons for
// the same file at 800px gives a picture that fits a bubble; the retry below
// drops to 600px for the few files that are still too heavy at 800.
function shrinkWikimedia(url) {
  try {
    const u = new URL(url);
    if (u.hostname !== 'upload.wikimedia.org') return url;
    if (!u.pathname.startsWith('/wikipedia/commons/') || u.pathname.includes('/thumb/')) return url;
    const name = decodeURIComponent(u.pathname.split('/').pop() || '');
    if (!name) return url;
    return 'https://commons.wikimedia.org/wiki/Special:FilePath/' + encodeURIComponent(name) + '?width=800';
  } catch {
    return url;
  }
}

async function checkDestination(raw) {
  const u = raw instanceof URL ? raw : new URL(raw);
  if (u.protocol !== 'https:') return { error: [400, 'Only https image links are accepted.'] };
  if (u.username || u.password || u.port) {
    return { error: [400, 'That link has a login or a port in it, which is not allowed.'] };
  }
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return { error: [400, 'That address is not reachable from here.'] };
  }
  let addresses;
  try {
    addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
  } catch {
    return { error: [400, 'That address could not be looked up.'] };
  }
  if (!addresses.length || addresses.some((a) => !publicAddress(a.address))) {
    return { error: [400, 'That address is private, so it was not fetched.'] };
  }
  return { url: u };
}

async function fetchPicture(startUrl, signal) {
  let current = startUrl;

  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    const checked = await checkDestination(current);
    if (checked.error) return { error: checked.error };

    const r = await fetch(checked.url, {
      signal,
      redirect: 'manual',
      headers: {
        accept: 'image/png,image/jpeg,image/webp,image/gif',
        'user-agent': 'Apricity/1.0 (chat image fetch)',
      },
    });

    if (r.status >= 300 && r.status < 400) {
      const loc = r.headers.get('location');
      if (!loc) return { error: [400, 'That link redirects nowhere.'] };
      current = new URL(loc, checked.url).toString();
      continue;
    }
    if (!r.ok || !r.body) return { error: [502, 'That site did not return an image.'] };

    const type = String(r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!OK_TYPES.has(type)) return { error: [400, 'That link is not a png, jpeg, webp or gif.'] };

    const declared = Number(r.headers.get('content-length') || 0);
    if (declared > MAX_BYTES) return { tooBig: true };

    const reader = r.body.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_BYTES) {
        try { await reader.cancel(); } catch { /* already gone */ }
        return { tooBig: true };
      }
      chunks.push(Buffer.from(value));
    }

    const buf = Buffer.concat(chunks);
    if (!buf.length || !looksLikeImage(buf, type)) {
      return { error: [400, 'That file is not really an image.'] };
    }
    return { type, buf };
  }

  return { error: [400, 'That link redirects too many times.'] };
}

export default async function handler(req, res) {
  const raw = String((req.query && req.query.url) || '');
  let target;
  try {
    target = new URL(raw);
  } catch {
    return res.status(400).json({ error: 'That is not a link.' });
  }

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);

  try {
    const original = target.toString();
    const shrunk = shrinkWikimedia(original);
    const tries = [shrunk];
    if (shrunk !== original) tries.push(shrunk.replace(/width=\d+/, 'width=600'));

    for (const url of tries) {
      const out = await fetchPicture(url, ctl.signal);
      if (out.tooBig) continue;
      if (out.error) return res.status(out.error[0]).json({ error: out.error[1] });

      res.setHeader('content-type', out.type);
      res.setHeader('content-length', String(out.buf.length));
      res.setHeader('cache-control', 'public, max-age=3600');
      res.setHeader('x-content-type-options', 'nosniff');
      return res.status(200).send(out.buf);
    }

    return res.status(413).json({ error: 'That image is bigger than 3 MB.' });
  } catch {
    return res.status(504).json({ error: 'Fetching that image took too long.' });
  } finally {
    clearTimeout(timer);
  }
}
