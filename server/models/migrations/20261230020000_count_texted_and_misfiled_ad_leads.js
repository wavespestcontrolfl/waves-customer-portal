/**
 * Two kinds of ad lead the ad report missed (owner 2026-12-29):
 *  1. a text to an ad's own number made a lead but no ad row (lead-funnel-bridge.js stampTextedAdLead now adds it);
 *  2. one call to the Google Ads number was credited to a referral nobody made.
 */
const { inferServiceLine, inferSpecificService, inferServiceBucket } = require('../../utils/service-line-infer');
const { primaryServiceInterest } = require('../../utils/lead-service-interest');

const MISFILED_LEAD = '28be8979-8a10-40ac-8d73-1c63fa89e530';
const PAID = { google_ads: 'google_ads', facebook: 'facebook', google_lsa: 'google_lsa' };
const STAGE = { contacted: 'contacted', estimate_sent: 'estimate_sent', estimate_viewed: 'estimate_viewed', won: 'booked',
  lost: 'lost', unresponsive: 'lost', disqualified: 'lost', duplicate: 'lost' };

async function countTexts(knex) {
  const leads = await knex('leads as l').join('lead_sources as s', 's.id', 'l.lead_source_id')
    .where('l.lead_type', 'inbound_sms').whereNull('l.deleted_at').whereIn('s.source_type', Object.keys(PAID))
    .whereNotExists(function hasRow() { this.select(1).from('ad_service_attribution as a').whereRaw('a.lead_id = l.id'); })
    .select('l.id', 'l.customer_id', 'l.service_interest', 'l.status', 's.source_type', 's.name',
      knex.raw("to_char(COALESCE(l.first_contact_at, l.created_at) AT TIME ZONE 'America/New_York', 'YYYY-MM-DD') as day"));
  for (const lead of leads) {
    const interest = lead.service_interest ? primaryServiceInterest(lead.service_interest) : null;
    await knex('ad_service_attribution').insert({
      lead_id: lead.id, customer_id: lead.customer_id, lead_date: lead.day, lead_source: PAID[lead.source_type], lead_source_detail: lead.name,
      service_line: inferServiceLine(interest), specific_service: inferSpecificService(interest), service_bucket: inferServiceBucket(interest),
      funnel_stage: STAGE[lead.status] || 'lead', is_paid: true,
    }).onConflict('lead_id').ignore();
  }
}

async function creditTheCallToGoogle(knex) {
  const lead = await knex('leads as l').join('lead_sources as s', 's.id', 'l.lead_source_id')
    .where({ 'l.id': MISFILED_LEAD, 's.source_type': 'referral' }).first('l.id', 'l.customer_id');
  const call = lead && await knex('call_log as c').join('leads as l', 'l.twilio_call_sid', 'c.twilio_call_sid')
    .where('l.id', lead.id).first('c.to_phone');
  const line = call && await knex('lead_sources').where({ source_type: 'google_ads', is_active: true })
    .whereRaw("RIGHT(regexp_replace(twilio_phone_number, '[^0-9]', '', 'g'), 10) = RIGHT(regexp_replace(?, '[^0-9]', '', 'g'), 10)", [call.to_phone])
    .first('id', 'name');
  if (!line) return;
  await knex('leads').where({ id: lead.id }).update({ lead_source_id: line.id, updated_at: knex.fn.now() });
  await knex('ad_service_attribution').where({ lead_id: lead.id, lead_source: 'referral' })
    .update({ lead_source: 'google_ads', lead_source_detail: line.name, is_paid: true, updated_at: knex.fn.now() });
  if (lead.customer_id) {
    await knex('customers').where({ id: lead.customer_id, lead_source: 'referral' })
      .update({ lead_source: 'google_ads', lead_source_detail: line.name, updated_at: knex.fn.now() });
  }
}

exports.up = async function up(knex) {
  await countTexts(knex);
  await creditTheCallToGoogle(knex);
};

// The corrected credit is the true one, so a rollback keeps it.
exports.down = async function down() {};
