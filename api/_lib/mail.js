// Sends the six-digit sign-in code. One HTTPS call to Resend, no SDK and no
// extra dependency: the whole provider surface we need is a POST with a key.
//
// Env vars (Vercel → Settings → Environment Variables):
//   RESEND_API_KEY   from resend.com
//   MAIL_FROM        a sender that Resend has verified, e.g.
//                    "Apricity AI <hello@yourdomain.com>"
//
// A free Resend account without a domain can only send from onboarding@resend.dev
// and only to the address that owns the account, which is fine for a test.

const RESEND_URL = 'https://api.resend.com/emails';
const MINUTES = 10;

export function mailReady() {
  return Boolean(process.env.RESEND_API_KEY && process.env.MAIL_FROM);
}

export async function sendCode(to, code) {
  const key = process.env.RESEND_API_KEY;
  const from = process.env.MAIL_FROM;
  if (!key || !from) return { ok: false, error: 'RESEND_API_KEY or MAIL_FROM is not set in Vercel env vars.' };

  const text =
    `Your Apricity AI code is ${code}.\n\n` +
    `It works for ${MINUTES} minutes, and only once.\n` +
    `If you did not ask for this, ignore this message — nothing changes.\n`;

  // Kept plain on purpose: a code in a mail client is read, not admired, and
  // heavy HTML is the first thing a strict school or company filter drops.
  const html =
    `<p>Your Apricity AI code is <b style="font-size:22px;letter-spacing:4px">${code}</b>.</p>` +
    `<p>It works for ${MINUTES} minutes, and only once.<br>` +
    `If you did not ask for this, ignore this message — nothing changes.</p>`;

  const r = await fetch(RESEND_URL, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from, to: [to], subject: `Apricity AI code ${code}`, text, html }),
  }).catch(() => null);

  if (!r) return { ok: false, error: 'The mail service is unreachable right now.' };
  if (!r.ok) {
    const data = await r.json().catch(() => ({}));
    // 403 usually means the sender domain is not verified, which is the one
    // mistake the owner can fix in a minute. Say so instead of "failed".
    const detail = String(data.message || data.name || '').slice(0, 160);
    return { ok: false, error: detail || `The mail service refused the message (${r.status}).` };
  }
  return { ok: true };
}
