// Lead Lifeline heartbeat: proves the save path works, and alerts the
// owner if it does not. Tonight's database outage (2026-12-06) would have
// been caught by this within one interval.
//
// What it checks, end to end: read a company, write a probe lead, delete
// it. If any step fails, the fallback recipients get a text and an email
// that say what failed. It does not depend on the database to send the
// alert (see api/_lib/lifeline.js).
//
// Called by .github/workflows/lifeline-heartbeat.yml every 5 minutes with
// the same x-cron-secret as check-missed-leads. GitHub's scheduler is
// best-effort and can lag, so a 1-minute external monitor pointed at this
// URL is the better long-term trigger (see the PR notes).
//
// The probe row is deleted immediately and never alerts anyone.

import { sb, alertRecipients, sendAlert } from '../_lib/lifeline.js';
import { logAppError } from '../_lib/errorResponse.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const provided = req.headers['x-cron-secret'];
  if (!process.env.CRON_SECRET || provided !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  let failedStep = null;
  let failure = null;
  let probeId = null;
  try {
    failedStep = 'read';
    const companies = await sb('companies?select=id&limit=1');
    if (!companies || !companies[0]) throw new Error('No company found to probe with');

    failedStep = 'write';
    const created = await sb('leads', {
      method: 'POST',
      prefer: 'return=representation',
      body: {
        company_id: companies[0].id,
        channel: 'text',
        provider_id: `heartbeat-${Date.now()}`,
        body: 'heartbeat probe',
      },
    });
    probeId = created?.[0]?.id;
    if (!probeId) throw new Error('Probe lead was not returned after saving');

    failedStep = 'cleanup';
    await sb(`leads?id=eq.${probeId}`, { method: 'DELETE', prefer: 'return=minimal' });
  } catch (err) {
    failure = err;
  }

  if (!failure) {
    return res.status(200).json({ ok: true });
  }

  console.error(`Lead Lifeline heartbeat failed at "${failedStep}":`, failure);
  let reached = 0;
  try {
    const recipients = await alertRecipients(null); // fallback lists only: the database is what we doubt
    reached = await sendAlert({
      recipients,
      fromNumber: process.env.LIFELINE_ALERT_FROM,
      subject: 'Lead Lifeline check FAILED',
      text: `Lead Lifeline check failed at step "${failedStep}". New leads may not be saving. Calls and texts can still reach you from the fallback alerts. Check Supabase.`,
    });
  } catch (err) {
    console.error('Heartbeat alert failed:', err);
  }
  await logAppError({
    severity: 'error',
    source: 'api:lifeline-heartbeat',
    route: '/api/v1/lifeline-heartbeat',
    httpMethod: 'POST',
    message: `Heartbeat failed at ${failedStep}`,
    detail: `${failure?.stack || failure} | alerted=${reached}`,
  });
  // A leftover probe row (if cleanup failed) is harmless and easy to spot:
  // provider_id starts with "heartbeat-".
  return res.status(503).json({ ok: false, failedStep, alerted: reached });
}
