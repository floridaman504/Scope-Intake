// Tests for the Lead Lifeline inbound text webhook (api/v1/inbound-sms.js).
// Everything runs through the real exported handler with `fetch` stubbed to
// a small router, so no request leaves the process (same approach as
// check-missed-leads.test.js).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import handler from './inbound-sms.js';

const ENV = {
  VITE_SUPABASE_URL: 'https://example.supabase.co',
  VITE_SUPABASE_ANON_KEY: 'anon-key',
  SUPABASE_SERVICE_ROLE_KEY: 'service-key',
  TWILIO_ACCOUNT_SID: 'ACtest',
  TWILIO_AUTH_TOKEN: 'twilio-token',
  RESEND_API_KEY: 'resend-key',
  LIFELINE_FALLBACK_PHONES: '+18505550111',
  LIFELINE_FALLBACK_EMAILS: 'fallback@example.com',
  TWILIO_WEBHOOK_URL: 'https://scope-intake.vercel.app/api/v1/inbound-sms',
};

const PARAMS = {
  MessageSid: 'SM123',
  From: '+18505550142',
  To: '+18505550100',
  Body: 'Water heater is leaking in the garage',
};

function sign(params, token = ENV.TWILIO_AUTH_TOKEN) {
  const data =
    ENV.TWILIO_WEBHOOK_URL +
    Object.keys(params).sort().map((k) => k + params[k]).join('');
  return crypto.createHmac('sha1', token).update(data).digest('base64');
}

function makeReq({ params = PARAMS, signature = sign(params), method = 'POST' } = {}) {
  return {
    method,
    body: params,
    url: '/api/v1/inbound-sms',
    headers: { 'x-twilio-signature': signature, host: 'scope-intake.vercel.app' },
  };
}

function makeRes() {
  const res = {
    statusCode: null,
    body: null,
    headers: {},
    status(c) { res.statusCode = c; return res; },
    json(p) { res.body = p; return res; },
    send(p) { res.body = p; return res; },
    setHeader(k, v) { res.headers[k] = v; },
  };
  return res;
}

// Twilio's form body encodes spaces as '+', so read it with URLSearchParams.
const smsBody = (call) => new URLSearchParams(call.body).get('Body');

const ok = (data) => new Response(JSON.stringify(data), { status: 200 });

// Builds a fetch stub. `overrides` lets each test break one thing.
function stubFetch(overrides = {}) {
  const calls = [];
  const fn = vi.fn(async (url, opts = {}) => {
    const method = opts.method || 'GET';
    calls.push({ url: String(url), method, body: opts.body });
    const u = String(url);
    for (const [match, handlerFn] of Object.entries(overrides)) {
      if (u.includes(match)) return handlerFn(u, opts);
    }
    if (u.includes('company_phone_numbers')) return ok([{ company_id: 'co-1', companies: { name: 'Gulf Plumbing' } }]);
    if (u.includes('/rest/v1/leads')) return ok([{ id: 'lead-1' }]);
    if (u.includes('/rest/v1/lead_events')) return ok(null);
    if (u.includes('/rest/v1/messages')) return ok(null);
    if (u.includes('/rest/v1/employees')) return ok([{ email: 'owner@example.com', phone_e164: '+18505550122' }]);
    if (u.includes('api.twilio.com')) return ok({ sid: 'SMout' });
    if (u.includes('api.resend.com')) return ok({ id: 'email-1' });
    if (u.includes('log_app_error')) return ok(null);
    return new Response('unexpected', { status: 500 });
  });
  fn.calls = calls;
  return fn;
}

