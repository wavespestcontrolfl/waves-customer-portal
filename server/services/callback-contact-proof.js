/**
 * What else keeps a "we'll call you back" promise besides our own call or text (owner 2026-12-26: "text call, or him
 * calling us, or even an email should reset this"; his 2026-09-29 ruling on calls in, which the 2026-10-05 audit rule
 * had undone): the customer called in and talked with a person, or a person emailed them. A voicemail, a missed call, a
 * call the AI answered and a pickup under a minute ("can I call you back?") keep nothing.
 */
const MIN_TALK_SECONDS = 60;

/** The first call in, after `after`, on which a person at Waves talked with this caller. */
async function answeredCallIn(conn, { after, phone, customerId }, { phoneWhere, settled }) {
  if (!phone) return null;
  const row = await conn('call_log').where({ direction: 'inbound', status: 'completed', answered_by: 'human' })
    .where('created_at', '>', after).where('duration_seconds', '>=', MIN_TALK_SECONDS)
    .whereRaw("COALESCE(ai_extraction_enriched->'meta'->>'is_voicemail', 'false') <> 'true'")
    // Put on hold and sent to voicemail: how long a person talked is not on the row.
    .whereRaw("metadata #>> '{conference_path,hold,voicemail_at}' IS NULL")
    .modify(settled)
    .modify((b) => { phoneWhere(b, 'from_phone', phone); if (customerId) b.where('customer_id', customerId); })
    .orderBy('created_at', 'asc').first('id', 'created_at');
  return row ? { kind: 'inbound_call', record_type: 'call_log', record_id: row.id, matched_at: row.created_at,
    strength: 'direct', basis: 'callback_customer_called_in_and_talked' } : null;
}

/** An email a person sent this customer after `after` (never an automatic one). */
async function personEmail(conn, { after, customerId }) {
  if (!customerId) return null;
  const emailIds = new Map();
  const found = await require('./admin-alert-contact-witnesses')
    .personEmailsAfter(conn, [{ id: 'callback', customerId: String(customerId), anchor: new Date(after) }], emailIds);
  return found.has('callback') ? { kind: 'email_sent', record_type: 'email', record_id: emailIds.get('callback'), matched_at: found.get('callback'),
    strength: 'direct', basis: 'callback_answered_by_person_email' } : null;
}

const contactKeepingCallback = async (conn, evidence, helpers) => (await answeredCallIn(conn, evidence, helpers)) || personEmail(conn, evidence);

module.exports = { contactKeepingCallback, MIN_TALK_SECONDS };
