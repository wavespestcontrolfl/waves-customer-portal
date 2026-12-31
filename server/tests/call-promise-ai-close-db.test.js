// AI close of open Waves call promises on a real Postgres (CI's DB-gated step,
// DATABASE_URL): which promises are candidates, what closes them (a later text, a
// booked or rescheduled visit, the customer's own "got it"), what never does
// (open, uncertain, an ungrounded quote, the customer's words on a call), the
// PROMISE_EVIDENCE_CLOSE off switch, the verdict cache, Reopen, and the re-judge that keeps or reopens a
// close. The provider is mocked at dispatchWithFallback. Fixtures fictitious.
process.env.GATE_CALL_COMMITMENTS = 'true';
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/llm/call', () => ({ dispatchWithFallback: jest.fn() }));

const { randomUUID } = require('crypto');
const { dispatchWithFallback } = require('../services/llm/call');

const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;
const OUR_NUMBER = '+15555550100';
const DAY = 24 * 60 * 60 * 1000;
jest.setTimeout(60000);

maybeDescribe('AI close of open call promises (live Postgres)', () => {
  let db;
  let cc;
  let close;
  let seq = 0;
  const made = { callIds: [], customerIds: [], smsIds: [], commitmentIds: [], visitIds: [], invoiceIds: [], emailIds: [], emailMessageIds: [], estimateIds: [] };
  const saved = {
    close: process.env.PROMISE_EVIDENCE_CLOSE,
    recordEvidence: process.env.GATE_PROMISE_RECORD_EVIDENCE,
    emailOps: process.env.GATE_EMAIL_OPERATIONAL_ACTIONS,
    emailOpsSince: process.env.GATE_EMAIL_OPERATIONAL_ACTIONS_SINCE,
  };
  // What the mocked provider answers, by the promise's description; anything
  // else (a stray row in a shared scratch database) is answered "open".
  const scenario = new Map();
  const THREAD_PROMPT = 'Decide whether a LATER text in this customer';
  const askedAll = (w) => dispatchWithFallback.mock.calls.filter(([, payload]) => payload.text.includes(w.commitment.description));
  // The record check and the later-thread check are two prompts about one promise.
  const asked = (w) => askedAll(w).filter(([, payload]) => !payload.text.includes(THREAD_PROMPT));
  const askedThread = (w) => askedAll(w).filter(([, payload]) => payload.text.includes(THREAD_PROMPT));

  beforeAll(() => {
    db = require('../models/db');
    cc = require('../services/call-commitments');
    close = require('../services/call-promise-ai-close');
  });
  afterAll(async () => {
    if (saved.close === undefined) delete process.env.PROMISE_EVIDENCE_CLOSE; else process.env.PROMISE_EVIDENCE_CLOSE = saved.close;
    if (saved.recordEvidence === undefined) delete process.env.GATE_PROMISE_RECORD_EVIDENCE; else process.env.GATE_PROMISE_RECORD_EVIDENCE = saved.recordEvidence;
    if (saved.emailOps === undefined) delete process.env.GATE_EMAIL_OPERATIONAL_ACTIONS; else process.env.GATE_EMAIL_OPERATIONAL_ACTIONS = saved.emailOps;
    if (saved.emailOpsSince === undefined) delete process.env.GATE_EMAIL_OPERATIONAL_ACTIONS_SINCE; else process.env.GATE_EMAIL_OPERATIONAL_ACTIONS_SINCE = saved.emailOpsSince;
    const del = async (table, ids, column = 'id') => { if (ids.length) await db(table).whereIn(column, ids).del(); };
    await db('audit_log').whereIn('resource_id', made.commitmentIds).del();
    await del('emails', made.emailIds);
    await del('email_messages', made.emailMessageIds);
    await del('invoices', made.invoiceIds);
    await del('job_status_history', made.visitIds, 'job_id');
    await del('reschedule_log', made.visitIds, 'scheduled_service_id');
    await del('scheduled_services', made.visitIds);
    await del('leads', made.leadIds || []);
    await del('estimates', made.estimateIds || []);
    await del('sms_log', made.smsIds);
    await del('call_log', made.callIds); // cascades the commitments
    await del('customer_properties', made.customerIds, 'customer_id');
    await del('customers', made.customerIds);
    await db.destroy();
  });
  beforeEach(() => {
    delete process.env.PROMISE_EVIDENCE_CLOSE;
    scenario.clear();
    dispatchWithFallback.mockReset();
    dispatchWithFallback.mockImplementation(async (_policy, payload) => {
      for (const [description, answer] of scenario) if (payload.text.includes(description)) return typeof answer === 'function' ? answer(payload) : answer;
      return { ok: true, json: { verdict: payload.text.includes(THREAD_PROMPT) ? 'not_completed' : 'open', record_ref: null, quote: null } };
    });
  });

  // One customer with one active property, one call that ended about three days
  // ago, one open promise.
  async function world({ kind = 'other', description = null, human_state = null, source = 'ai', status = 'open', commitmentExtra = {} } = {}) {
    seq += 1;
    // Never let the clock digits spell 4111 (the card-number scrub tests).
    const n = `${Date.now().toString().slice(-5)}${String(seq).padStart(3, '0')}`.replace(/4111/g, '4101');
    const phone = `+1555${n.padStart(7, '0').slice(-7)}`;
    const [customer] = await db('customers').insert({ first_name: `Promise${n}`, phone, email: `promise${n}@example.invalid` }).returning('id');
    made.customerIds.push(customer.id);
    const [property] = await db('customer_properties').insert({ customer_id: customer.id, is_primary: true, address_line1: `${n} Example Lane`, city: 'Sarasota', zip: '34236', active: true }).returning('id');
    const [call] = await db('call_log').insert({
      twilio_call_sid: `CA${'6'.repeat(20)}${n}`.slice(0, 34), direction: 'inbound', from_phone: phone, to_phone: OUR_NUMBER, status: 'completed',
      duration_seconds: 90, customer_id: customer.id, created_at: new Date(Date.now() - 3 * DAY),
    }).returning('*');
    made.callIds.push(call.id);
    const [commitment] = await db('call_commitments').insert({
      call_log_id: call.id, commitment_key: `waves:${kind}`, party: 'waves', kind, source, last_seen_generation: 1, human_state, status,
      description: description || `Look into the warranty question ${n}`,
      evidence: JSON.stringify([{ quote: 'I will check on the warranty and let you know', speaker: 'agent' }]), ...commitmentExtra,
    }).returning('*');
    made.commitmentIds.push(commitment.id);
    return { n, phone, customerId: customer.id, propertyId: property.id, call, commitment };
  }
  const later = (minutes = 30) => new Date(Date.now() - 3 * DAY + (90 + minutes * 60) * 1000);
  const person = JSON.stringify({ human_authored: true });
  const addSms = async (w, extra = {}) => {
    const [r] = await db('sms_log').insert({ direction: 'outbound', from_phone: OUR_NUMBER, to_phone: w.phone, customer_id: w.customerId,
      message_type: 'manual', status: 'delivered', message_body: 'Good news: the warranty covers the retreatment.', metadata: person, created_at: later(), ...extra }).returning('id');
    made.smsIds.push(r.id);
    return r.id;
  };
  const addCustomerText = (w, body) => addSms(w, { direction: 'inbound', from_phone: w.phone, to_phone: OUR_NUMBER, message_type: null, status: 'received', metadata: null, message_body: body, created_at: later(60) });
  let callSeq = 0;
  const addCall = async (w, extra = {}) => {
    callSeq += 1;
    const [r] = await db('call_log').insert({
      twilio_call_sid: `CB${w.n}${String(callSeq).padStart(4, '0')}${'8'.repeat(24)}`.slice(0, 34), direction: 'outbound', from_phone: OUR_NUMBER, to_phone: w.phone, status: 'completed',
      duration_seconds: 80, customer_id: w.customerId, created_at: later(45), source: 'admin-click', v2_extraction_status: 'valid',
      ai_extraction_enriched: JSON.stringify({ meta: { is_voicemail: false } }),
      transcription: 'Agent: I checked on the warranty, it covers the retreatment.\nCustomer: Great, thanks.', ...extra }).returning('id');
    made.callIds.push(r.id);
    return r.id;
  };
  const addVisit = async (w, extra = {}) => {
    const [r] = await db('scheduled_services').insert({ customer_id: w.customerId, property_id: w.propertyId, service_type: 'Quarterly Pest Control',
      scheduled_date: '2099-01-15', window_start: '09:00:00', status: 'confirmed', created_at: later(20), ...extra }).returning('id');
    made.visitIds.push(r.id);
    return r.id;
  };
  const finishVisit = (id) => db('scheduled_services').where({ id }).update({ status: 'completed', completed_at: new Date(Date.now() - 60000), updated_at: new Date() });
  const addInvoice = async (w, extra = {}) => {
    const [r] = await db('invoices').insert({ customer_id: w.customerId, token: randomUUID(), invoice_number: `WPC-AI-${w.n}`,
      title: 'Annual Prepay Plan', total: 595, subtotal: 595, line_items: '[]', status: 'sent', sent_at: later(20), ...extra }).returning('id');
    made.invoiceIds.push(r.id);
    return r.id;
  };
  const say = (w, answer) => scenario.set(w.commitment.description, answer);
  const fulfilledBy = (ref, quote) => ({ ok: true, json: { verdict: 'fulfilled', record_ref: ref, quote } });
  const row = (id) => db('call_commitments').where({ id }).first();
  const run = (w, over = {}) => close.runCallPromiseAiClose({ conn: db, now: new Date(), callIds: [].concat(w).map((x) => x.call.id), ...over });

  describe('what closes a promise', () => {
    test('a later text a person sent, quoted exactly by the model, closes it with the proof on the row', async () => {
      const w = await world();
      const text = await addSms(w);
      say(w, fulfilledBy(`sms:${text}`, 'the warranty covers the retreatment'));
      const result = await run(w);
      expect(result).toMatchObject({ candidates: 1, model_calls: 1, closed: 1, lost: 0 });
      const after = await row(w.commitment.id);
      expect(after.status).toBe('fulfilled');
      expect(after.fulfillment).toMatchObject({ kind: 'ai_check', strength: 'association', basis: 'ai_check', closed_by: 'promise_evidence', closed_agent: 'ai-check',
        record_type: 'sms_log', record_id: text, judged_customer_id: w.customerId });
      expect(after.fulfillment.quote).toBeUndefined();
      expect(new Date(after.fulfilled_at).getTime()).toBeGreaterThan(w.call.created_at.getTime());
      // The Owed tab's Closed-automatically list shows it, with the proof.
      const listed = await cc.listAutoClosedCommitments(db, { days: 7 });
      expect(listed.commitments.find((c) => c.id === w.commitment.id)?.fulfillment).toMatchObject({ kind: 'ai_check', record_id: text });
    });

    test('a visit booked after the call keeps a scheduling promise once it is done, and costs no model call before', async () => {
      const w = await world({ kind: 'schedule_visit', description: 'Book the follow-up visit' });
      w.commitment.description = `Book the follow-up visit ${w.n}`;
      await db('call_commitments').where({ id: w.commitment.id }).update({ description: w.commitment.description });
      const visit = await addVisit(w);
      say(w, fulfilledBy(`visit:${visit}`, 'status completed'));
      expect(await run(w)).toMatchObject({ model_calls: 0, closed: 0 });
      await finishVisit(visit);
      expect(await run(w)).toMatchObject({ model_calls: 1, closed: 1 });
      expect((await row(w.commitment.id)).fulfillment).toMatchObject({ kind: 'ai_check', record_type: 'scheduled_service', record_id: visit });
    });

    test('a visit already on the books keeps it once a person moves it after the call and it is done, never when it is only confirmed', async () => {
      const w = await world({ kind: 'schedule_visit' });
      const visit = await addVisit(w, { scheduled_date: '2026-12-01', status: 'confirmed', created_at: new Date(Date.now() - 30 * DAY), updated_at: later(20) });
      await db('job_status_history').insert({ job_id: visit, from_status: 'pending', to_status: 'confirmed', transitioned_at: later(20) });
      say(w, fulfilledBy(`visit:${visit}`, 'moved after the request'));
      expect(await run(w)).toMatchObject({ model_calls: 0, closed: 0 });
      await db('reschedule_log').insert({ scheduled_service_id: visit, customer_id: w.customerId, original_date: '2026-11-20', new_date: '2026-12-01', initiated_by: 'admin', created_at: later(20) });
      expect(await run(w)).toMatchObject({ model_calls: 0, closed: 0 });
      await finishVisit(visit);
      expect(await run(w)).toMatchObject({ closed: 1 });
      expect((await row(w.commitment.id)).status).toBe('fulfilled');
    });

    test('the customer\'s yes to an offered time never closes a scheduling promise, and costs no model call', async () => {
      const w = await world({ kind: 'schedule_visit' });
      await addSms(w, { message_body: 'Would noon tomorrow work for you?', created_at: later(30) });
      const yes = await addSms(w, { direction: 'inbound', from_phone: w.phone, to_phone: OUR_NUMBER, message_type: null, status: 'received', metadata: null,
        message_body: 'Yes, noon tomorrow is fine', created_at: later(60) });
      say(w, (payload) => (payload.text.includes(THREAD_PROMPT)
        ? { ok: true, json: { verdict: 'completed', record_ref: `sms:${yes}`, quote: 'noon tomorrow is fine' } }
        : { ok: true, json: { verdict: 'open', record_ref: null, quote: null } }));
      expect(await run(w)).toMatchObject({ model_calls: 0, closed: 0 });
      expect((await row(w.commitment.id)).status).toBe('open');
    });

    test('a scheduling promise closed on a text before that rule reopens when it is read again; one closed on a visit stands', async () => {
      const w = await world({ kind: 'schedule_visit' });
      const yes = await addCustomerText(w, 'Yes, noon tomorrow is fine');
      // The close as the older code stored it: judged as a general promise, on the thread.
      await db('call_commitments').where({ id: w.commitment.id }).update({ kind: 'other' });
      say(w, (payload) => (payload.text.includes(THREAD_PROMPT)
        ? { ok: true, json: { verdict: 'completed', record_ref: `sms:${yes}`, quote: 'noon tomorrow is fine' } }
        : { ok: true, json: { verdict: 'open', record_ref: null, quote: null } }));
      expect(await run(w)).toMatchObject({ closed: 1 });
      const closed = await row(w.commitment.id);
      expect(closed.fulfillment).toMatchObject({ check: 'thread_confirmation', record_type: 'sms_log' });
      expect(await close.aiCloseStands(db, closed, w.call, closed.fulfillment)).toBe(true);
      const scheduling = { ...closed, kind: 'schedule_visit' };
      const prior = { ...closed.fulfillment, promise_md5: close.promiseMd5(scheduling) };
      expect(await close.aiCloseStands(db, scheduling, w.call, prior)).toBe(false);
    });

    test('the customer\'s confirmation counts from any phone on the account, not only the one that called', async () => {
      const w = await world({ kind: 'send_report' });
      const reply = await addSms(w, { direction: 'inbound', from_phone: '+15555559999', to_phone: OUR_NUMBER, message_type: null, status: 'received', metadata: null,
        message_body: 'My wife got the report, thanks!', created_at: later(60) });
      say(w, (payload) => (payload.text.includes(THREAD_PROMPT)
        ? { ok: true, json: { verdict: 'completed', record_ref: `sms:${reply}`, quote: 'got the report' } }
        : { ok: true, json: { verdict: 'open', record_ref: null, quote: null } }));
      expect(await run(w)).toMatchObject({ closed: 1 });
      expect((await row(w.commitment.id)).fulfillment).toMatchObject({ witness: 'customer', record_id: reply });
    });

    test('a promise no record answers is closed by the customer\'s own later text saying it is done (the thread check)', async () => {
      const w = await world({ kind: 'send_report' });
      const reply = await addCustomerText(w, 'Got the report, thanks!');
      say(w, (payload) => (payload.text.includes(THREAD_PROMPT)
        ? { ok: true, json: { verdict: 'completed', record_ref: `sms:${reply}`, quote: 'Got the report' } }
        : { ok: true, json: { verdict: 'open', record_ref: null, quote: null } }));
      const result = await run(w);
      expect(result).toMatchObject({ model_calls: 1, closed: 1 });
      expect((await row(w.commitment.id)).fulfillment).toMatchObject({ kind: 'ai_check', check: 'thread_confirmation', witness: 'customer', record_type: 'sms_log', record_id: reply });
    });

    test('a callback promise sees sent Gmail replies, estimates, customer email deliveries, short human callbacks, and unlinked unique-mailbox inbound replies', async () => {
      const { loadSmsFulfillmentEvidence, admissibleWitness } = require('../services/sms-commitment-fulfillment');
      process.env.GATE_EMAIL_OPERATIONAL_ACTIONS = 'true';
      process.env.GATE_EMAIL_OPERATIONAL_ACTIONS_SINCE = new Date(Date.now() - 30 * DAY).toISOString();
      try {
        // 1. Sent Gmail reply closes a Waves callback promise and survives refreshFulfillment.
        const byReply = await world({ kind: 'callback', description: `Call back about pre-slab schedule ${Date.now()}` });
        const custEmail = `promise${byReply.n}@example.invalid`;
        const [sentEmail] = await db('emails').insert({
          gmail_id: `gm-cb-${byReply.n}`,
          gmail_thread_id: `gt-cb-${byReply.n}`,
          from_address: 'contact@wavespestcontrol.com',
          to_address: `Customer <${custEmail}>`,
          cc_address: '',
          bcc_address: '',
          subject: 'Pre-slab schedule confirmed',
          body_text: 'We sent over the quote and have you down for early January.',
          label_ids: JSON.stringify(['SENT']),
          received_at: later(30),
        }).returning('id');
        made.emailIds.push(sentEmail.id);
        // Also an unlinked inbound customer email synced before a spelling fix: appears as context.
        const [unlinkedInbound] = await db('emails').insert({
          gmail_id: `gm-in-${byReply.n}`,
          gmail_thread_id: `gt-cb-${byReply.n}`,
          customer_id: null,
          from_address: `Buyer <${custEmail}>`,
          to_address: 'contact@wavespestcontrol.com',
          cc_address: '',
          bcc_address: '',
          subject: 'Re: Pre-slab schedule confirmed',
          body_text: 'Sounds good, proceed for January.',
          label_ids: JSON.stringify(['INBOX']),
          received_at: later(40),
        }).returning('id');
        made.emailIds.push(unlinkedInbound.id);
        say(byReply, (payload) => {
          expect(payload.text).toContain('Sounds good, proceed for January.');
          return fulfilledBy(`email_reply:${sentEmail.id}`, 'sent over the quote and have you down for early January');
        });
        expect(await run(byReply)).toMatchObject({ closed: 1 });
        expect((await row(byReply.commitment.id)).fulfillment).toMatchObject({ kind: 'ai_check', record_type: 'email', record_id: sentEmail.id });
        await cc.refreshFulfillment(db, byReply.call.id);
        expect((await row(byReply.commitment.id)).status).toBe('fulfilled');

        // 2. Shared mailbox (primary OR service-contact / display-name field on another customer) never pulls unlinked inbound emails.
        const sharedA = await world({ kind: 'callback' });
        const sharedEmail = `shared-${sharedA.n}@example.invalid`;
        await db('customers').where({ id: sharedA.customerId }).update({ email: sharedEmail });
        const [sharedOther] = await db('customers').insert({
          first_name: 'SharedOther', phone: `+1555999${sharedA.n.slice(-4)}`,
          email: `other-primary-${sharedA.n}@example.invalid`,
          service_contact_email: `Contact <${sharedEmail}>`,
        }).returning('id');
        made.customerIds.push(sharedOther.id);
        const sharedIrr = await world({ kind: 'callback' });
        const irrEmail = `irr-shared-${sharedIrr.n}@example.invalid`;
        await db('customers').where({ id: sharedIrr.customerId }).update({ email: irrEmail });
        const [irrOther] = await db('customers').insert({
          first_name: 'IrrOther', phone: `+1555998${sharedIrr.n.slice(-4)}`,
          email: `irr-other-${sharedIrr.n}@example.invalid`,
          irrigation_email_contacts: JSON.stringify([irrEmail]),
        }).returning('id');
        made.customerIds.push(irrOther.id);
        const [irrInbound] = await db('emails').insert({
          gmail_id: `gm-irr-${sharedIrr.n}`,
          gmail_thread_id: `gt-irr-${sharedIrr.n}`,
          customer_id: null,
          from_address: irrEmail,
          to_address: 'contact@wavespestcontrol.com',
          cc_address: '',
          bcc_address: '',
          subject: 'Irrigation reply',
          body_text: 'Should not leak across irrigation_email_contacts.',
          label_ids: JSON.stringify(['INBOX']),
          received_at: later(30),
        }).returning('id');
        made.emailIds.push(irrInbound.id);
        const irrEv = await loadSmsFulfillmentEvidence(db,
          { id: sharedIrr.commitment.id, party: 'waves', kind: 'callback', sms_context: { basis: 'promise', customer_id: sharedIrr.customerId, source_at: later(0).toISOString() } },
          { customer_id: sharedIrr.customerId, created_at: later(0), any_customer_phone: true },
          new Date());
        expect(irrEv.records.some((r) => r.id === irrInbound.id)).toBe(false);
        const [sharedInbound] = await db('emails').insert({
          gmail_id: `gm-sh-${sharedA.n}`,
          gmail_thread_id: `gt-sh-${sharedA.n}`,
          customer_id: null,
          from_address: sharedEmail,
          to_address: 'contact@wavespestcontrol.com',
          cc_address: '',
          bcc_address: '',
          subject: 'Private reply',
          body_text: 'Should not leak across shared customers.',
          label_ids: JSON.stringify(['INBOX']),
          received_at: later(30),
        }).returning('id');
        made.emailIds.push(sharedInbound.id);
        const sharedEv = await loadSmsFulfillmentEvidence(db,
          { id: sharedA.commitment.id, party: 'waves', kind: 'callback', sms_context: { basis: 'promise', customer_id: sharedA.customerId, source_at: later(0).toISOString() } },
          { customer_id: sharedA.customerId, created_at: later(0), any_customer_phone: true },
          new Date());
        expect(sharedEv.records.some((r) => r.id === sharedInbound.id)).toBe(false);

        // 3. Sent customer estimate closes a Waves callback promise.
        const byEstimate = await world({ kind: 'callback' });
        const [est] = await db('estimates').insert({
          customer_id: byEstimate.customerId,
          property_id: byEstimate.propertyId,
          status: 'sent',
          service_interest: 'Pre-Slab Termite Treatment',
          address: `${byEstimate.n} Example Lane, Sarasota, FL 34236`,
          sent_at: later(25),
          estimate_data: JSON.stringify({ deliveryState: { firstDeliveredAt: later(25).toISOString(), lastDeliveredAt: later(25).toISOString() } }),
        }).returning('id');
        made.estimateIds.push(est.id);
        say(byEstimate, fulfilledBy(`estimate:${est.id}`, 'Pre-Slab Termite Treatment'));
        expect(await run(byEstimate)).toMatchObject({ closed: 1 });
        expect((await row(byEstimate.commitment.id)).fulfillment).toMatchObject({ kind: 'ai_check', record_type: 'estimate', record_id: est.id });

        // 4. Customer email_delivery sent AFTER the promise closes a callback promise;
        //    a pre-promise send delivered later must NOT fulfill it.
        const byDelivery = await world({ kind: 'callback' });
        const preSent = new Date(new Date(byDelivery.call.created_at).getTime() - 60 * 60 * 1000);
        const [preMsg] = await db('email_messages').insert({
          recipient_type: 'customer',
          recipient_id: byDelivery.customerId,
          recipient_email_snapshot: `promise${byDelivery.n}@example.invalid`,
          template_key: 'estimate_delivery',
          status: 'delivered',
          subject_snapshot: 'Old Quote',
          text_snapshot: 'Older email sent before the call.',
          sent_at: preSent,
          delivered_at: later(20),
        }).returning('id');
        made.emailMessageIds.push(preMsg.id);
        const preCbCommitment = { id: byDelivery.commitment.id, party: 'waves', kind: 'callback', sms_context: { basis: 'promise', customer_id: byDelivery.customerId, source_at: later(0).toISOString() } };
        const preEv = await loadSmsFulfillmentEvidence(db, preCbCommitment, { customer_id: byDelivery.customerId, created_at: later(0), any_customer_phone: true }, new Date());
        expect(admissibleWitness(preEv.records.find((r) => r.id === preMsg.id), preCbCommitment, preEv.records)).toBe(false);
        const [msg] = await db('email_messages').insert({
          recipient_type: 'customer',
          recipient_id: byDelivery.customerId,
          recipient_email_snapshot: `promise${byDelivery.n}@example.invalid`,
          template_key: 'estimate_delivery',
          status: 'delivered',
          subject_snapshot: 'Your Waves Quote',
          text_snapshot: 'Attached is your requested quote for the property.',
          sent_at: later(25),
          delivered_at: later(26),
        }).returning('id');
        made.emailMessageIds.push(msg.id);
        say(byDelivery, fulfilledBy(`email_delivery:${msg.id}`, 'Attached is your requested quote'));
        expect(await run(byDelivery)).toMatchObject({ closed: 1 });
        expect((await row(byDelivery.commitment.id)).fulfillment).toMatchObject({ kind: 'ai_check', record_type: 'email_message', record_id: msg.id });

        // 5. Short (< 60 s) human-answered outbound callback is an admissible witness; unknown AMD is not.
        const byShortCall = await world({ kind: 'callback' });
        const shortHumanId = await addCall(byShortCall, {
          duration_seconds: 51,
          recording_duration_seconds: 39,
          metadata: JSON.stringify({ amd: { answered_by: 'human' } }),
          transcription: 'Agent: Following up with your quote details now.\nCustomer: Got it, thanks.',
        });
        const shortUnknownId = await addCall(byShortCall, {
          duration_seconds: 40,
          recording_duration_seconds: 25,
          metadata: JSON.stringify({ amd: { answered_by: 'unknown' } }),
          transcription: 'Agent: Hi, leaving a quick message.',
        });
        const cbCommitment = { id: byShortCall.commitment.id, party: 'waves', kind: 'callback', sms_context: { basis: 'promise', customer_id: byShortCall.customerId, source_at: later(0).toISOString() } };
        const shortEv = await loadSmsFulfillmentEvidence(db, cbCommitment, { customer_id: byShortCall.customerId, created_at: later(0), any_customer_phone: true }, new Date());
        const humanRec = shortEv.records.find((r) => r.id === shortHumanId);
        const unknownRec = shortEv.records.find((r) => r.id === shortUnknownId);
        expect(admissibleWitness(humanRec, cbCommitment, shortEv.records)).toBe(true);
        expect(admissibleWitness(unknownRec, cbCommitment, shortEv.records)).toBe(false);
        say(byShortCall, fulfilledBy(`call:${shortHumanId}`, 'Following up with your quote details now'));
        expect(await run(byShortCall)).toMatchObject({ closed: 1 });
        expect((await row(byShortCall.commitment.id)).fulfillment).toMatchObject({ kind: 'ai_check', record_type: 'call_log', record_id: shortHumanId });
      } finally {
        if (saved.emailOps === undefined) delete process.env.GATE_EMAIL_OPERATIONAL_ACTIONS; else process.env.GATE_EMAIL_OPERATIONAL_ACTIONS = saved.emailOps;
        if (saved.emailOpsSince === undefined) delete process.env.GATE_EMAIL_OPERATIONAL_ACTIONS_SINCE; else process.env.GATE_EMAIL_OPERATIONAL_ACTIONS_SINCE = saved.emailOpsSince;
      }
    });

    test('an invoice sent after the call closes a staff promise under GATE_PROMISE_RECORD_EVIDENCE, survives payment, and reopens if voided', async () => {
      const prev = process.env.GATE_PROMISE_RECORD_EVIDENCE;
      process.env.GATE_PROMISE_RECORD_EVIDENCE = 'true';
      try {
        const w = await world();
        const invoice = await addInvoice(w);
        say(w, fulfilledBy(`invoice:${invoice}`, 'Annual Prepay Plan'));
        expect(await run(w)).toMatchObject({ model_calls: 1, closed: 1, lost: 0 });
        const after = await row(w.commitment.id);
        expect(after.status).toBe('fulfilled');
        expect(after.fulfillment).toMatchObject({ kind: 'ai_check', record_type: 'invoice', record_id: invoice, label: 'invoice' });
        // Normal status progression (sent -> paid) keeps the close standing with no model call.
        const callsBefore = dispatchWithFallback.mock.calls.length;
        await db('invoices').where({ id: invoice }).update({ status: 'paid' });
        await cc.refreshFulfillment(db, w.call.id);
        expect((await row(w.commitment.id)).status).toBe('fulfilled');
        expect(dispatchWithFallback.mock.calls.length).toBe(callsBefore);
        // A voided invoice no longer proves the promise: refresh reopens it.
        await db('invoices').where({ id: invoice }).update({ status: 'void' });
        await cc.refreshFulfillment(db, w.call.id);
        expect((await row(w.commitment.id)).status).toBe('open');
      } finally {
        if (prev === undefined) delete process.env.GATE_PROMISE_RECORD_EVIDENCE; else process.env.GATE_PROMISE_RECORD_EVIDENCE = prev;
      }
    });

    test('an invoice proof with a non-contradicting later customer text closes once and does not loop', async () => {
      const prev = process.env.GATE_PROMISE_RECORD_EVIDENCE;
      process.env.GATE_PROMISE_RECORD_EVIDENCE = 'true';
      try {
        const w = await world();
        const invoice = await addInvoice(w);
        await addCustomerText(w, 'Sounds good, thanks!');
        say(w, (payload) => (payload.text.includes('Decide whether any LATER text says otherwise')
          ? { ok: true, json: { verdict: 'not_contradicted', record_ref: null } }
          : fulfilledBy(`invoice:${invoice}`, 'Annual Prepay Plan')));
        expect(await run(w)).toMatchObject({ closed: 1, lost: 0 });
        expect((await row(w.commitment.id)).fulfillment).toMatchObject({ kind: 'ai_check', record_type: 'invoice', record_id: invoice, later_text_check: expect.any(String) });
        expect(await run(w)).toMatchObject({ candidates: 0, model_calls: 0, closed: 0 });
      } finally {
        if (prev === undefined) delete process.env.GATE_PROMISE_RECORD_EVIDENCE; else process.env.GATE_PROMISE_RECORD_EVIDENCE = prev;
      }
    });
  });

  describe('what never closes a promise', () => {
    test('open, uncertain, a quote the record does not hold, and a cited record that is not an offered one all leave it open', async () => {
      const cases = [
        ['open', () => ({ ok: true, json: { verdict: 'open', record_ref: null, quote: null } })],
        ['uncertain', () => ({ ok: true, json: { verdict: 'uncertain', record_ref: null, quote: null } })],
        ['ungrounded quote', (id) => fulfilledBy(`sms:${id}`, 'your retreatment is booked for Friday')],
        ['unknown record', () => fulfilledBy('sms:00000000-0000-4000-8000-000000000001', 'the warranty covers the retreatment')],
        ['provider failed', () => ({ ok: false })],
      ];
      for (const [label, answer] of cases) {
        const w = await world();
        const text = await addSms(w);
        say(w, answer(text));
        const result = await run(w);
        expect([label, result.closed]).toEqual([label, 0]);
        expect([label, (await row(w.commitment.id)).status]).toEqual([label, 'open']);
      }
    });

    test('a person\'s later text alone never closes it: the model is always asked', async () => {
      const w = await world();
      await addSms(w);
      // The record check and the later-thread check: two calls, no close.
      expect(await run(w)).toMatchObject({ model_calls: 2, closed: 0 });
      expect(asked(w)).toHaveLength(1);
      expect(askedThread(w)).toHaveLength(1);
      expect((await row(w.commitment.id)).status).toBe('open');
    });

    test('a call record proves it only in Waves\' own words, never the customer\'s', async () => {
      const w = await world();
      const call = await addCall(w);
      say(w, fulfilledBy(`call:${call}`, 'Great, thanks'));
      expect(await run(w)).toMatchObject({ closed: 0 });
      expect((await row(w.commitment.id)).status).toBe('open');
      const agent = await world();
      const agentCall = await addCall(agent);
      say(agent, fulfilledBy(`call:${agentCall}`, 'it covers the retreatment'));
      expect(await run(agent)).toMatchObject({ closed: 1 });
      expect((await row(agent.commitment.id)).fulfillment).toMatchObject({ record_type: 'call_log', record_id: agentCall });
    });

    test('a promise with no later record costs no model call; untouched, reviewed, withdrawn-by-reprocess, closed and customer-less promises are not candidates', async () => {
      const lonely = await world();
      const reviewed = await world({ human_state: 'confirmed' });
      const done = await world({ status: 'fulfilled' });
      const customerParty = await world();
      await db('call_commitments').where({ id: customerParty.commitment.id }).update({ party: 'customer', kind: 'provide_info' });
      const noCustomer = await world();
      await db('call_log').where({ id: noCustomer.call.id }).update({ customer_id: null });
      for (const w of [reviewed, done, customerParty, noCustomer]) await addSms(w);
      const result = await run([lonely, reviewed, done, customerParty, noCustomer]);
      expect(result).toMatchObject({ candidates: 1, model_calls: 0, closed: 0 });
      for (const w of [lonely, reviewed, done, customerParty, noCustomer]) expect(asked(w)).toHaveLength(0);
    });

    test('PROMISE_EVIDENCE_CLOSE off: nothing is read, asked or written', async () => {
      process.env.PROMISE_EVIDENCE_CLOSE = 'off';
      const w = await world();
      const text = await addSms(w);
      say(w, fulfilledBy(`sms:${text}`, 'the warranty covers the retreatment'));
      expect(await run(w)).toEqual({ skipped: true, reason: 'gated_off' });
      await close.runInBackground({ conn: db, callIds: [w.call.id] });
      expect(dispatchWithFallback).not.toHaveBeenCalled();
      const after = await row(w.commitment.id);
      expect(after).toMatchObject({ status: 'open', fulfillment: null, contact_check: null });
      // The fixed-rule refresh is untouched by the switch: still no AI proof.
      await cc.refreshFulfillment(db, w.call.id);
      expect((await row(w.commitment.id)).fulfillment?.kind).not.toBe('ai_check');
    });
  });

  describe('review fixes', () => {
    test('a promise to cancel a visit stays kept by the cancellation, and reopens if the visit comes back', async () => {
      const w = await world({ kind: 'other', description: null });
      const visit = await addVisit(w, { status: 'cancelled', created_at: new Date(Date.now() - 30 * DAY) });
      await db('job_status_history').insert({ job_id: visit, from_status: 'confirmed', to_status: 'cancelled', transitioned_at: later(20) });
      say(w, fulfilledBy(`visit:${visit}`, 'cancelled after the request'));
      expect(await run(w)).toMatchObject({ closed: 1 });
      expect((await row(w.commitment.id)).fulfillment).toMatchObject({ record_type: 'scheduled_service' });
      await cc.refreshFulfillment(db, w.call.id);
      expect((await row(w.commitment.id)).status).toBe('fulfilled');
      await db('scheduled_services').where({ id: visit }).update({ status: 'confirmed' });
      await cc.refreshFulfillment(db, w.call.id);
      expect((await row(w.commitment.id)).status).toBe('open');
    });

    test('every page of candidates is read: a full page of older promises never crowds a newer one out', async () => {
      const worlds = [];
      for (let i = 0; i < 3; i += 1) {
        const w = await world();
        await db('call_log').where({ id: w.call.id }).update({ created_at: new Date(Date.now() - (5 - i) * DAY) });
        worlds.push(w);
      }
      const newest = worlds[2];
      const text = await addSms(newest, { created_at: new Date(Date.now() - 3 * DAY + 60 * 60 * 1000) });
      say(newest, fulfilledBy(`sms:${text}`, 'the warranty covers the retreatment'));
      const result = await run(worlds, { pageSize: 2 });
      expect(result.candidates).toBe(3);
      expect(result.closed).toBe(1);
      expect((await row(newest.commitment.id)).status).toBe('fulfilled');
    });

    test('the existing contact checker keeps the AI-close cache when it writes its own verdict', async () => {
      const w = await world();
      await addSms(w);
      await run(w);
      const cached = (await row(w.commitment.id)).contact_check.ai_close;
      expect(cached).toMatchObject({ version: close.VERSION });
      process.env.GATE_CALL_COMMITMENTS = 'true';
      await require('../services/call-commitment-contact-check').runPromiseContactCheck({ now: new Date() }).catch(() => {});
      const after = (await row(w.commitment.id)).contact_check;
      expect(after.evidence_hash).toBeTruthy();
      expect(after.ai_close).toEqual(cached);
    });

    test('a call whose timing was corrected while the model ran does not close on the old evidence floor', async () => {
      const w = await world();
      const text = await addSms(w);
      say(w, fulfilledBy(`sms:${text}`, 'the warranty covers the retreatment'));
      const [candidate] = await close.listCandidates(db, { callIds: [w.call.id] });
      const judged = await close.judgeCandidate(db, candidate, { now: new Date(), budget: { left: 5 } });
      expect(judged.verdict.verdict).toBe('fulfilled');
      // The call now ends after the cited text.
      await db('call_log').where({ id: w.call.id }).update({ duration_seconds: 3 * 60 * 60 });
      expect(await close.closeOnVerdict(db, candidate, judged, { now: new Date() })).toBe(false);
      expect((await row(w.commitment.id)).status).toBe('open');
    });
  });

  describe('review round 3', () => {
    test('an email-backed close stores no quote, only the record type, id and a label', async () => {
      const w = await world();
      const [mail] = await db('email_messages').insert({ recipient_type: 'customer', recipient_id: w.customerId, recipient_email_snapshot: `promise${w.n}@example.invalid`,
        status: 'delivered', sent_at: later(), delivered_at: later(), text_snapshot: 'Your secure link to add a card: https://portal.wavespestcontrol.com/secure/Ab3dE5gH7jK9mN2pQ4sT6vX8' }).returning('id');
      say(w, fulfilledBy(`email_delivery:${mail.id}`, 'Your secure link to add a card'));
      expect(await run(w)).toMatchObject({ closed: 1 });
      const proof = (await row(w.commitment.id)).fulfillment;
      expect(proof).toMatchObject({ kind: 'ai_check', record_type: 'email_message', record_id: mail.id, label: 'email' });
      expect(proof.quote).toBeUndefined();
      expect(JSON.stringify(proof)).not.toMatch(/secure|Ab3dE5/);
      await db('email_messages').where({ id: mail.id }).del();
    });

    test('the stored proof never keeps a quote: a gate code, private link or card number in the cited text stays out', async () => {
      const w = await world();
      const text = await addSms(w, { message_body: 'Gate code: 4821. Pay at https://portal.wavespestcontrol.com/pay/Ab3dE5gH7jK9mN2pQ4sT6vX8, card 4242 4242 4242 4242' });
      say(w, fulfilledBy(`sms:${text}`, 'Gate code: 4821'));
      expect(await run(w)).toMatchObject({ closed: 1 });
      const proof = (await row(w.commitment.id)).fulfillment;
      expect(proof.label).toBe('text');
      expect(proof.quote).toBeUndefined();
      // The proof holds random ids and hashes (a uuid can end in "4821" by chance), so
      // scan only what is not an id, a hash or a timestamp: any quoted text would remain.
      const readable = JSON.stringify(proof)
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '')
        .replace(/[0-9a-f]{32,}/g, '')
        .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, '');
      expect(readable).not.toMatch(/4821|Ab3dE5|4242/);
    });

    test('the cached verdicts on the staff-readable row carry no quote, and a fulfilled verdict is not cached', async () => {
      const w = await world();
      const text = await addSms(w);
      say(w, fulfilledBy(`sms:${text}`, 'the warranty covers the retreatment'));
      await run(w);
      expect(JSON.stringify((await row(w.commitment.id)).contact_check)).not.toContain('warranty covers');
    });

    test('an AI close citing a lead-owned estimate reopens when the lead is soft-deleted or relinked', async () => {
      const make = async () => {
        const w = await world({ kind: 'send_estimate', description: null });
        const [lead] = await db('leads').insert({ customer_id: w.customerId }).returning('id');
        const [estimate] = await db('estimates').insert({ customer_id: null, property_id: w.propertyId, status: 'sent', service_interest: 'Pest Control Estimate',
          estimate_data: { lead_id: lead.id, deliveryState: { lastDeliveredAt: later().toISOString() } } }).returning('id');
        await db('leads').where({ id: lead.id }).update({ estimate_id: estimate.id });
        made.leadIds = [...(made.leadIds || []), lead.id]; made.estimateIds = [...(made.estimateIds || []), estimate.id];
        say(w, fulfilledBy(`estimate:${estimate.id}`, 'Pest Control Estimate'));
        expect(await run(w)).toMatchObject({ closed: 1 });
        expect((await row(w.commitment.id)).fulfillment).toMatchObject({ record_type: 'estimate', record_id: estimate.id });
        await cc.refreshFulfillment(db, w.call.id);
        expect((await row(w.commitment.id)).status).toBe('fulfilled');
        return { w, lead };
      };
      for (const [label, change] of [['soft delete', { deleted_at: new Date() }], ['relink', { customer_id: null }]]) {
        const { w, lead } = await make();
        if (label === 'relink') {
          const other = await world();
          change.customer_id = other.customerId;
        }
        await db('leads').where({ id: lead.id }).update(change);
        await cc.refreshFulfillment(db, w.call.id);
        expect([label, (await row(w.commitment.id)).status]).toEqual([label, 'open']);
      }
    });
  });

  describe('the cited record\'s content is fingerprinted at close', () => {
    // Each case closes a promise on one record, changes that record, and expects the lapse scan to list the call and a
    // refresh to reopen the promise; the control (nothing changed) keeps it with no further model call.
    const cases = [
      ['a call re-transcribed without the quoted words', async (w) => {
        const call = await addCall(w);
        say(w, fulfilledBy(`call:${call}`, 'it covers the retreatment'));
        return { id: call, change: () => db('call_log').where({ id: call }).update({ transcription: 'Agent: Sorry, nothing yet.\nCustomer: OK.' }) };
      }],
      ['a text edited', async (w) => {
        const text = await addSms(w);
        say(w, fulfilledBy(`sms:${text}`, 'the warranty covers the retreatment'));
        return { id: text, change: () => db('sms_log').where({ id: text }).update({ message_body: 'Sorry, wrong customer.' }) };
      }],
      ['a text that later failed', async (w) => {
        const text = await addSms(w);
        say(w, fulfilledBy(`sms:${text}`, 'the warranty covers the retreatment'));
        return { id: text, change: () => db('sms_log').where({ id: text }).update({ status: 'failed' }) };
      }],
      ['a visit moved off the day it was done', async (w) => {
        const visit = await addVisit(w, { status: 'completed', created_at: new Date(Date.now() - 30 * DAY) });
        await db('job_status_history').insert({ job_id: visit, from_status: 'on_site', to_status: 'completed', transitioned_at: later(20) });
        say(w, fulfilledBy(`visit:${visit}`, 'status completed'));
        return { id: visit, change: () => db('scheduled_services').where({ id: visit }).update({ scheduled_date: '2099-02-20' }) };
      }],
      ['a visit reverted from completed', async (w) => {
        const visit = await addVisit(w, { status: 'completed', created_at: new Date(Date.now() - 30 * DAY) });
        await db('job_status_history').insert({ job_id: visit, from_status: 'on_site', to_status: 'completed', transitioned_at: later(20) });
        say(w, fulfilledBy(`visit:${visit}`, 'status completed'));
        return { id: visit, change: () => db('scheduled_services').where({ id: visit }).update({ status: 'confirmed' }) };
      }],
      ['a visit reverted from completed back to on site', async (w) => {
        const visit = await addVisit(w, { status: 'completed', completed_at: later(20), created_at: new Date(Date.now() - 30 * DAY) });
        await db('job_status_history').insert({ job_id: visit, from_status: 'on_site', to_status: 'completed', transitioned_at: later(20) });
        say(w, fulfilledBy(`visit:${visit}`, 'status completed'));
        // The completion history stays, so admissibleWitness alone would still pass: the fingerprint carries the state.
        return { id: visit, change: () => db('scheduled_services').where({ id: visit }).update({ status: 'on_site', completed_at: null }) };
      }],
      ['a delivery email whose recipient changed', async (w) => {
        const other = await world();
        const [mail] = await db('email_messages').insert({ recipient_type: 'customer', recipient_id: w.customerId, recipient_email_snapshot: `promise${w.n}@example.invalid`,
          status: 'delivered', sent_at: later(), delivered_at: later(), text_snapshot: 'Your warranty letter is attached.' }).returning('id');
        say(w, fulfilledBy(`email_delivery:${mail.id}`, 'warranty letter is attached'));
        return { id: mail.id, change: () => db('email_messages').where({ id: mail.id }).update({ recipient_id: other.customerId }), cleanup: () => db('email_messages').where({ id: mail.id }).del() };
      }],
      ['a Gmail reply whose thread was relinked to another customer', async (w) => {
        process.env.GATE_EMAIL_OPERATIONAL_ACTIONS = 'true';
        process.env.GATE_EMAIL_OPERATIONAL_ACTIONS_SINCE = new Date(Date.now() - 5 * DAY).toISOString();
        const other = await world();
        const thread = `thread-${w.n}`;
        const base = { from_address: 'x@example.invalid', to_address: 'contact@wavespestcontrol.com', cc_address: '', bcc_address: '', subject: 'Warranty', gmail_thread_id: thread };
        const [inbound] = await db('emails').insert({ ...base, gmail_id: `in-${w.n}`, body_text: 'Is the retreatment covered?', label_ids: JSON.stringify(['INBOX']), customer_id: w.customerId,
          classification: 'customer_request', received_at: later(10) }).returning('id');
        const [reply] = await db('emails').insert({ ...base, gmail_id: `out-${w.n}`, from_address: 'contact@wavespestcontrol.com', to_address: `promise${w.n}@example.invalid`,
          body_text: 'Yes, the warranty covers the retreatment.', label_ids: JSON.stringify(['SENT']), customer_id: null, classification: null, received_at: later(30) }).returning('id');
        say(w, fulfilledBy(`email_reply:${reply.id}`, 'warranty covers the retreatment'));
        return { id: reply.id, change: () => db('emails').where({ id: inbound.id }).update({ customer_id: other.customerId }),
          cleanup: () => db('emails').whereIn('id', [inbound.id, reply.id]).del() };
      }],
      ['a visit moved to another service', async (w) => {
        // An "other" promise: the fixed rules never re-close it, so the reopen is the fingerprint's doing.
        const visit = await addVisit(w, { status: 'completed', created_at: new Date(Date.now() - 30 * DAY) });
        await db('job_status_history').insert({ job_id: visit, from_status: 'on_site', to_status: 'completed', transitioned_at: later(20) });
        say(w, fulfilledBy(`visit:${visit}`, 'status completed'));
        return { id: visit, change: () => db('scheduled_services').where({ id: visit }).update({ service_type: 'Lawn Care' }) };
      }],
    ];
    test.each(cases)('%s reopens the promise; unchanged, it keeps it with no model call', async (_label, setup, kind = 'other') => {
      const w = await world({ kind });
      const { change, cleanup } = await setup(w);
      expect(await run(w)).toMatchObject({ closed: 1 });
      expect((await row(w.commitment.id)).fulfillment.witness_fp).toMatch(/^[0-9a-f]{32}$/);
      const before = dispatchWithFallback.mock.calls.length;
      await cc.refreshFulfillment(db, w.call.id);
      expect((await row(w.commitment.id)).status).toBe('fulfilled');
      expect(dispatchWithFallback.mock.calls.length).toBe(before);
      await change();
      await cc.refreshFulfillment(db, w.call.id);
      expect((await row(w.commitment.id)).status).toBe('open');
      if (cleanup) await cleanup();
      delete process.env.GATE_EMAIL_OPERATIONAL_ACTIONS;
      delete process.env.GATE_EMAIL_OPERATIONAL_ACTIONS_SINCE;
    });
  });

  describe('review round 5', () => {
    test('a same-status reschedule that is undone reopens the visit-backed close', async () => {
      const w = await world({ kind: 'schedule_visit' });
      const visit = await addVisit(w, { scheduled_date: '2099-01-22', created_at: new Date(Date.now() - 30 * DAY) });
      await db('reschedule_log').insert({ scheduled_service_id: visit, customer_id: w.customerId, original_date: '2099-01-15', new_date: '2099-01-22', initiated_by: 'admin', created_at: later(20) });
      await db('scheduled_services').where({ id: visit }).update({ status: 'completed', updated_at: later(21) });
      say(w, fulfilledBy(`visit:${visit}`, 'moved after the request'));
      expect(await run(w)).toMatchObject({ closed: 1 });
      await cc.refreshFulfillment(db, w.call.id);
      expect((await row(w.commitment.id)).status).toBe('fulfilled');
      // Moved back to the first move's original slot: the loader clears moved_at, so the witness is gone.
      await db('reschedule_log').insert({ scheduled_service_id: visit, customer_id: w.customerId, original_date: '2099-01-22', new_date: '2099-01-15', initiated_by: 'admin', created_at: later(30) });
      await db('scheduled_services').where({ id: visit }).update({ scheduled_date: '2099-01-15', updated_at: later(31) });
      await cc.refreshFulfillment(db, w.call.id);
      expect((await row(w.commitment.id)).status).toBe('open');
    });

    test('a fulfilled verdict the speaker check downgrades is cached: the same evidence is not judged again', async () => {
      const w = await world();
      const call = await addCall(w);
      say(w, fulfilledBy(`call:${call}`, 'Great, thanks'));
      await run(w);
      await run(w);
      expect(asked(w)).toHaveLength(1);
      expect(askedThread(w)).toHaveLength(0);
      const stored = (await row(w.commitment.id)).contact_check.ai_close.fulfillment_check;
      expect(stored).toMatchObject({ verdict: 'uncertain', reason: 'not_waves_words' });
      expect(stored.evidence_hash).toBeTruthy();
      expect((await row(w.commitment.id)).status).toBe('open');
    });
  });

  describe('a later customer text outranks a staff record', () => {
    const threadSays = (w, replyId, quote) => (payload) => (payload.text.includes(THREAD_PROMPT)
      ? (replyId ? { ok: true, json: { verdict: 'completed', record_ref: `sms:${replyId}`, quote } } : { ok: true, json: { verdict: 'not_completed', record_ref: null, quote: null } })
      : null);
    // The later-text check is asked too (a human text came after the record) and holds: only the thread decides here.
    const recordThenThread = (w, textId, threadAnswer) => say(w, (payload) => {
      if (payload.text.includes('Decide whether any LATER text says otherwise')) return { ok: true, json: { verdict: 'unclear', record_ref: null } };
      return payload.text.includes(THREAD_PROMPT) ? threadAnswer : fulfilledBy(`sms:${textId}`, 'the warranty covers the retreatment');
    });

    test('staff "done" then the customer says no one came: stays open, and is not re-judged on unchanged evidence', async () => {
      const w = await world();
      const text = await addSms(w);
      await addCustomerText(w, 'No one came, still waiting');
      recordThenThread(w, text, { ok: true, json: { verdict: 'not_completed', record_ref: null, quote: null } });
      expect(await run(w)).toMatchObject({ closed: 0, model_calls: 3 });
      expect((await row(w.commitment.id)).status).toBe('open');
      expect((await row(w.commitment.id)).contact_check.ai_close.fulfillment_check).toMatchObject({ reason: 'contradicted_by_later_text' });
      const before = dispatchWithFallback.mock.calls.length;
      await run(w);
      expect(dispatchWithFallback.mock.calls.length).toBe(before);
      expect(askedThread(w)).toHaveLength(1);
    });

    test('staff "done" then the customer says thanks, all good: closes through the thread', async () => {
      const w = await world();
      const text = await addSms(w);
      const reply = await addCustomerText(w, 'Thanks, all good');
      recordThenThread(w, text, { ok: true, json: { verdict: 'completed', record_ref: `sms:${reply}`, quote: 'all good' } });
      expect(await run(w)).toMatchObject({ closed: 1 });
      expect((await row(w.commitment.id)).fulfillment).toMatchObject({ check: 'thread_confirmation', witness: 'customer', record_id: reply });
      await cc.refreshFulfillment(db, w.call.id);
      expect((await row(w.commitment.id)).status).toBe('fulfilled');
    });

    test('an existing record close reopens when a contradicting customer text arrives; no model call', async () => {
      const w = await world();
      const text = await addSms(w);
      say(w, fulfilledBy(`sms:${text}`, 'the warranty covers the retreatment'));
      expect(await run(w)).toMatchObject({ closed: 1, model_calls: 1 });
      await cc.refreshFulfillment(db, w.call.id);
      expect((await row(w.commitment.id)).status).toBe('fulfilled');
      const before = dispatchWithFallback.mock.calls.length;
      await addCustomerText(w, 'No one came');
      await cc.refreshFulfillment(db, w.call.id);
      expect((await row(w.commitment.id)).status).toBe('open');
      expect(dispatchWithFallback.mock.calls.length).toBe(before);
    });

    test('a customer text before the staff record changes nothing: one model call, closes, stays closed', async () => {
      const w = await world();
      await addSms(w, { direction: 'inbound', from_phone: w.phone, to_phone: OUR_NUMBER, message_type: null, status: 'received', metadata: null, message_body: 'Any news on the warranty?', created_at: later(5) });
      const text = await addSms(w, { created_at: later(30) });
      say(w, fulfilledBy(`sms:${text}`, 'the warranty covers the retreatment'));
      expect(await run(w)).toMatchObject({ closed: 1, model_calls: 1 });
      await cc.refreshFulfillment(db, w.call.id);
      expect((await row(w.commitment.id)).status).toBe('fulfilled');
    });

    test('a thread close stays closed over its own confirming text, and reopens on a newer contradiction', async () => {
      const w = await world({ kind: 'send_report' });
      const reply = await addCustomerText(w, 'Got the report, thanks!');
      say(w, threadSays(w, reply, 'Got the report'));
      expect(await run(w)).toMatchObject({ closed: 1 });
      await cc.refreshFulfillment(db, w.call.id);
      expect((await row(w.commitment.id)).status).toBe('fulfilled');
      await addSms(w, { direction: 'inbound', from_phone: w.phone, to_phone: OUR_NUMBER, message_type: null, status: 'received', metadata: null, message_body: 'Wait, it was the wrong report', created_at: new Date(Date.now() - 60 * 1000) });
      await cc.refreshFulfillment(db, w.call.id);
      expect((await row(w.commitment.id)).status).toBe('open');
    });
  });

  describe('a close whose witness a full thread page hides', () => {
    test('30 later staff texts that push the confirming text out of the page reopen it (they are human messages)', async () => {
      const w = await world({ kind: 'send_report' });
      const reply = await addCustomerText(w, 'Got the report, thanks!');
      say(w, (payload) => (payload.text.includes(THREAD_PROMPT)
        ? { ok: true, json: { verdict: 'completed', record_ref: `sms:${reply}`, quote: 'Got the report' } } : { ok: true, json: { verdict: 'open', record_ref: null, quote: null } }));
      expect(await run(w)).toMatchObject({ closed: 1 });
      for (let i = 0; i < 30; i += 1) await addSms(w, { message_body: `Follow-up note ${i}`, created_at: new Date(Date.now() - 2 * 60 * 60 * 1000 + i * 1000) });
      await cc.refreshFulfillment(db, w.call.id);
      expect((await row(w.commitment.id)).status).toBe('open');
    });
  });

  describe('the newest customer text is read directly', () => {
    test('30 later staff texts cannot hide a customer\'s "still not done"', async () => {
      const w = await world();
      const text = await addSms(w, { created_at: later(10) });
      await addSms(w, { direction: 'inbound', from_phone: w.phone, to_phone: OUR_NUMBER, message_type: null, status: 'received', metadata: null, message_body: 'Still not done', created_at: later(20) });
      for (let i = 0; i < 31; i += 1) await addSms(w, { message_body: `Staff note ${i}`, created_at: new Date(later(30).getTime() + i * 1000) });
      say(w, (payload) => (payload.text.includes(THREAD_PROMPT)
        ? { ok: true, json: { verdict: 'not_completed', record_ref: null, quote: null } } : fulfilledBy(`sms:${text}`, 'the warranty covers the retreatment')));
      expect(await run(w)).toMatchObject({ closed: 0 });
      expect((await row(w.commitment.id)).status).toBe('open');
    });
  });

  describe('a later human message of either side', () => {
    test('staff "sent" then staff "send failed, will resend": the close reopens with no model call, then is judged on the whole conversation', async () => {
      const w = await world({ kind: 'send_report' });
      const first = await addSms(w, { message_body: 'We sent the report out this morning.', created_at: later(10) });
      say(w, (payload) => (payload.text.includes(THREAD_PROMPT)
        ? { ok: true, json: { verdict: 'completed', record_ref: `sms:${first}`, quote: 'We sent the report' } } : { ok: true, json: { verdict: 'open', record_ref: null, quote: null } }));
      expect(await run(w)).toMatchObject({ closed: 1 });
      await cc.refreshFulfillment(db, w.call.id);
      expect((await row(w.commitment.id)).status).toBe('fulfilled');
      const before = dispatchWithFallback.mock.calls.length;
      await addSms(w, { message_body: 'The report send failed, I still need to resend it.', created_at: new Date(Date.now() - 60 * 1000) });
      await cc.refreshFulfillment(db, w.call.id);
      expect((await row(w.commitment.id)).status).toBe('open');
      expect(dispatchWithFallback.mock.calls.length).toBe(before);
      // The next run judges the whole conversation: the newest staff text says it is not done.
      say(w, { ok: true, json: { verdict: 'not_completed', record_ref: null, quote: null } });
      expect(await run(w)).toMatchObject({ closed: 0 });
      expect((await row(w.commitment.id)).status).toBe('open');
    });

    test('an automated reminder after the close does not reopen it', async () => {
      const w = await world();
      const text = await addSms(w);
      say(w, fulfilledBy(`sms:${text}`, 'the warranty covers the retreatment'));
      expect(await run(w)).toMatchObject({ closed: 1 });
      await addSms(w, { metadata: null, message_type: 'appointment_reminder', message_body: 'Reminder: your visit is tomorrow. Track: portal.example.invalid/l/abc', created_at: new Date(Date.now() - 60 * 1000) });
      await cc.refreshFulfillment(db, w.call.id);
      expect((await row(w.commitment.id)).status).toBe('fulfilled');
    });
  });

  describe('the later-text check', () => {
    const LATER_PROMPT = 'Decide whether any LATER text says otherwise';
    const askedLater = (w) => askedAll(w).filter(([, payload]) => payload.text.includes(LATER_PROMPT));
    // The record check finds the staff text, the thread check finds no confirmation, the later-text check answers `later`.
    const recordThreadLater = (w, textId, later) => say(w, (payload) => {
      if (payload.text.includes(LATER_PROMPT)) return typeof later === 'function' ? later(payload) : later;
      if (payload.text.includes(THREAD_PROMPT)) return { ok: true, json: { verdict: 'not_completed', record_ref: null, quote: null } };
      return fulfilledBy(`sms:${textId}`, 'the warranty covers the retreatment');
    });
    const laterSays = (verdict) => ({ ok: true, json: { verdict, record_ref: null } });

    test('staff "done", then the customer replies "Ok": the record closes it, and the proof says the later texts were checked', async () => {
      const w = await world();
      const text = await addSms(w);
      await addCustomerText(w, 'Ok');
      recordThreadLater(w, text, laterSays('not_contradicted'));
      expect(await run(w)).toMatchObject({ closed: 1 });
      const closed = await row(w.commitment.id);
      expect(closed.status).toBe('fulfilled');
      expect(closed.fulfillment).toMatchObject({ basis: 'ai_check', record_id: text, later_text_check: expect.any(String) });
      expect(askedLater(w)).toHaveLength(1);
      expect(askedLater(w)[0][1].text).toContain('"text":"Ok"');
      await cc.refreshFulfillment(db, w.call.id);
      expect((await row(w.commitment.id)).status).toBe('fulfilled');
    });

    test('staff "done", then "No one came": contradicted holds it, and unchanged texts are not asked again', async () => {
      const w = await world();
      const text = await addSms(w);
      await addCustomerText(w, 'No one came, still waiting');
      recordThreadLater(w, text, laterSays('contradicted'));
      expect(await run(w)).toMatchObject({ closed: 0 });
      const held = (await row(w.commitment.id)).contact_check.ai_close;
      expect(held.fulfillment_check).toMatchObject({ reason: 'contradicted_by_later_text', record_id: text });
      expect(held.later_text_check).toMatchObject({ verdict: 'contradicted' });
      const before = dispatchWithFallback.mock.calls.length;
      expect(await run(w)).toMatchObject({ closed: 0, model_calls: 0 });
      expect(dispatchWithFallback.mock.calls.length).toBe(before);
      expect((await row(w.commitment.id)).status).toBe('open');
    });

    test('unclear and a failed read hold it too', async () => {
      const unsure = await world();
      const unsureText = await addSms(unsure);
      await addCustomerText(unsure, 'Hmm');
      recordThreadLater(unsure, unsureText, laterSays('unclear'));
      const failing = await world();
      const failingText = await addSms(failing);
      await addCustomerText(failing, 'Ok');
      recordThreadLater(failing, failingText, { ok: false, reason: 'timeout' });
      expect(await run([unsure, failing])).toMatchObject({ closed: 0 });
      expect((await row(unsure.commitment.id)).status).toBe('open');
      expect((await row(failing.commitment.id)).contact_check.ai_close.later_text_check).toMatchObject({ verdict: 'unclear', reason: 'provider_failed' });
    });

    test('a later staff text with no words (a photo) keeps the hold, with no later-text model call', async () => {
      const w = await world();
      const text = await addSms(w);
      await addSms(w, { message_body: '', created_at: later(60) });
      recordThreadLater(w, text, laterSays('not_contradicted'));
      expect(await run(w)).toMatchObject({ closed: 0 });
      expect(askedLater(w)).toHaveLength(0);
      expect((await row(w.commitment.id)).contact_check.ai_close.later_text_check).toMatchObject({ verdict: 'unclear', reason: 'unread_later_message' });
    });

    test('a photo before the customer\'s "Ok" still holds it: every later message must be readable, not only the newest', async () => {
      const w = await world();
      const text = await addSms(w);
      await addSms(w, { message_body: '', created_at: later(40) });
      await addCustomerText(w, 'Ok');
      recordThreadLater(w, text, laterSays('not_contradicted'));
      expect(await run(w)).toMatchObject({ closed: 0 });
      expect(askedLater(w)).toHaveLength(0);
      expect((await row(w.commitment.id)).contact_check.ai_close.later_text_check).toMatchObject({ verdict: 'unclear', reason: 'unread_later_message' });
    });

    test('a later text too long to read whole holds it, even when it would end in a contradiction', async () => {
      const w = await world();
      const text = await addSms(w);
      await addCustomerText(w, `Thanks for the update. ${'Some details about the yard. '.repeat(80)}But nobody came yesterday.`);
      recordThreadLater(w, text, laterSays('not_contradicted'));
      expect(await run(w)).toMatchObject({ closed: 0 });
      expect(askedLater(w)).toHaveLength(0);
      expect((await row(w.commitment.id)).contact_check.ai_close.later_text_check).toMatchObject({ verdict: 'unclear', reason: 'long_later_text' });
    });

    test('a hold cached before the check existed (no record on it) is judged again once', async () => {
      const w = await world();
      const text = await addSms(w);
      await addCustomerText(w, 'Ok thanks');
      recordThreadLater(w, text, laterSays('contradicted'));
      expect(await run(w)).toMatchObject({ closed: 0 });
      expect(askedLater(w)).toHaveLength(1);
      // The shape a hold had before the check: no record_type, record_id or matched_at, and no later-text verdict.
      await db('call_commitments').where({ id: w.commitment.id }).update({ contact_check: db.raw(
        "contact_check #- '{ai_close,fulfillment_check,record_type}' #- '{ai_close,fulfillment_check,record_id}' #- '{ai_close,fulfillment_check,matched_at}' #- '{ai_close,later_text_check}'") });
      expect((await row(w.commitment.id)).contact_check.ai_close.fulfillment_check).toEqual(expect.not.objectContaining({ record_id: expect.anything() }));
      recordThreadLater(w, text, laterSays('not_contradicted'));
      expect(await run(w)).toMatchObject({ closed: 1 });
      expect(askedLater(w)).toHaveLength(2);
    });

    test('a newer customer text reopens such a close; the next run asks again and holds on a contradiction', async () => {
      const w = await world();
      const text = await addSms(w);
      await addCustomerText(w, 'Ok');
      recordThreadLater(w, text, (payload) => laterSays(payload.text.includes('still has bugs') ? 'contradicted' : 'not_contradicted'));
      expect(await run(w)).toMatchObject({ closed: 1 });
      await addSms(w, { direction: 'inbound', from_phone: w.phone, to_phone: OUR_NUMBER, message_type: null, status: 'received', metadata: null,
        message_body: 'The kitchen still has bugs', created_at: new Date(Date.now() - 60 * 1000) });
      await cc.refreshFulfillment(db, w.call.id);
      expect((await row(w.commitment.id)).status).toBe('open');
      expect(await run(w)).toMatchObject({ closed: 0 });
      expect((await row(w.commitment.id)).status).toBe('open');
      expect(askedLater(w)).toHaveLength(2);
    });
  });

  describe('cost', () => {
    test('an unchanged promise with unchanged evidence is never asked twice; a new record is asked again', async () => {
      const w = await world();
      await addSms(w);
      await run(w);
      await run(w);
      expect(asked(w)).toHaveLength(1);
      expect(askedThread(w)).toHaveLength(1);
      const stored = (await row(w.commitment.id)).contact_check.ai_close;
      expect(stored).toMatchObject({ version: close.VERSION, fulfillment_check: { verdict: 'open' } });
      await addSms(w, { message_body: 'One more thing about the warranty.', created_at: later(90) });
      await run(w);
      expect(asked(w)).toHaveLength(2);
    });

    test('a failed provider call is asked again only after the retry pause', async () => {
      const w = await world();
      await addSms(w);
      say(w, { ok: false });
      await run(w);
      await run(w);
      expect(asked(w)).toHaveLength(1);
      await run(w, { now: new Date(Date.now() + 2 * 60 * 60 * 1000) });
      expect(asked(w)).toHaveLength(2);
    });

    test('model calls are capped per run; the rest are deferred, oldest call first', async () => {
      const first = await world();
      const second = await world();
      await db('call_log').where({ id: first.call.id }).update({ created_at: new Date(Date.now() - 4 * DAY) });
      await addSms(first, { created_at: new Date(Date.now() - 4 * DAY + 20 * 60 * 1000) });
      await addSms(second);
      const result = await run([first, second], { maxModelCalls: 1 });
      expect(result).toMatchObject({ model_calls: 1, deferred: 1 });
      expect(asked(first)).toHaveLength(1);
      expect(asked(second)).toHaveLength(0);
    });

    test('a fulfilled verdict on an unclosable record type or non-UUID id is downgraded, cached, and never re-billed', async () => {
      const { loadThreadMessages, threadFingerprint } = require('../services/sms-commitment-thread-close');
      const w = await world();
      await addSms(w);
      const stubVerify = jest.fn(async () => ({ verdict: 'fulfilled', record_type: 'payment', record_id: randomUUID(), matched_at: later().toISOString(), quote: 'Payment received' }));
      const stubThread = jest.fn(async (conn, current, message, now) => {
        const { records } = await loadThreadMessages(conn, message, now);
        const { evidenceHash } = threadFingerprint(current, records);
        return { verdict: 'fulfilled', record_type: 'sms', record_id: 'not-a-uuid', matched_at: later(60).toISOString(), quote: 'Done', basis: 'thread_confirmation', witness: 'customer', evidence_hash: evidenceHash };
      });
      expect(await run(w, { verify: stubVerify, verifyThread: stubThread })).toMatchObject({ model_calls: 1, closed: 0, lost: 0 });
      const stored = (await row(w.commitment.id)).contact_check.ai_close;
      expect(stored.fulfillment_check).toMatchObject({ verdict: 'uncertain', reason: 'unsupported_record_type', retry_after: null, evidence_hash: expect.any(String) });
      expect(stored.thread_check).toMatchObject({ verdict: 'uncertain', reason: 'unsupported_record_type', retry_after: null, evidence_hash: expect.any(String) });
      expect((await row(w.commitment.id)).status).toBe('open');
      // Next pass runs the real verifySmsFulfillment + verifyThreadCompletion: both production cache checks hit with zero model calls.
      dispatchWithFallback.mockClear();
      expect(await run(w)).toMatchObject({ model_calls: 0, closed: 0, lost: 0 });
      expect(dispatchWithFallback).not.toHaveBeenCalled();
    });
  });

  describe('Reopen and the re-judge', () => {
    async function closedByText() {
      const w = await world();
      const text = await addSms(w);
      say(w, fulfilledBy(`sms:${text}`, 'the warranty covers the retreatment'));
      expect(await run(w)).toMatchObject({ closed: 1 });
      return { w, text };
    }

    test('staff Reopen puts it back; it is a human verdict, so the AI never closes it again', async () => {
      const { w } = await closedByText();
      await cc.applyHumanUpdate(db, w.commitment.id, { action: 'reopen', reviewedBy: 'tester' });
      expect(await row(w.commitment.id)).toMatchObject({ status: 'open', human_state: 'confirmed', fulfillment: null });
      const before = dispatchWithFallback.mock.calls.length;
      expect(await run(w)).toMatchObject({ candidates: 0, closed: 0 });
      expect(dispatchWithFallback.mock.calls.length).toBe(before);
      await cc.refreshFulfillment(db, w.call.id);
      expect((await row(w.commitment.id)).status).toBe('open');
    });

    test('the lapse scan\'s AI arm is a bounded recheck: closes not read for 12 hours, oldest first, capped', async () => {
      const { w } = await closedByText();
      const other = await closedByText();
      const now = new Date();
      expect(await close.listRecheckCallIds(db, { now })).not.toContain(w.call.id);
      const later13 = new Date(now.getTime() + 13 * 60 * 60 * 1000);
      expect(await close.listRecheckCallIds(db, { now: later13 })).toEqual(expect.arrayContaining([w.call.id, other.w.call.id]));
      expect(await cc.listLapsedEvidenceClosedCallIds(db)).not.toContain(w.call.id);
      // The cap holds, and a recheck stamps the close as read.
      expect((await close.listRecheckCallIds(db, { now: later13, limit: 1 }))).toHaveLength(1);
      await cc.refreshFulfillment(db, w.call.id);
      const stamped = (await row(w.commitment.id)).contact_check.ai_close.rechecked_at;
      expect(new Date(stamped).getTime()).toBeGreaterThan(now.getTime() - 1000);
      expect((await row(w.commitment.id)).status).toBe('fulfilled');
    });

    test('a refresh keeps the close while the cited record stands, with no model call', async () => {
      const { w } = await closedByText();
      const before = dispatchWithFallback.mock.calls.length;
      await cc.refreshFulfillment(db, w.call.id);
      expect((await row(w.commitment.id)).status).toBe('fulfilled');
      expect(dispatchWithFallback.mock.calls.length).toBe(before);
    });

    test('a refresh reopens it when the cited record is gone, or the call was relinked to another customer, or the promise was rewritten', async () => {
      const gone = await closedByText();
      await db('sms_log').where({ id: gone.text }).del();
      await cc.refreshFulfillment(db, gone.w.call.id);
      expect((await row(gone.w.commitment.id)).status).toBe('open');

      const relinked = await closedByText();
      const other = await world();
      await db('call_log').where({ id: relinked.w.call.id }).update({ customer_id: other.customerId });
      await cc.refreshFulfillment(db, relinked.w.call.id);
      expect((await row(relinked.w.commitment.id)).status).toBe('open');

      // A visit that kept a scheduling promise and was then cancelled no longer keeps it.
      const booked = await world({ kind: 'schedule_visit' });
      const visit = await addVisit(booked);
      await finishVisit(visit);
      say(booked, fulfilledBy(`visit:${visit}`, 'status completed'));
      expect(await run(booked)).toMatchObject({ closed: 1 });
      await cc.refreshFulfillment(db, booked.call.id);
      expect((await row(booked.commitment.id)).status).toBe('fulfilled');
      await db('scheduled_services').where({ id: visit }).update({ status: 'cancelled' });
      await cc.refreshFulfillment(db, booked.call.id);
      expect((await row(booked.commitment.id)).status).toBe('open');

      const rewritten = await closedByText();
      await db('call_commitments').where({ id: rewritten.w.commitment.id }).update({ description: `${rewritten.w.commitment.description} (changed)` });
      await cc.refreshFulfillment(db, rewritten.w.call.id);
      expect((await row(rewritten.w.commitment.id)).status).toBe('open');

      // A reprocess that only corrects due_type (deadline -> floor) changes which evidence counts.
      const retimed = await closedByText();
      const { due_type: dueType } = await row(retimed.w.commitment.id);
      await db('call_commitments').where({ id: retimed.w.commitment.id })
        .update({ due_type: dueType === 'floor' ? 'deadline' : 'floor' });
      await cc.refreshFulfillment(db, retimed.w.call.id);
      expect((await row(retimed.w.commitment.id)).status).toBe('open');
    });
  });

  describe('the Owed queue read', () => {
    test('runs one small background pass, one at a time', async () => {
      const w = await world();
      await addSms(w);
      const first = close.runInBackground({ conn: db, callIds: [w.call.id] });
      expect(first).toBeInstanceOf(Promise);
      expect(close.runInBackground({ conn: db, callIds: [w.call.id] })).toBeNull();
      await first;
      expect(asked(w)).toHaveLength(1);
      expect(close.runInBackground({ conn: db, callIds: [] })).toBeNull();
    });
  });
});