describe('inbound-sms', () => {
  beforeEach(() => {
    for (const [k, v] of Object.entries(ENV)) process.env[k] = v;
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('rejects anything but POST', async () => {
    const res = makeRes();
    await handler(makeReq({ method: 'GET' }), res);
    expect(res.statusCode).toBe(405);
  });

  it('rejects a forged request and saves nothing', async () => {
    const f = stubFetch();
    vi.stubGlobal('fetch', f);
    const res = makeRes();
    await handler(makeReq({ signature: 'forged' }), res);
    expect(res.statusCode).toBe(403);
    expect(f).not.toHaveBeenCalled();
  });

  it('saves the lead, alerts everyone, and acknowledges the customer', async () => {
    const f = stubFetch();
    vi.stubGlobal('fetch', f);
    const res = makeRes();
    await handler(makeReq(), res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Thanks, we got your message');
    // The lead is written before any alert is sent.
    const urls = f.calls.map((c) => c.url);
    const saveAt = urls.findIndex((u) => u.includes('/rest/v1/leads'));
    const firstAlertAt = urls.findIndex((u) => u.includes('api.twilio.com') || u.includes('api.resend.com'));
    expect(saveAt).toBeGreaterThan(-1);
    expect(firstAlertAt).toBeGreaterThan(saveAt);
    // Text to the employee's phone and the fallback phone, plus one email.
    expect(f.calls.filter((c) => c.url.includes('api.twilio.com')).length).toBe(2);
    expect(f.calls.filter((c) => c.url.includes('api.resend.com')).length).toBe(1);
    const alertBody = smsBody(f.calls.find((c) => c.url.includes('api.twilio.com')));
    expect(alertBody).toContain('New text lead for Gulf Plumbing');
    expect(alertBody).not.toContain('NOT SAVED');
  });

  it('still alerts the fallback list, saying NOT SAVED, when the database is down', async () => {
    const down = () => { throw new Error('connect ECONNREFUSED'); };
    const f = stubFetch({
      company_phone_numbers: down,
      '/rest/v1/leads': down,
      '/rest/v1/employees': down,
    });
    vi.stubGlobal('fetch', f);
    const res = makeRes();
    await handler(makeReq(), res);
    expect(res.statusCode).toBe(200);
    const texts = f.calls.filter((c) => c.url.includes('api.twilio.com'));
    expect(texts.length).toBe(1); // fallback phone only
    expect(smsBody(texts[0])).toContain('NOT SAVED');
    expect(smsBody(texts[0])).toContain(PARAMS.From);
    expect(f.calls.some((c) => c.url.includes('api.resend.com'))).toBe(true);
  });

  it('returns 500 only when the lead is neither saved nor alerted', async () => {
    const down = () => { throw new Error('connect ECONNREFUSED'); };
    const f = stubFetch({
      company_phone_numbers: down,
      '/rest/v1/employees': down,
      'api.twilio.com': down,
      'api.resend.com': down,
    });
    vi.stubGlobal('fetch', f);
    const res = makeRes();
    await handler(makeReq(), res);
    expect(res.statusCode).toBe(500);
  });

  it('does not save a second lead or alert again when Twilio resends the same message', async () => {
    const f = stubFetch({ '/rest/v1/leads': () => ok([]) }); // ignore-duplicates returns nothing
    vi.stubGlobal('fetch', f);
    const res = makeRes();
    await handler(makeReq(), res);
    expect(res.statusCode).toBe(200);
    expect(f.calls.some((c) => c.url.includes('api.twilio.com') || c.url.includes('api.resend.com'))).toBe(false);
  });

  it('records STOP as an opt-out without creating a lead or an alert', async () => {
    const params = { ...PARAMS, MessageSid: 'SM999', Body: 'STOP' };
    const f = stubFetch();
    vi.stubGlobal('fetch', f);
    const res = makeRes();
    await handler(makeReq({ params, signature: sign(params) }), res);
    expect(res.statusCode).toBe(200);
    const msg = f.calls.find((c) => c.url.includes('/rest/v1/messages'));
    expect(JSON.parse(msg.body).kind).toBe('opt_out');
    expect(f.calls.some((c) => c.url.includes('/rest/v1/leads'))).toBe(false);
    expect(f.calls.some((c) => c.url.includes('api.twilio.com'))).toBe(false);
  });

  it('treats YES as a normal message, not an opt-in', async () => {
    const params = { ...PARAMS, MessageSid: 'SM998', Body: 'YES' };
    const f = stubFetch();
    vi.stubGlobal('fetch', f);
    const res = makeRes();
    await handler(makeReq({ params, signature: sign(params) }), res);
    expect(f.calls.some((c) => c.url.includes('/rest/v1/leads'))).toBe(true);
  });
});
