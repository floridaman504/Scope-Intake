// Tests for the Lead Lifeline heartbeat (api/v1/lifeline-heartbeat.js).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import handler from './lifeline-heartbeat.js';

const ENV = {
  CRON_SECRET: 'cron-secret',
  VITE_SUPABASE_URL: 'https://example.supabase.co',
  VITE_SUPABASE_ANON_KEY: 'anon-key',
  SUPABASE_SERVICE_ROLE_KEY: 'service-key',
  TWILIO_ACCOUNT_SID: 'ACtest',
  TWILIO_AUTH_TOKEN: 'twilio-token',
  RESEND_API_KEY: 'resend-key',
  LIFELINE_FALLBACK_PHONES: '+18505550111',
  LIFELINE_FALLBACK_EMAILS: 'fallback@example.com',
  LIFELINE_ALERT_FROM: '+18505550199',
};

const req = (o = {}) => ({ method: 'POST', headers: { 'x-cron-secret': ENV.CRON_SECRET }, ...o });
function makeRes() {
  const res = { statusCode: null, body: null, status(c) { res.statusCode = c; return res; }, json(p) { res.body = p; return res; } };
  return res;
}
const ok = (d) => new Response(JSON.stringify(d), { status: 200 });

function stubFetch(overrides = {}) {
  const calls = [];
  const fn = vi.fn(async (url, opts = {}) => {
    const method = opts.method || 'GET';
    calls.push({ url: String(url), method });
    const u = String(url);
    for (const [match, h] of Object.entries(overrides)) if (u.includes(match)) return h(u, opts);
    if (u.includes('/rest/v1/companies')) return ok([{ id: 'co-1' }]);
    if (u.includes('/rest/v1/leads') && method === 'POST') return ok([{ id: 'probe-1' }]);
    if (u.includes('/rest/v1/leads') && method === 'DELETE') return ok(null);
    if (u.includes('api.twilio.com')) return ok({});
    if (u.includes('api.resend.com')) return ok({});
    if (u.includes('log_app_error')) return ok(null);
    return new Response('unexpected', { status: 500 });
  });
  fn.calls = calls;
  return fn;
}

describe('lifeline-heartbeat', () => {
  beforeEach(() => {
    for (const [k, v] of Object.entries(ENV)) process.env[k] = v;
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('rejects non-POST and a wrong secret', async () => {
    let res = makeRes();
    await handler(req({ method: 'GET' }), res);
    expect(res.statusCode).toBe(405);
    res = makeRes();
    await handler(req({ headers: { 'x-cron-secret': 'nope' } }), res);
    expect(res.statusCode).toBe(401);
  });

  it('reports ok, deletes its probe, and alerts nobody when everything works', async () => {
    const f = stubFetch();
    vi.stubGlobal('fetch', f);
    const res = makeRes();
    await handler(req(), res);
    expect(res.statusCode).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(f.calls.some((c) => c.method === 'DELETE' && c.url.includes('/rest/v1/leads'))).toBe(true);
    expect(f.calls.some((c) => c.url.includes('api.twilio.com') || c.url.includes('api.resend.com'))).toBe(false);
  });

  it('alerts the fallback list when saving fails', async () => {
    const f = stubFetch({
      '/rest/v1/leads': (u, o) => (o.method === 'POST' ? new Response('boom', { status: 503 }) : ok(null)),
    });
    vi.stubGlobal('fetch', f);
    const res = makeRes();
    await handler(req(), res);
    expect(res.statusCode).toBe(503);
    expect(res.body.failedStep).toBe('write');
    expect(res.body.alerted).toBeGreaterThan(0);
    expect(f.calls.some((c) => c.url.includes('api.twilio.com'))).toBe(true);
    expect(f.calls.some((c) => c.url.includes('api.resend.com'))).toBe(true);
  });

  it('still alerts when the database is completely unreachable', async () => {
    const down = () => { throw new Error('connect ECONNREFUSED'); };
    const f = stubFetch({ '/rest/v1/': down });
    vi.stubGlobal('fetch', f);
    const res = makeRes();
    await handler(req(), res);
    expect(res.statusCode).toBe(503);
    expect(res.body.failedStep).toBe('read');
    expect(res.body.alerted).toBeGreaterThan(0);
  });
});
