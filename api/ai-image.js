// /api/ai-image — fetch one picture from the open web for the chat.
//
// The browser never loads a pasted image URL itself: that hands the visitor's IP
// to a stranger, and a 1x1 pixel is a tracking beacon. This function fetches it
// instead, but only after deciding the address is public, the answer really is
// an image, and the file is small enough to be worth a local model's time.
//
// Rules, all of them deliberate:
//   https only            no plain http, no logins, no odd ports
//   public hosts only     resolved first, so a hostname cannot point at us
//   no redirects          a redirect is how an allowlist gets bypassed
//   four types only       png, jpeg, webp, gif — never svg, which can carry script
//   magic bytes checked   the content-type header is a claim, not proof
//   3 MB cap              streamed, so a huge file cannot fill the function

import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

const MAX_BYTES = 3 * 1024 * 1024;
const TIMEOUT_MS = 10_000;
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

export default async function handler(req, res) {
  const raw = String((req.query && req.query.url) || '');
  let target;
  try {
    target = new URL(raw);
  } catch {
    return res.status(400).json({ error: 'That is not a link.' });
  }

  if (target.protocol !== 'https:') {
    return res.status(400).json({ error: 'Only https image links are accepted.' });
  }
  if (target.username || target.password || target.port) {
    return res.status(400).json({ error: 'That link has a login or a port in it, which is not allowed.' });
  }

  const host = target.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return res.status(400).json({ error: 'That address is not reachable from here.' });
  }

  let addresses;
  try {
    addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
  } catch {
    return res.status(400).json({ error: 'That address could not be looked up.' });
  }
  if (!addresses.length || addresses.some((a) => !publicAddress(a.address))) {
    return res.status(400).json({ error: 'That address is private, so it was not fetched.' });
  }

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const upstream = await fetch(target, {
      signal: ctl.signal,
      redirect: 'manual',
      headers: {
        accept: 'image/png,image/jpeg,image/webp,image/gif',
        'user-agent': 'Apricity/1.0 (chat image fetch)',
      },
    });

    if (upstream.status >= 300 && upstream.status < 400) {
      return res.status(400).json({ error: 'That link redirects somewhere else, so it was not followed.' });
    }
    if (!upstream.ok || !upstream.body) {
      return res.status(502).json({ error: 'That site did not return an image.' });
    }

    const type = String(upstream.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!OK_TYPES.has(type)) {
      return res.status(400).json({ error: 'That link is not a png, jpeg, webp or gif.' });
    }
    const declared = Number(upstream.headers.get('content-length') || 0);
    if (declared > MAX_BYTES) {
      return res.status(413).json({ error: 'That image is bigger than 3 MB.' });
    }

    const reader = upstream.body.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_BYTES) {
        ctl.abort();
        return res.status(413).json({ error: 'That image is bigger than 3 MB.' });
      }
      chunks.push(Buffer.from(value));
    }

    const buf = Buffer.concat(chunks);
    if (!buf.length || !looksLikeImage(buf, type)) {
      return res.status(400).json({ error: 'That file is not really an image.' });
    }

    res.setHeader('content-type', type);
    res.setHeader('content-length', String(buf.length));
    res.setHeader('cache-control', 'public, max-age=3600');
    res.setHeader('x-content-type-options', 'nosniff');
    return res.status(200).send(buf);
  } catch {
    return res.status(504).json({ error: 'Fetching that image took too long.' });
  } finally {
    clearTimeout(timer);
  }
}
