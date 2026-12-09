// Sends the six-digit sign-in code.
//
// Two ways, in order of preference:
//
//   1. The Apps Script web app that already serves the boost codes. It runs as
//      the owner's Google account, so the mail leaves from that Gmail address
//      and no new service or domain is needed. Needs the `sendcode` block in
//      google/apps-script.gs (SHEET_WEBAPP_URL + SHEET_TOKEN are already set).
//
//   2. Resend, when RESEND_API_KEY and MAIL_FROM are set. One HTTPS call, and
//      the sender must be a verified domain there.
//
// With neither, the endpoint says so instead of pretending to send.

const RESEND_URL = 'https://api.resend.com/emails';
const MINUTES = 10;

export function mailReady() {
  return (
    Boolean(process.env.RESEND_API_KEY && process.env.MAIL_FROM) ||
    Boolean(process.env.SHEET_WEBAPP_URL && process.env.SHEET_TOKEN)
  );
}

async function sendViaResend(to, code) {
  const key = process.env.RESEND_API_KEY;
  const from = process.env.MAIL_FROM;

  const text =
    `Your Apricity AI code is ${code}.\n\n` +
    `It works for ${MINUTES} minutes, and only once.\n` +
    `If you did not ask for this, ignore this message - nothing changes.\n`;

  // Kept plain on purpose: a code in a mail client is read, not admired, and
  // heavy HTML is the first thing a strict school or company filter drops.
  const html =
    `<p>Your Apricity AI code is <b style="font-size:22px;letter-spacing:4px">${code}</b>.</p>` +
    `<p>It works for ${MINUTES} minutes, and only once.<br>` +
    `If you did not ask for this, ignore this message - nothing changes.</p>`;

  const r = await fetch(RESEND_URL, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from, to: [to], subject: `Apricity AI code ${code}`, text, html }),
  }).catch(() => null);

  if (!r) return { ok: false, error: 'The mail service is unreachable right now.' };
  if (!r.ok) {
    const data = await r.json().catch(() => ({}));
    const detail = String(data.message || data.name || '').slice(0, 160);
    return { ok: false, error: detail || `The mail service refused the message (${r.status}).` };
  }
  return { ok: true };
}

async function sendViaAppsScript(to, code) {
  const r = await fetch(process.env.SHEET_WEBAPP_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      token: process.env.SHEET_TOKEN,
      action: 'sendcode',
      to,
      code,
      minutes: MINUTES,
    }),
  }).catch(() => null);

  if (!r) return { ok: false, error: 'The mail script is unreachable right now.' };

  // Apps Script answers with an HTML error page when the script itself throws,
  // so a JSON parse alone would hide the reason behind "refused the message".
  const raw = await r.text().catch(() => '');
  let data = {};
  try {
    data = raw.trim().startsWith('{') ? JSON.parse(raw) : {};
  } catch {
    data = {};
  }
  if (data.ok) return { ok: true };

  if (!raw.trim().startsWith('{')) {
    if (/permission to call MailApp|script\.send_mail/i.test(raw)) {
      return {
        ok: false,
        error:
          'The Apps Script has no permission to send mail yet. Open the script, run a function that calls ' +
          'MailApp once and allow it, then try again.',
      };
    }
    return { ok: false, error: 'The Apps Script returned an error page. Check its Executions list for the reason.' };
  }

  const map = {
    'unknown action':
      'The Apps Script does not send codes yet. Add the sendcode block from google/apps-script.gs and redeploy it.',
    unauthorized: 'SHEET_TOKEN does not match the TOKEN in the Apps Script.',
    missing: 'The mail script was given an address or a code it could not read.',
  };
  return { ok: false, error: map[data.error] || String(data.error || 'The mail script refused the message.') };
}

export async function sendCode(to, code) {
  if (process.env.RESEND_API_KEY && process.env.MAIL_FROM) return sendViaResend(to, code);
  if (process.env.SHEET_WEBAPP_URL && process.env.SHEET_TOKEN) return sendViaAppsScript(to, code);
  return {
    ok: false,
    error: 'No mail sender is set up: add the sendcode block to the Apps Script, or set RESEND_API_KEY and MAIL_FROM.',
  };
}
