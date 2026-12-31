// Two customers asked us in plain words to stop, and the detector of the day missed them (Sept 27 and Oct 1).
// Owner 2026-12-30: "Yes, treat plain refusals like STOP and add both". No screen puts a phone on the do-not-text
// list, so this writes what their own STOP would have written (messaging/inbound-optout.js). It sends nothing.
// A phone that already has a list row, active or cleared, is left alone: that row is newer news.
const CUSTOMER_IDS = ['a1fadf4e-ee26-426a-aaa4-be423e077320', 'b5f6e627-ff40-4cd1-a4f5-b3f5feba5361'];
const SOURCE = 'owner_2026_12_30_missed_refusal';

function toE164(phone) {
  const digits = String(phone || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  return digits.length === 10 ? `+1${digits}` : null;
}

async function stopTexts(knex, customerId) {
  const customer = await knex('customers').where({ id: customerId }).first('id', 'phone');
  const phone = toE164(customer?.phone);
  if (!phone) return 'no customer or phone here';
  const added = await knex('messaging_suppression')
    .insert({ phone, reason: 'opt_out_natural_language', source: SOURCE, active: true })
    .onConflict('phone').ignore().returning('phone');
  if (!added.length) return 'already has a list row';
  await knex('recipient_optin').where({ phone_key: phone.slice(-10) })
    .update({ status: 'declined', declined_at: knex.fn.now(), updated_at: knex.fn.now() });
  // updated_at is the consent date on this table, so it is not touched.
  await knex('notification_prefs').insert({ customer_id: customerId, sms_enabled: false })
    .onConflict('customer_id').merge({ sms_enabled: false });
  await knex('activity_log').insert({
    customer_id: customerId,
    action: 'sms_opt_out',
    description: 'Added to the do-not-text list. They asked us by text to stop, and we missed it.',
    metadata: JSON.stringify({ opt_out_reason: 'opt_out_natural_language', source: SOURCE }),
  });
  return 'added';
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('messaging_suppression'))) return;
  for (const id of CUSTOMER_IDS) {
    const result = await stopTexts(knex, id);
    console.warn(`[do-not-text] ${id}: ${result}`);
  }
};

// No undo: starting texts again takes the customer's own START.
exports.down = async function down() {};

exports._internals = { CUSTOMER_IDS, SOURCE };
