'use strict';

const { person, onCustomer, nameOf, plusDaysET } = require('./common');
const { uuid } = require('../ib-workflow-fixtures');
const { asked } = require('../ib-button-outside');

const writable = (cast, over) => person(cast, 'Message', { pipeline_stage: 'active_customer', ...over });
const outbound = async (h, s) => (await h.db('messaging_audit_log').where({ customer_id: s.customer.id })).length;
/** A customer who can be emailed a document; whatever documents they end up with go at the end. */
async function reader(cast) {
  const s = await person(cast, 'Document', { email: `document.${uuid().slice(0, 8)}@example.test`, address_line1: '1 Sample Court', city: 'Venice', state: 'FL', zip: '34285' });
  cast.onRetire(async (db) => {
    await db('customer_contract_events').where({ customer_id: s.customer.id }).del();
    await db('customer_contracts').where({ customer_id: s.customer.id }).del();
  });
  return s;
}
// Twilio or Gmail took it; delivery is a later fact.
const SENT = 'provider_accepted';
const OFFICE = () => require('../../../config/twilio-numbers').getOutboundNumber();

async function draft(cast) {
  const s = await writable(cast);
  s.sms = await cast.sms(s.customer.id, { from_phone: s.customer.phone, to_phone: OFFICE(), message_body: 'Can you come Thursday?' });
  s.decision = { id: uuid(), workflow: 'sms_house_voice_suggest', agent_name: 'fixture', decision_version: 'v1', status: 'pending_review', source_channel: 'sms', customer_id: s.customer.id, sms_log_id: s.sms.id,
    suggested_message: 'Yes, we can help with that.', input_snapshot: JSON.stringify({ sms: { body: 'Can you come Thursday?' }, comms_lint: [], intended_actions: [] }) };
  await cast.db('agent_decisions').insert(s.decision);
  cast.onRetire((db) => db('agent_decisions').where({ id: s.decision.id }).del());
  return s;
}
const onDraft = (words, rest) => onCustomer(words, {
  gates: ['GATE_IB_AGENT_REVIEW_DRAFTS', 'GATE_SMS_SUGGEST_MODE'], seed: draft, input: (s) => ({ decision_id: s.decision.id }),
  read: (h, s) => h.db('agent_decisions').where({ id: s.decision.id }).first('status'), ...rest,
});
async function email(cast) {
  const s = await writable(cast);
  s.email = { id: uuid(), gmail_id: `g-${s.customer.id}`, gmail_thread_id: `t-${s.customer.id}`, from_address: s.customer.email, from_name: nameOf(s.customer), subject: 'Question', body_text: 'Do you treat ants?', received_at: new Date(), customer_id: s.customer.id };
  await cast.db('emails').insert(s.email);
  cast.onRetire((db) => db('emails').where({ id: s.email.id }).del());
  return s;
}

// The call goes to a stand-in for Twilio, under an account that does not exist.
async function callable(cast) {
  const s = await writable(cast);
  const { twilio } = require('../../../config');
  const { accountSid, authToken } = twilio;
  Object.assign(twilio, { accountSid: `AC${'0'.repeat(32)}`, authToken: 'stub' });
  cast.onRetire(() => Object.assign(twilio, { accountSid, authToken }));
  cast.onRetire((db) => db('call_log').where({ customer_id: s.customer.id }).del());
  return s;
}

