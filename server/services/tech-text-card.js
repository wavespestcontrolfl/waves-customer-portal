/**
 * One card per customer for a technician's texts (owner 2026-12-24). A new text takes in the words of that sender's
 * texts nobody answered yet, newest last, and replaces their cards. Each text still sends its own push.
 * Used by tech-line.js (the technician's own line) and visit-tech-relay.js (a text to the office during a visit).
 */
const { TEXT_ANSWERED_SQL } = require('./tech-notice-scope');

const TEXT_CARD_TYPE = 'tech_line_sms';
const parse = (raw) => (typeof raw === 'string' ? JSON.parse(raw) : raw) || {};

const wordsOf = (texts) => texts.map((t) => t.body).filter((body, i, all) => body && body !== all[i - 1]).join('\n');

// The card's texts, [{ body, at }]. Kept apart as well as joined, so one found later to be part of a card number is hidden
// by itself (routes/tech-notifications.js). The oldest go first when they do not all fit.
function fitTexts(texts, max) {
  const kept = [...texts];
  while (kept.length > 1 && wordsOf(kept).length > max) kept.shift();
  return kept;
}
const textsOf = (card) => {
  const payload = parse(card.payload);
  return Array.isArray(payload.texts) ? payload.texts : [{ body: payload.body, at: card.created_at }];
};

async function writeTextCard(conn, { id, technicianId, message, payload, maxBody }) {
  await conn.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`tech-text-card:${technicianId}:${payload.from}`]);
    // The same person on the same line: people can share a phone, and an on-site contact is not the customer.
    const open = await trx('tech_notifications')
      .where({ technician_id: technicianId, type: TEXT_CARD_TYPE }).whereNull('dismissed_at')
      .whereRaw("payload->>'from' = ?", [String(payload.from)])
      .whereRaw("payload->>'headline' = ?", [payload.headline])
      .whereRaw("payload->>'customer_id' IS NOT DISTINCT FROM ?::text", [payload.customer_id ? String(payload.customer_id) : null])
      .whereRaw("payload->>'customer_name' IS NOT DISTINCT FROM ?::text", [payload.customer_name || null])
      .whereRaw(`NOT ${TEXT_ANSWERED_SQL}`)
      .orderBy('created_at').orderBy('id').forUpdate().select('id', 'payload', 'created_at');
    const older = open.map((card) => parse(card.payload));
    const texts = fitTexts([...open.flatMap(textsOf), { body: payload.body, at: new Date().toISOString() }], maxBody);
    await trx('tech_notifications').insert({
      id, technician_id: technicianId, type: TEXT_CARD_TYPE, message,
      payload: JSON.stringify({
        ...payload,
        body: wordsOf(texts),
        ...(texts.length > 1 ? { texts } : {}),
        media_count: older.reduce((sum, p) => sum + (Number(p.media_count) || 0), Number(payload.media_count) || 0),
      }),
    });
    if (open.length) {
      await trx('tech_notifications').whereIn('id', open.map((card) => card.id))
        .update({ read: true, dismissed_at: new Date(), updated_at: new Date() });
    }
  });
}

module.exports = { writeTextCard, wordsOf, fitTexts, TEXT_CARD_TYPE };
