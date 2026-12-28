/**
 * What else keeps a "we'll call you back" promise besides our own call or text (owner 2026-12-26: "text call, or him
 * calling us, or even an email should reset this"; his 2026-09-29 ruling on calls in, which the 2026-10-05 audit rule
 * had undone): the customer called in and talked with a person, or a person emailed them or wrote to them in the portal
 * (owner 2026-12-28). A voicemail, a missed call, a
 * call the AI answered and a pickup under a minute ("can I call you back?") keep nothing.
 */
const MIN_TALK_SECONDS = 60;
const CALLED_IN_BASIS = 'callback_customer_called_in_and_talked';
const EMAILED_BASIS = 'callback_answered_by_person_email';
const PORTAL_BASIS = 'callback_answered_by_person_portal_message';
const CONTACT_BASES = [CALLED_IN_BASIS, EMAILED_BASIS, PORTAL_BASIS];

/** SQL: call_log row `t` finished processing and is not spam. */
const settledCallSql = (t = 'call_log') => require('./call-commitments').settledNonSpamCallbackSql(t);

/**
 * SQL: call_log row `t` is a call in on which a person at Waves talked with the caller, and its processing has settled
 * as not spam. Talk time is the RECORDING's length: duration_seconds also counts the ring and any time with the AI. A
 * call the AI handed over, or one held and sent to voicemail, does not count: a person's part of it is not on the row.
 */
const answeredTalkSql = (t = 'call_log') => `(${t}.direction = 'inbound' AND ${t}.status = 'completed' AND ${t}.answered_by = 'human'
  AND ${t}.recording_duration_seconds >= ${MIN_TALK_SECONDS}
  AND COALESCE(${t}.ai_extraction_enriched->'meta'->>'is_voicemail', 'false') <> 'true'
  AND ${t}.call_outcome IS DISTINCT FROM 'voicemail' AND ${t}.processing_status IS DISTINCT FROM 'voicemail'
  AND ${t}.metadata #>> '{conference_path,hold,voicemail_at}' IS NULL AND ${t}.metadata #>> '{relay_handoff,transferred_at}' IS NULL
  AND ${settledCallSql(t)})`;

/** With no customer on the call only the number says who it was: a usable one that no two customers carry in any phone field. */
async function numberIsOnePerson(conn, phone) {
  if (!require('./call-promise-phone-evidence').phoneIdentityOf({ direction: 'inbound', from_phone: phone })) return false;
  return (await require('./call-crm-address-link').phoneOwners(conn, phone)).length < 2;
}

/** The first such call from this caller that STARTED after `after` (a row can be inserted after the call ended). */
async function answeredCallIn(conn, { after, phone, customerId }, phoneWhere) {
  if (!phone) return null;
  if (!customerId && !await numberIsOnePerson(conn, phone)) return null;
  const started = require('./sms-pending-conversations').callStartedAtSql();
  const row = await require('./voice-agent/relay-protocol').whereNotSandboxCall(conn('call_log'))
    .whereRaw(answeredTalkSql())
    .where('created_at', '>', after).whereRaw(`${started} > ?`, [after])
    .modify((b) => { phoneWhere(b, 'from_phone', phone); if (customerId) b.where('customer_id', customerId); })
    .orderBy('created_at', 'asc').first('id', conn.raw(`${started} as started_at`));
  return row ? { kind: 'inbound_call', record_type: 'call_log', record_id: row.id, matched_at: row.started_at,
    strength: 'direct', basis: CALLED_IN_BASIS, judged_customer_id: customerId } : null;
}

/** An email a person sent this customer after `after` (never an automatic one). */
async function personEmail(conn, { after, customerId }) {
  if (!customerId) return null;
  const emailIds = new Map();
  const found = await require('./admin-alert-contact-witnesses')
    .personEmailsAfter(conn, [{ id: 'callback', customerId: String(customerId), anchor: new Date(after) }], emailIds);
  return found.has('callback') ? { kind: 'email_sent', record_type: 'email', record_id: emailIds.get('callback'), matched_at: found.get('callback'),
    strength: 'direct', basis: EMAILED_BASIS, judged_customer_id: customerId } : null;
}

/** The first message a person wrote in this customer's portal thread after `after`. */
async function portalMessage(conn, { after, customerId }) {
  if (!customerId) return null;
  const row = await require('./staff-contact').personPortalMessages(conn).where('pc.customer_id', customerId)
    .where('pm.created_at', '>', after).orderBy('pm.created_at', 'asc').first('pm.id', 'pm.created_at');
  return row ? { kind: 'portal_message', record_type: 'message', record_id: row.id, matched_at: row.created_at,
    strength: 'direct', basis: PORTAL_BASIS, judged_customer_id: customerId } : null;
}

const contactKeepingCallback = async (conn, evidence, phoneWhere) => (await answeredCallIn(conn, evidence, phoneWhere))
  || (await personEmail(conn, evidence)) || portalMessage(conn, evidence);

/**
 * Calls whose callback promise was closed since `since` on one of these proofs that may no longer hold: the promise's
 * call now has another customer, or the call in is gone, belongs to someone else, or no longer reads as a talk.
 */
async function lapsedContactCloses(conn, since) {
  const { rows } = await conn.raw(
    `SELECT DISTINCT cc.call_log_id FROM call_commitments cc
       JOIN call_log cl ON cl.id = cc.call_log_id
       LEFT JOIN call_log ev ON ev.id = (CASE WHEN cc.fulfillment ->> 'basis' = '${CALLED_IN_BASIS}' THEN (cc.fulfillment ->> 'record_id')::uuid END)
      WHERE cc.kind = 'callback' AND cc.status = 'fulfilled' AND cc.updated_at > ?
        AND cc.fulfillment ->> 'basis' IN (${CONTACT_BASES.map((b) => `'${b}'`).join(', ')})
        AND ((cc.fulfillment ->> 'judged_customer_id') IS DISTINCT FROM cl.customer_id::text
          OR (cc.fulfillment ->> 'basis' = '${CALLED_IN_BASIS}'
            AND (ev.id IS NULL OR ${answeredTalkSql('ev')} IS NOT TRUE
              OR (cl.customer_id IS NOT NULL AND ev.customer_id IS DISTINCT FROM cl.customer_id))))`, [since]);
  return rows.map((r) => r.call_log_id);
}

module.exports = { contactKeepingCallback, lapsedContactCloses, answeredTalkSql, numberIsOnePerson, settledCallSql, CONTACT_BASES };
