// Lead Lifeline slice 1: inbound text webhook (Twilio -> here).
// Design: "Scope Command Center: Phase 2 Design (Solo slice)".
//
// Order of operations is the whole point:
//   1. Verify Twilio's signature (reject forgeries).
//   2. SAVE the lead (and the message) before anything else.
//   3. Alert the owner and dispatcher by text and email -- even if step 2
//      failed. When the database is down, the alert goes to the env
//      fallback list and says the lead was NOT saved, with the customer's
//      number and message in it, so nothing depends on Supabase being up.
//   4. Reply to Twilio with 200 as long as the lead was saved OR somebody
//      was alerted; a 500 only when neither worked, so Twilio's own log
//      still shows the failure for the recovery job (a later slice).
//
// Duplicates: leads.provider_id is unique, so Twilio resending the same
// MessageSid cannot create a second lead or a second alert.
//
// Twilio setup (when the number exists): Messaging webhook ->
// POST https://scope-intake.vercel.app/api/v1/inbound-sms
//
// Not in this slice: voice, the AI receptionist, the ring ladder, the clock.

import {
  twilioSignatureValid,
  classifyKeyword,
  sb,
  alertRecipients,
  sendAlert,
} from '../_lib/lifeline.js';
import { logAppError } from '../_lib/errorResponse.js';

const EMPTY_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>';
const ACK_TWIML =
  '<?xml version="1.0" encoding="UTF-8"?><Response><Message>Thanks, we got your message and someone will get back to you shortly.</Message></Response>';

function parseParams(body) {
  if (!body) return {};
  if (typeof body === 'string') return Object.fromEntries(new URLSearchParams(body));
  return body;
}

function webhookUrl(req) {
  if (process.env.TWILIO_WEBHOOK_URL) return process.env.TWILIO_WEBHOOK_URL;
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  return `https://${host}${req.url}`;
}

function sendTwiml(res, status, xml) {
  res.setHeader('Content-Type', 'text/xml');
  return res.status(status).send(xml);
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const params = parseParams(req.body);
  const valid = twilioSignatureValid({
    authToken: process.env.TWILIO_AUTH_TOKEN,
    url: webhookUrl(req),
    params,
    signature: req.headers['x-twilio-signature'],
  });
  if (!valid) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  const { MessageSid, From, To, Body } = params;
  if (!MessageSid || !From || !To) {
    return res.status(400).json({ error: 'Missing message fields' });
  }

  // --- Step 1: find the company that owns the number that was texted. ---
  let company = null;
  let lookupError = null;
  try {
    const rows = await sb(
      `company_phone_numbers?phone_e164=eq.${encodeURIComponent(To)}&select=company_id,companies(name)`
    );
    if (rows && rows[0]) {
      company = { id: rows[0].company_id, name: rows[0].companies?.name || 'your company' };
    } else {
      lookupError = new Error(`No company is set up for ${To}`);
    }
  } catch (err) {
    lookupError = err;
  }

  // --- STOP / START replies: record only, no lead, no alert. Twilio sends
  //     its own opt-out confirmation to the customer. ---
  const keyword = classifyKeyword(Body);
  if (keyword && company) {
    try {
      await sb('messages?on_conflict=provider_id', {
        method: 'POST',
        prefer: 'resolution=ignore-duplicates,return=minimal',
        body: {
          company_id: company.id,
          direction: 'in',
          kind: keyword,
          from_number: From,
          to_number: To,
          body: Body,
          provider_id: MessageSid,
        },
      });
    } catch (err) {
      console.error('Could not record opt-out/opt-in:', err);
      await logAppError({
        severity: 'error',
        source: 'api:inbound-sms',
        route: '/api/v1/inbound-sms',
        httpMethod: 'POST',
        message: 'Could not record an opt-out or opt-in reply',
        detail: err?.stack || String(err),
      });
    }
    return sendTwiml(res, 200, EMPTY_TWIML);
  }

  // --- Step 2: SAVE FIRST. ---
  let leadId = null;
  let duplicate = false;
  let saveError = lookupError;
  if (company) {
    try {
      const saved = await sb('leads?on_conflict=provider_id', {
        method: 'POST',
        prefer: 'resolution=ignore-duplicates,return=representation',
        body: {
          company_id: company.id,
          channel: 'text',
          provider_id: MessageSid,
          from_number: From,
          to_number: To,
          body: Body || '',
          raw_payload: params,
        },
      });
      if (!saved || saved.length === 0) {
        duplicate = true; // Twilio resent a message we already saved and alerted on
      } else {
        leadId = saved[0].id;
        // Event log and message copy are secondary: the lead is already safe.
        await Promise.allSettled([
          sb('lead_events', {
            method: 'POST',
            prefer: 'return=minimal',
            body: { company_id: company.id, lead_id: leadId, event_type: 'received', detail: { channel: 'text' } },
          }),
          sb('messages?on_conflict=provider_id', {
            method: 'POST',
            prefer: 'resolution=ignore-duplicates,return=minimal',
            body: {
              company_id: company.id,
              lead_id: leadId,
              direction: 'in',
              from_number: From,
              to_number: To,
              body: Body || '',
              provider_id: MessageSid,
            },
          }),
        ]);
      }
    } catch (err) {
      saveError = err;
    }
  }

  if (duplicate) {
    return sendTwiml(res, 200, EMPTY_TWIML);
  }

  // --- Step 3: alert, whether or not the save worked. ---
  const preview = String(Body || '').replace(/\s+/g, ' ').slice(0, 160);
  const saved = Boolean(leadId);
  const text = saved
    ? `New text lead for ${company.name}: ${From} says "${preview}"`
    : `NEW TEXT LEAD, NOT SAVED (system problem). ${From} says "${preview}". Call them back now.`;
  let reached = 0;
  try {
    const recipients = await alertRecipients(company?.id);
    reached = await sendAlert({
      recipients,
      fromNumber: To,
      subject: saved ? 'New text lead' : 'NEW TEXT LEAD, NOT SAVED',
      text,
    });
  } catch (err) {
    console.error('Alerting failed:', err);
  }

  if (saveError) {
    await logAppError({
      severity: 'error',
      source: 'api:inbound-sms',
      route: '/api/v1/inbound-sms',
      httpMethod: 'POST',
      message: 'Inbound text lead could not be saved',
      detail: `${saveError?.stack || saveError} | alerted=${reached}`,
    });
  }

  // --- Step 4: answer Twilio. 500 only if the lead is neither saved nor alerted. ---
  if (!saved && reached === 0) {
    return sendTwiml(res, 500, EMPTY_TWIML);
  }
  return sendTwiml(res, 200, ACK_TWIML);
}
