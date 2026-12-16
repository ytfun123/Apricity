// Sends the six-digit Apricity account sign-in code.
//
// Two ways, in order of preference:
//
//   1. An Apps Script web app (MAIL_WEBAPP_URL + MAIL_TOKEN). It runs as the
//      Google account that owns the script, so the mail leaves from that Gmail
//      address and no new service or domain is needed. google/code-mail-script.gs
//      is the standalone script for a separate account. SHEET_WEBAPP_URL and
//      SHEET_TOKEN still work as a fallback, so the sendcode block in the boost
//      script can also answer.
//
//   2. Resend, when RESEND_API_KEY and MAIL_FROM are set. One HTTPS call, and
//      the sender must be a verified domain there.
//
// With neither, the endpoint says so instead of pretending to send.

const RESEND_URL = 'https://api.resend.com/emails';
const MINUTES = 10;

// The code script can be its own web app, away from the boost sheet.
function scriptUrl() {
  return process.env.MAIL_WEBAPP_URL || process.env.SHEET_WEBAPP_URL;
}

function scriptToken() {
  return process.env.MAIL_TOKEN || process.env.SHEET_TOKEN;
}

export function mailReady() {
  return Boolean(process.env.RESEND_API_KEY && process.env.MAIL_FROM) || Boolean(scriptUrl() && scriptToken());
}

async function sendViaResend(to, code) {
  const key = process.env.RESEND_API_KEY;
  const from = process.env.MAIL_FROM;

  const text =
    `Your Apricity code is ${code}.\n\n` +
    `It works for ${MINUTES} minutes, and only once.\n` +
    `If you did not ask for this, ignore this message - nothing changes.\n`;

  // Kept plain on purpose: a code in a mail client is read, not admired, and
  // heavy HTML is the first thing a strict school or company filter drops.
  const html =
    `<p>Your Apricity code is <b style="font-size:22px;letter-spacing:4px">${code}</b>.</p>` +
    `<p>It works for ${MINUTES} minutes, and only once.<br>` +
    `If you did not ask for this, ignore this message - nothing changes.</p>`;

  const r = await fetch(RESEND_URL, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from, to: [to], subject: `Apricity code ${code}`, text, html }),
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
  const r = await fetch(scriptUrl(), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      token: scriptToken(),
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
    unauthorized: 'MAIL_TOKEN does not match the TOKEN in the Apps Script.',
    'too soon': 'A code went to this address less than a minute ago. Wait a moment.',
    quota: 'The mail account has used its mail for today. Try again tomorrow.',
    missing: 'The mail script was given an address or a code it could not read.',
  };
  return { ok: false, error: map[data.error] || String(data.error || 'The mail script refused the message.') };
}

export async function sendCode(to, code) {
  if (process.env.RESEND_API_KEY && process.env.MAIL_FROM) return sendViaResend(to, code);
  if (scriptUrl() && scriptToken()) return sendViaAppsScript(to, code);
  return {
    ok: false,
    error: 'No mail sender is set up: add the sendcode block to the Apps Script, or set RESEND_API_KEY and MAIL_FROM.',
  };
}