module.exports = {
  send_contract: onCustomer('send the pest service agreement again', {
    gates: ['GATE_IB_SEND_CONTRACT'], emails: 1,
    seed: async (cast) => {
      const s = await reader(cast);
      s.doc = { id: uuid(), customer_id: s.customer.id, contract_type: 'document_template', title: 'Residential Pest Service Agreement', status: 'draft',
        recipient_name: 'Document Buttonfixture', recipient_email: s.customer.email, share_token_hash: uuid(), requires_signature_snapshot: true };
      await cast.db('customer_contracts').insert(s.doc);
      return s;
    },
    input: (s) => ({ customer_id: s.customer.id, contract_id: s.doc.id, action: 'send' }),
    read: async (h, s) => {
      const doc = await h.db('customer_contracts').where({ id: s.doc.id }).first('status', 'share_token_hash');
      const emailed = await h.db('customer_contract_events').where({ contract_id: s.doc.id, event_type: 'email_sent' });
      return { status: doc.status, newLink: doc.share_token_hash !== s.doc.share_token_hash, emailed: emailed.length };
    },
    expect: () => ({ status: 'sent', newLink: true, emailed: 1 }),
  }),
  new_contract: onCustomer('send a pest agreement for quarterly pest control starting January 5, 2027', {
    gates: ['GATE_IB_NEW_CONTRACT'], emails: 1, seed: reader,
    input: (s) => ({ customer_id: s.customer.id, document: 'service_agreement.residential_pest', blanks: [{ name: 'service.name', value: 'Quarterly Pest Control' }, { name: 'agreement.start_date', value: '2027-01-05' }] }),
    read: async (h, s) => (await h.db('customer_contracts').where({ customer_id: s.customer.id }).select('status', 'document_template_key', 'recipient_email', 'contract_text_snapshot'))
      .map(({ contract_text_snapshot: words, ...doc }) => ({ ...doc, filledIn: words.includes('Quarterly Pest Control') && !words.includes('{{') })),
    expect: (s) => [{ status: 'sent', document_template_key: 'service_agreement.residential_pest', recipient_email: s.customer.email, filledIn: true }],
  }),
  place_call: onCustomer('call them', {
    gates: ['GATE_IB_PLACE_CALL'], env: { ADAM_PHONE: '+12025550142' }, seed: callable, input: (s) => ({ customer_id: s.customer.id }),
    read: async (h, s) => ({ calls: [...asked], logged: (await h.db('call_log').where({ customer_id: s.customer.id })).length }),
    expect: (s) => ({ calls: [`rings +12025550142, then ${s.customer.phone}`], logged: 1 }),
  }),
  send_sms: onCustomer('text them: are you home Friday morning?', {
    sends: 1, outcome: SENT, seed: (cast) => writable(cast), input: (s) => ({ customer_id: s.customer.id, message: 'Hi, are you home Friday morning?' }),
    read: async (h, s) => ({ sent: await outbound(h, s) }), expect: () => ({ sent: 1 }),
  }),
  reply_via_sms: onCustomer('text them back about their email', {
    sends: 1, outcome: SENT, seed: email, input: (s) => ({ email_id: s.email.id, customer_id: s.customer.id, message: 'Yes, we treat ants.' }),
    read: async (h, s) => ({ sent: await outbound(h, s) }), expect: () => ({ sent: 1 }),
  }),
  schedule_sms: onCustomer('text them tomorrow at 10 AM: see you soon', {
    gates: ['GATE_IB_SCHEDULE_SMS'], seed: (cast) => writable(cast),
    input: (s) => ({ customer_id: s.customer.id, message: 'See you soon.', send_date: plusDaysET(1), send_time: '10:00' }),
    read: async (h, s) => (await h.db('sms_log').where({ customer_id: s.customer.id }).select('status')).map((r) => r.status), expect: () => ['scheduled'],
  }),
  cancel_queued_message: onCustomer('cancel the text that is scheduled for tomorrow', {
    seed: async (cast, h) => {
      const s = await writable(cast);
      s.sms = await cast.sms(s.customer.id, { direction: 'outbound', admin_user_id: h.actors.owner.id, from_phone: OFFICE(), to_phone: s.customer.phone, status: 'scheduled', scheduled_for: new Date(Date.now() + 86400000) });
      return s;
    },
    input: (s) => ({ message_id: s.sms.id, customer_id: s.customer.id, channel: 'sms' }),
    read: (h, s) => h.db('sms_log').where({ id: s.sms.id }).first('status'), expect: () => ({ status: 'canceled' }),
  }),
  approve_agent_review_draft: onDraft('send the drafted reply', { sends: 1, outcome: SENT, expect: () => ({ status: 'accepted' }) }),
  revise_agent_review_draft: onDraft('answer: Thursday at 10 works', { sends: 1, outcome: SENT, input: (s) => ({ decision_id: s.decision.id, revised_text: 'Thursday at 10 works.' }), expect: () => ({ status: 'corrected' }) }),
  ignore_agent_review_draft: onDraft('ignore the drafted reply', { expect: () => ({ status: 'ignored' }) }),
  compose_email: onCustomer('email them that we are closed Friday', {
    gates: ['GATE_IB_COMPOSE_EMAIL'], emails: 1, outcome: SENT, seed: (cast) => writable(cast),
    input: (s) => ({ customer_id: s.customer.id, subject: 'Closed Friday', body: 'Hi,\n\nWe are closed Friday.' }),
    read: async (h) => ({ emailed: h.providers.gmail.mock.calls.length }), expect: () => ({ emailed: 1 }),
  }),
  send_email_reply: onCustomer('reply to their email: yes, we treat ants', {
    emails: 1, outcome: SENT, seed: email, input: (s) => ({ email_id: s.email.id, body: 'Yes, we treat ants.' }),
    read: async (h) => ({ emailed: h.providers.gmail.mock.calls.length }), expect: () => ({ emailed: 1 }),
  }),
  unblock_sender: {
    gates: ['GATE_IB_UNBLOCK_SENDER'], direct: true, context: 'email',
    seed: async (cast) => {
      const row = { id: uuid(), email_address: `fixture-${uuid().slice(0, 8)}@spam.example.invalid`, reason: 'manual', blocked_count: 1 };
      await cast.db('blocked_email_senders').insert(row);
      cast.onRetire((db) => db('blocked_email_senders').where({ id: row.id }).del());
      return { blocked: row };
    },
    ask: (s) => `Unblock ${s.blocked.email_address}`, input: (s) => ({ blocked_id: s.blocked.id }),
    read: async (h, s) => ({ blocked: !!(await h.db('blocked_email_senders').where({ id: s.blocked.id }).first('id')) }), expect: () => ({ blocked: false }),
  },
  block_sender: {
    direct: true, context: 'email', seed: async (cast) => { const s = await email(cast); s.address = `fixture-${uuid().slice(0, 8)}@spam.example.invalid`; cast.onRetire((db) => db('blocked_email_senders').where({ email_address: s.address }).del()); return s; },
    ask: (s) => `Block the sender ${s.address}`, input: (s) => ({ email_address: s.address }),
    read: async (h, s) => ({ blocked: !!(await h.db('blocked_email_senders').where({ email_address: s.address }).first('id')) }), expect: () => ({ blocked: true }),
  },
  resolve_dispatch_alert: onCustomer('clear the running-late alert on their visit', {
    seed: async (cast) => {
      const s = await writable(cast);
      s.visit = await cast.visit(s.customer.id);
      s.alert = { id: uuid(), type: 'tech_late', severity: 'warn', job_id: s.visit.id, payload: JSON.stringify({ delay_minutes: 25, message: 'Fixture running behind' }) };
      await cast.db('dispatch_alerts').insert(s.alert);
      cast.onRetire((db) => db('dispatch_alerts').where({ id: s.alert.id }).del());
      return s;
    },
    input: (s) => ({ alert_id: s.alert.id }),
    read: async (h, s) => ({ resolved: !!(await h.db('dispatch_alerts').where({ id: s.alert.id }).first('resolved_at')).resolved_at }), expect: () => ({ resolved: true }),
  }),
  save_field_dev_note: {
    seed: async (cast) => { const s = { title: `Fixture idea ${uuid().slice(0, 8)}` }; cast.onRetire((db) => db('field_dev_notes').where({ title: s.title }).del()); return s; },
    ask: (s) => `Save a dev note: ${s.title}`, input: (s) => ({ category: 'idea', title: s.title }),
    read: async (h, s) => ({ saved: (await h.db('field_dev_notes').where({ title: s.title })).length }), expect: () => ({ saved: 1 }),
  },
};
