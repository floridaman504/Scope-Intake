// Shared helpers for Lead Lifeline (save-first inbound calls and texts).
// Design: "Scope Command Center: Phase 2 Design (Solo slice)".
//
// Dependency-free on purpose (raw fetch to Supabase REST, Twilio and Resend),
// same as api/_lib/errorResponse.js, so a failure in one library can never
// take the alert path down with it. Filename starts with an underscore so
// Vercel does not turn it into a route.
//
// Env vars (set in Vercel):
//   SUPABASE_SERVICE_ROLE_KEY, VITE_SUPABASE_URL  (already set)
//   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN         (new)
//   RESEND_API_KEY                                (already set)
//   LIFELINE_FALLBACK_PHONES, LIFELINE_FALLBACK_EMAILS
//       Comma-separated. Used when the database cannot be read, so the owner
//       is still alerted while Supabase is down. Also added to every alert.
//   TWILIO_WEBHOOK_URL (optional) -- exact URL Twilio calls, if it differs
//       from the one derived from request headers.

import crypto from 'node:crypto';

export function splitList(value) {
  return String(value || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

// Twilio signs each webhook: base64(HMAC-SHA1(authToken, url + sorted
// key+value pairs)). Anything unsigned or wrongly signed is rejected, so
// nobody can forge leads by posting to this URL directly.
export function twilioSignatureValid({ authToken, url, params, signature }) {
  if (!authToken || !signature || !url) return false;
  const data =
    url +
    Object.keys(params)
      .sort()
      .map((k) => k + params[k])
      .join('');
  const expected = crypto.createHmac('sha1', authToken).update(data).digest('base64');
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Carrier-standard keywords. YES is deliberately NOT here: it is the
// after-hours rate acceptance reply, not an opt-in.
const STOP_WORDS = ['stop', 'stopall', 'unsubscribe', 'cancel', 'end', 'quit'];
const START_WORDS = ['start', 'unstop'];

export function classifyKeyword(body) {
  const word = String(body || '').trim().toLowerCase();
  if (STOP_WORDS.includes(word)) return 'opt_out';
  if (START_WORDS.includes(word)) return 'opt_in';
  return null;
}

function supabaseConfig() {
  const url = process.env.VITE_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('Supabase service configuration is missing');
  return { url, key };
}

// Thin REST helper. Throws on any non-2xx so callers cannot mistake a
// failed save for a successful one.
export async function sb(path, { method = 'GET', body, prefer } = {}) {
  const { url, key } = supabaseConfig();
  const res = await fetch(`${url}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      ...(prefer ? { Prefer: prefer } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Supabase ${method} ${path.split('?')[0]} failed: ${res.status} ${text.slice(0, 200)}`);
  }
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

export async function sendSms({ to, from, body }) {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  if (!sid || !token) throw new Error('Twilio credentials are missing');
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${sid}:${token}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ To: to, From: from, Body: body }).toString(),
  });
  if (!res.ok) throw new Error(`Twilio send to ${to} failed: ${res.status}`);
  return res.json().catch(() => ({}));
}

export async function sendEmail({ to, subject, text }) {
  const key = process.env.RESEND_API_KEY;
  if (!key) throw new Error('RESEND_API_KEY is missing');
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: 'Scope Alerts <alerts@mail.scopwell.com>',
      to,
      subject,
      text,
    }),
  });
  if (!res.ok) throw new Error(`Email send failed: ${res.status}`);
}

// Who gets alerted for a company: its active owners and dispatchers
// (email always, text when a phone is on file), plus the env fallback lists.
// If the database cannot be read, the fallback lists alone are used --
// that is exactly the case this exists for.
export async function alertRecipients(companyId) {
  const phones = new Set(splitList(process.env.LIFELINE_FALLBACK_PHONES));
  const emails = new Set(splitList(process.env.LIFELINE_FALLBACK_EMAILS));
  if (companyId) {
    try {
      const rows = await sb(
        `employees?company_id=eq.${encodeURIComponent(companyId)}&role=in.(owner,dispatcher)&deactivated_at=is.null&select=email,phone_e164`
      );
      for (const r of rows || []) {
        if (r.email) emails.add(r.email);
        if (r.phone_e164) phones.add(r.phone_e164);
      }
    } catch (err) {
      console.error('Could not read recipients, using fallback lists only:', err);
    }
  }
  return { phones: [...phones], emails: [...emails] };
}

// Sends the alert to everyone by text and email. Returns how many sends
// succeeded; the caller treats 0 as "nobody was reached".
export async function sendAlert({ recipients, fromNumber, subject, text }) {
  const jobs = [
    ...recipients.phones.map((to) => sendSms({ to, from: fromNumber, body: text })),
    ...(recipients.emails.length ? [sendEmail({ to: recipients.emails, subject, text })] : []),
  ];
  const results = await Promise.allSettled(jobs);
  results.forEach((r) => {
    if (r.status === 'rejected') console.error('Alert send failed:', r.reason);
  });
  return results.filter((r) => r.status === 'fulfilled').length;
}
