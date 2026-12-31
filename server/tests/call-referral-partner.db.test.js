/**
 * Calls from a referral partner through PostgreSQL (owner 2026-12-30): filed as the partner's, never as a customer's,
 * and the client he names keeps their lead. The full pass runs for real; only the model's reply is made up. Synthetic
 * names and numbers only; every write is rolled back. Skips without DATABASE_URL.
 */
const SKIP = !process.env.DATABASE_URL;

jest.setTimeout(60000);
let mockConn;
jest.mock('../models/db', () => {
  const proxy = (...args) => mockConn(...args);
  proxy.raw = (...args) => mockConn.raw(...args);
  proxy.transaction = (...args) => mockConn.transaction(...args);
  ['fn', 'schema'].forEach((key) => Object.defineProperty(proxy, key, { get: () => mockConn[key] }));
  return proxy;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

// Read when feature-gates loads, so set before the requires below.
const GATES = ['GATE_CALL_HELD_VISIT', 'GATE_CALL_SCREEN_POP'];
const savedGates = GATES.map((name) => process.env[name]);
GATES.forEach((name) => { process.env[name] = 'true'; });
afterAll(() => GATES.forEach((name, i) => { if (savedGates[i] === undefined) delete process.env[name]; else process.env[name] = savedGates[i]; }));

const knex = require('knex');
const { randomUUID } = require('crypto');
const logger = require('../services/logger');
const partners = require('../services/call-referral-partner');
const processor = require('../services/call-recording-processor');
const { listHeldVisits } = require('../services/call-held-visits');
const { notifyInboundCallScreenPop } = require('../services/call-screen-pop');

const PARTNER = '+12395550141';
const CLIENT = '+12395550142';
const OFFICE = '+12395550100';
const LABEL = 'Jordan at Example Plumbing';

(SKIP ? describe.skip : describe)('calls from a referral partner (PostgreSQL)', () => {
  let database; let trx; let fetchSpy; let geminiKey;

  beforeAll(() => { database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 6 } }); });
  afterAll(() => database.destroy());
  beforeEach(async () => {
    trx = await database.transaction();
    mockConn = trx;
    geminiKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'fixture-only';
    logger.warn.mockClear();
  });
  afterEach(async () => {
    fetchSpy?.mockRestore();
    if (geminiKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = geminiKey;
    await trx.rollback();
  });

  const addPartner = (over = {}) => trx('referral_partners').insert({ business_name: 'Example Plumbing', contact_name: 'Jordan', trade: 'plumbing', phone: PARTNER, phone_e164: PARTNER, active: true, ...over });
  const addCustomer = async (over = {}) => {
    const id = randomUUID();
    await trx('customers').insert({ id, first_name: 'Morgan', last_name: 'Brooks', phone: '+12395550143', active: true, ...over });
    return id;
  };
  const addCall = async (over = {}) => {
    const row = {
      id: randomUUID(), twilio_call_sid: `CA${randomUUID().replace(/-/g, '')}`, direction: 'inbound', from_phone: PARTNER, to_phone: OFFICE,
      duration_seconds: 120, recording_duration_seconds: 120, transcription_provider: 'twilio_builtin', answered_by: 'human',
      transcription: 'Caller: Hi, it is Jordan. I have a client who needs a termite inspection.\nAgent: Sure, what is the name?', ...over,
    };
    await trx('call_log').insert(row);
    return row;
  };
  const heard = (over = {}) => ({
    first_name: 'Jordan', last_name: null, phone: PARTNER, requested_service: 'Termite Inspection', matched_service: 'Termite Inspection',
    is_lead: true, is_spam: false, is_voicemail: false, call_type: 'new_inquiry', call_summary: 'A client needs an inspection.', ...over,
  });
  const client = { first_name: 'Casey', last_name: 'Rivera', phone: CLIENT, relationship: 'client' };
  const run = async (call, extraction) => {
    const reply = { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(extraction) }] } }] };
    fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async () => new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } }));
    const result = await processor.processRecording(call.twilio_call_sid);
    const row = await trx('call_log').where({ id: call.id }).first();
    return { result, row, leads: await trx('leads').where({ twilio_call_sid: call.twilio_call_sid }) };
  };
  const customersOn = (phone) => trx('customers').where((q) => ['phone', 'secondary_phone', 'service_contact_phone', 'service_contact2_phone', 'service_contact3_phone'].forEach((col) => q.orWhere(col, phone)));

  test('the call links to nobody, and the lead is the client\'s, on the client\'s phone', async () => {
    await addPartner();
    const { result, row, leads } = await run(await addCall(), heard({ secondary_contacts: [client] }));
    expect(result.error).toBeUndefined();
    expect(row).toMatchObject({ processing_status: 'processed', customer_id: null });
    expect(leads).toHaveLength(1);
    expect(leads[0]).toMatchObject({ first_name: 'Casey', last_name: 'Rivera', phone: CLIENT, customer_id: null });
    expect(await customersOn(PARTNER)).toEqual([]);
    expect(row.metadata.ai_caller_relay).toMatchObject({ assistant: 'referral_partner', partner_name: LABEL });
  });

  test('no phone for the client: staff still get one lead, without the partner\'s number', async () => {
    await addPartner();
    const { leads } = await run(await addCall(), heard({ secondary_contacts: [{ ...client, phone: null }] }));
    expect(leads).toHaveLength(1);
    expect(leads[0]).toMatchObject({ first_name: 'Casey', phone: null, customer_id: null });
  });

  test('the client keeps their lead when the call was read as a vendor\'s and not a lead', async () => {
    await addPartner();
    const { leads } = await run(await addCall(), heard({ is_lead: false, call_type: 'other', secondary_contacts: [client] }));
    expect(leads).toEqual([expect.objectContaining({ first_name: 'Casey', phone: CLIENT })]);
  });

  test('a call that names no client makes no customer and no lead', async () => {
    await addPartner();
    const { row, leads } = await run(await addCall({ transcription: 'Caller: Hi, it is Jordan. Just returning your call.\nAgent: Thanks.' }),
      heard({ is_lead: false, call_type: 'other', requested_service: null, matched_service: null }));
    expect(row).toMatchObject({ processing_status: 'processed', customer_id: null });
    expect(leads).toEqual([]);
    expect(await customersOn(PARTNER)).toEqual([]);
  });

  test('a voicemail from a partner leaves staff one lead, never on the partner\'s number', async () => {
    await addPartner();
    const { row, leads } = await run(await addCall({ answered_by: 'voicemail', call_outcome: 'voicemail' }), heard({ is_voicemail: true, call_type: 'voicemail', secondary_contacts: [client] }));
    expect(row.customer_id).toBeNull();
    expect(leads).toEqual([expect.objectContaining({ first_name: 'Casey', phone: CLIENT, customer_id: null })]);
  });

  test('a voicemail that names a client but no service still leaves staff the lead', async () => {
    await addPartner();
    const { leads } = await run(await addCall({ answered_by: 'voicemail', call_outcome: 'voicemail' }), heard({ is_voicemail: true, is_lead: false, call_type: 'voicemail', requested_service: null, matched_service: null, secondary_contacts: [client] }));
    expect(leads).toEqual([expect.objectContaining({ first_name: 'Casey', phone: CLIENT })]);
  });

  test('a client left with only an email, and no service, still leaves staff the lead', async () => {
    await addPartner();
    const { leads } = await run(await addCall(), heard({ is_lead: false, call_type: 'other', requested_service: null, matched_service: null, secondary_contacts: [{ first_name: 'Casey', last_name: 'Rivera', email: 'casey@example.com' }] }));
    expect(leads).toEqual([expect.objectContaining({ first_name: 'Casey', email: 'casey@example.com', phone: null })]);
  });

  test('a finished talk with the partner does not count as reaching the client', async () => {
    await addPartner();
    const { leads } = await run(await addCall({ status: 'completed' }), heard({ secondary_contacts: [client] }));
    expect(leads).toEqual([expect.objectContaining({ first_name: 'Casey', status: 'new', response_time_minutes: null })]);
  });

  test('a client who wants quarterly service gets the same lead whether or not the call was first read as one', async () => {
    await addPartner();
    const service = async (is_lead) => {
      const call = await addCall({ transcription: 'Caller: It is Jordan. My client Casey Rivera wants quarterly pest control at the house.\nAgent: Quarterly pest control, sure.' });
      const { leads } = await run(call, heard({ is_lead, call_type: is_lead ? 'new_inquiry' : 'other', requested_service: 'Quarterly pest control', matched_service: 'One-Time Pest Control', secondary_contacts: [client] }));
      return leads[0].service_interest;
    };
    const asLead = await service(true);
    expect(asLead).toMatch(/quarterly/i);
    await trx('leads').where({ phone: CLIENT }).del();
    expect(await service(false)).toBe(asLead);
  });

  test('staff are not asked to confirm the partner as his client\'s contact', async () => {
    await addPartner();
    const customer = await addCustomer();
    const call = await addCall({ metadata: JSON.stringify({ customer_link_override: { customer_id: customer, by: 'admin-1' } }), customer_id: customer });
    await run(call, heard({ secondary_contacts: [{ first_name: 'Jordan', phone: PARTNER, relationship: 'plumber' }] }));
    const cards = await trx('triage_items').where({ call_log_id: call.id });
    expect(cards.filter((card) => card.reason_code === 'secondary_contact_captured' || card.reason_code === 'caller_phone_not_on_file')).toEqual([]);
  });

  test('a voicemail for a client already on file is kept for staff', async () => {
    await addPartner();
    await addCustomer({ first_name: 'Casey', last_name: 'Rivera', phone: CLIENT });
    const { leads } = await run(await addCall({ answered_by: 'voicemail', call_outcome: 'voicemail' }), heard({ first_name: 'Casey', last_name: 'Rivera', phone: CLIENT, is_voicemail: true, call_type: 'voicemail', secondary_contacts: [client] }));
    expect(leads).toEqual([expect.objectContaining({ first_name: 'Casey', phone: CLIENT })]);
  });

  test('what the phone assistant takes down is one lead without the partner on it, and becomes the client\'s', async () => {
    const { createLeadFromExtraction } = require('../services/lead-from-extraction');
    await addPartner();
    const call = await addCall();
    const take = (said) => createLeadFromExtraction(said, { phone: PARTNER, aniPhone: PARTNER, aniVerified: true, callSid: call.twilio_call_sid, toPhone: OFFICE });
    const first = await take({ first_name: 'Jorden', email: 'partner@example.com', requested_service: 'Termite Inspection' });
    expect((await take({ first_name: 'Jordan', requested_service: 'Termite Inspection' })).leadId).toBe(first.leadId);
    const taken = await trx('leads').where({ id: first.leadId }).first();
    expect([taken.phone, taken.first_name, taken.last_name, taken.email].filter(Boolean)).toEqual([]);
    expect(taken.transcript_summary).toContain('partner@example.com');
    await trx('call_log').where({ id: call.id }).update({ metadata: JSON.stringify({ relay_lead_id: first.leadId }) });
    const { leads } = await run({ ...call }, heard({ secondary_contacts: [client] }));
    expect(leads).toEqual([expect.objectContaining({ id: first.leadId, first_name: 'Casey', phone: CLIENT })]);
  });

  test('the phone assistant does not take him for the customer he is saved as a contact on', async () => {
    const { findUniqueCustomerByAni } = require('../services/voice-agent/relay-context');
    const customer = await addCustomer({ service_contact_phone: PARTNER });
    expect(await findUniqueCustomerByAni(PARTNER)).toMatchObject({ id: customer, tier: 'redacted' });
    await addPartner();
    expect(await findUniqueCustomerByAni(PARTNER)).toBeNull();
    await trx('customers').where({ id: customer }).update({ phone: PARTNER });
    expect(await findUniqueCustomerByAni(PARTNER)).toMatchObject({ id: customer, tier: 'full' });
  });

  test('someone else who gives his number to call back is filed under their own line', async () => {
    await addPartner();
    const own = '+19415550186'; // not a digit or two off his, which alone would keep the calling line
    await addCustomer({ service_contact_phone: PARTNER });
    const { row, leads } = await run(await addCall({ from_phone: own }), heard({ first_name: 'Casey', last_name: 'Rivera' }));
    expect(await trx('customers').where({ phone: PARTNER })).toEqual([]);
    expect(await trx('customers').where({ id: row.customer_id }).first('first_name', 'phone')).toEqual({ first_name: 'Casey', phone: own });
    expect(leads.map((lead) => lead.phone)).toEqual([own]);
  });

  test('the phone assistant files someone else who gives his number under their own line too', async () => {
    const { createLeadFromExtraction } = require('../services/lead-from-extraction');
    await addPartner();
    const { leadId } = await createLeadFromExtraction({ first_name: 'Casey' }, { phone: PARTNER, aniPhone: CLIENT, aniVerified: true, callSid: `CA${randomUUID()}`.slice(0, 34), toPhone: OFFICE });
    expect(await trx('leads').where({ id: leadId }).first('first_name', 'phone')).toEqual({ first_name: 'Casey', phone: CLIENT });
  });

  test('a callback number he gives is a detail on his lead, not whose lead it is', async () => {
    const { createLeadFromExtraction } = require('../services/lead-from-extraction');
    await addPartner();
    const call = await addCall();
    const [theirs] = await trx('leads').insert({ first_name: 'Casey', phone: CLIENT, status: 'new' }).returning('id');
    const { leadId } = await createLeadFromExtraction({ first_name: 'Jordan' }, { phone: CLIENT, aniPhone: PARTNER, aniVerified: true, callSid: call.twilio_call_sid, toPhone: OFFICE });
    expect(leadId).not.toBe(theirs.id);
    const lead = await trx('leads').where({ id: leadId }).first();
    expect([lead.phone, lead.first_name || null]).toEqual([null, null]);
    expect(lead.transcript_summary).toContain(CLIENT);
  });

  test('two captures at once on his call make one lead', async () => {
    const { createLeadFromExtraction } = require('../services/lead-from-extraction');
    // Two real connections, so these rows are committed and removed again below.
    mockConn = database;
    const own = '+12395550147';
    const callSid = `CA${randomUUID().replace(/-/g, '')}`;
    const [partner] = await database('referral_partners').insert({ business_name: 'Example Plumbing', contact_name: 'Jordan', trade: 'plumbing', phone: own, phone_e164: own, active: true }).returning('id');
    try {
      const take = () => createLeadFromExtraction({ requested_service: 'Termite Inspection' }, { phone: own, callSid, toPhone: OFFICE });
      const [one, two] = await Promise.all([take(), take()]);
      expect(one.leadId).toBeTruthy();
      expect(two.leadId).toBe(one.leadId);
      expect(await database('leads').where({ twilio_call_sid: callSid })).toHaveLength(1);
    } finally {
      const made = database('leads').where({ twilio_call_sid: callSid }).select('id');
      await database('lead_activities').whereIn('lead_id', made).del();
      await database('leads').where({ twilio_call_sid: callSid }).del();
      await database('referral_partners').where({ id: partner.id }).del();
    }
  });

  test('a cleanup that fails says so without the number', async () => {
    await addPartner();
    const call = await addCall({ processing_token: randomUUID() });
    const down = Object.assign((table) => { if (table === 'leads') throw Object.assign(new Error(`bad ${PARTNER}`), { code: '57014' }); return trx(table); }, { raw: (...args) => trx.raw(...args) });
    await expect(partners.partnerOnPass(down, { call, procToken: call.processing_token, customerLinkOverride: null })).rejects.toThrow(/^partner call step failed \(57014\)$/);
  });

  test('a form callback\'s recording leaves the customer for the partner\'s messages, not the staff phone\'s', async () => {
    const { syncVoiceMessageForCall } = require('../services/conversations');
    await addPartner();
    const procToken = randomUUID();
    const call = await addCall({ direction: 'outbound', from_phone: OFFICE, to_phone: '+12395550149', customer_id: await addCustomer(), processing_token: procToken, metadata: JSON.stringify({ type: 'lead_auto_bridge', leadPhone: PARTNER }) });
    await syncVoiceMessageForCall(call.twilio_call_sid);
    await partners.partnerOnPass(trx, { call: { ...call }, procToken, customerLinkOverride: null });
    const thread = await trx('messages as m').join('conversations as c', 'c.id', 'm.conversation_id').where('m.twilio_sid', call.twilio_call_sid).first('c.customer_id', 'c.contact_phone');
    expect(thread).toEqual({ customer_id: null, contact_phone: PARTNER });
  });

  test('what the phone assistant could not save is logged without what he said', async () => {
    const { createLeadFromExtraction } = require('../services/lead-from-extraction');
    await addPartner();
    const down = Object.assign((table) => { if (table === 'leads') throw Object.assign(new Error(`insert ${CLIENT}`), { code: '57014' }); return trx(table); }, { raw: (...args) => trx.raw(...args), transaction: (fn) => trx.transaction(fn) });
    mockConn = Object.assign(down, { transaction: (fn) => fn(down) });
    await expect(createLeadFromExtraction({}, { phone: CLIENT, aniPhone: PARTNER, aniVerified: true, callSid: 'CA_down', toPhone: OFFICE })).rejects.toThrow(/^partner call step failed \(57014\)$/);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(CLIENT);
  });

  test('a call placed to a partner loses the customer it was dialed from, and keeps the client\'s lead', async () => {
    await addPartner();
    const customer = await addCustomer();
    const { row, leads } = await run(await addCall({ direction: 'outbound', from_phone: OFFICE, to_phone: PARTNER, customer_id: customer }), heard({ secondary_contacts: [client] }));
    expect(row.customer_id).toBeNull();
    expect(leads).toEqual([expect.objectContaining({ first_name: 'Casey', phone: CLIENT })]);
  });

  test('the recording leaves that customer\'s messages with the link', async () => {
    const customer = await addCustomer();
    const call = await addCall({ direction: 'outbound', from_phone: OFFICE, to_phone: PARTNER, customer_id: customer });
    const { syncVoiceMessageForCall } = require('../services/conversations');
    const threadOwner = async () => (await trx('messages as m').join('conversations as c', 'c.id', 'm.conversation_id').where('m.twilio_sid', call.twilio_call_sid).first('c.customer_id')).customer_id;
    await syncVoiceMessageForCall(call.twilio_call_sid);
    expect(await threadOwner()).toBe(customer);
    await addPartner();
    await run(call, heard({ secondary_contacts: [client] }));
    expect(await threadOwner()).toBeNull();
  });

  test('a second pass leaves a lead made on the partner\'s number as it is, and keeps one lead for the client', async () => {
    const call = await addCall();
    const [own] = await trx('leads').insert({ first_name: 'Dana', email: 'dana@example.com', phone: PARTNER, twilio_call_sid: call.twilio_call_sid, status: 'new' }).returning('id');
    await addPartner();
    await run(call, heard({ secondary_contacts: [client] }));
    await trx('call_log').where({ id: call.id }).update({ processing_status: null });
    const { result, leads } = await run(call, heard({ secondary_contacts: [client] }));
    expect(result).toMatchObject({ success: true });
    expect(leads).toEqual([expect.objectContaining({ first_name: 'Casey', phone: CLIENT })]);
    expect(await trx('leads').where({ id: own.id }).first()).toMatchObject({ first_name: 'Dana', email: 'dana@example.com', phone: PARTNER, status: 'new' });
    const row = await trx('call_log').where({ id: call.id }).first();
    const related = await require('../services/call-log-analytics').loadRelatedLeads(trx, [row]);
    expect(related.get(call.id)).toMatchObject({ first_name: 'Casey' });
  });

  test('the summary leaves that customer\'s timeline with the link, unless the office wrote on it', async () => {
    await addPartner();
    const customer = await addCustomer();
    const timeline = async (body) => {
      const call = await addCall({ customer_id: customer, call_summary: 'A client needs an inspection.' });
      await trx('customer_interactions').insert({ customer_id: customer, interaction_type: 'call', body, metadata: JSON.stringify({ call_log_id: call.id }) });
      await run(call, heard({ secondary_contacts: [client] }));
      return trx('customer_interactions').whereRaw("metadata ->> 'call_log_id' = ?", [call.id]).pluck('body');
    };
    expect(await timeline('A client needs an inspection.')).toEqual([]);
    expect(await timeline('Asked for a morning.')).toEqual(['Asked for a morning.']);
  });

  test('a form callback is a partner\'s by the number it was for, not the staff phone it rang first', async () => {
    await addPartner();
    const call = { id: 'c1', direction: 'outbound', source: 'lead-webhook-auto-bridge', from_phone: OFFICE, to_phone: '+12395550149', metadata: JSON.stringify({ type: 'lead_auto_bridge', leadPhone: PARTNER }) };
    expect(await partners.partnerOnCall(call, trx)).toMatchObject({ contact_name: 'Jordan' });
    expect([...(await partners.partnersOnCalls([call], trx)).keys()]).toEqual(['c1']);
  });

  test.each(['2395550141', '(239) 555-0141', PARTNER])('a lead the phone assistant made on the partner\'s number (%s) gives the call up to the client', async (phone) => {
    const [own] = await trx('leads').insert({ first_name: 'Jordan', phone, status: 'new' }).returning('id');
    const call = await addCall({ metadata: JSON.stringify({ relay_lead_id: own.id }) });
    await addPartner();
    const { leads, row } = await run(call, heard({ secondary_contacts: [client] }));
    expect(leads).toEqual([expect.objectContaining({ first_name: 'Casey', phone: CLIENT })]);
    const related = await require('../services/call-log-analytics').loadRelatedLeads(trx, [row]);
    expect(related.get(call.id)).toMatchObject({ first_name: 'Casey' });
    expect(await trx('leads').where({ id: own.id }).first()).toMatchObject({ first_name: 'Jordan', phone });
  });

  test('a client with only an email is not matched to a lead on the partner\'s number', async () => {
    const [older] = await trx('leads').insert({ first_name: 'Casey', last_name: 'Rivera', email: 'casey@example.com', phone: PARTNER, status: 'new' }).returning('id');
    const call = await addCall();
    await addPartner();
    const { leads } = await run(call, heard({ address_line1: '100 Example St', secondary_contacts: [{ first_name: 'Casey', last_name: 'Rivera', email: 'casey@example.com' }] }));
    expect(leads).toHaveLength(1);
    expect(leads[0].id).not.toBe(older.id);
  });

  test('a second pass does not go back to the partner\'s own older lead', async () => {
    const [older] = await trx('leads').insert({ first_name: 'Jordan', phone: PARTNER, status: 'new' }).returning('id');
    const call = await addCall({ metadata: JSON.stringify({ lead_id: older.id, lead_link_via: 'phone' }) });
    await addPartner();
    const { leads } = await run(call, heard({ secondary_contacts: [client] }));
    expect(leads).toEqual([expect.objectContaining({ first_name: 'Casey', phone: CLIENT })]);
    expect(await trx('leads').where({ id: older.id }).first()).toMatchObject({ first_name: 'Jordan', phone: PARTNER });
  });

  test('no automatic text goes to a partner after a missed call; the same number was free before he was one', async () => {
    const { autoTextHoldReason } = require('../services/messaging/auto-text-holds');
    const call = await addCall({ answered_by: 'missed', transcription: null });
    const reason = () => autoTextHoldReason(PARTNER, { originCallId: call.id, dbi: trx });
    expect(await reason()).toBeNull();
    await addPartner();
    expect(await reason()).toBe('referral_partner');
    const down = Object.assign((table) => { if (table === 'referral_partners') throw new Error('down'); return trx(table); }, { raw: (...args) => trx.raw(...args) });
    await expect(autoTextHoldReason(PARTNER, { originCallId: call.id, dbi: down })).rejects.toThrow('partner call step failed');
  });

  test('a number that only sits in a customer\'s contact slot does not link the call', async () => {
    await addPartner();
    await addCustomer({ service_contact_phone: PARTNER, service_contact_name: 'Jordan' });
    const { row } = await run(await addCall(), heard({ secondary_contacts: [client] }));
    expect(row.customer_id).toBeNull();
    expect(await processor.findCustomerForCallContact(PARTNER, { first_name: 'Morgan' }, { db: trx })).toBeNull();
  });

  test.each(['phone', 'secondary_phone'])('a partner who is a customer by his own %s still links', async (col) => {
    await addPartner();
    const customer = await addCustomer({ first_name: 'Jordan', last_name: 'Example', [col]: PARTNER });
    expect(await partners.partnerForPhone(PARTNER, trx)).toBeNull();
    const { row } = await run(await addCall({ customer_id: customer }), heard({ last_name: 'Example' }));
    expect(row.customer_id).toBe(customer);
  });

  test('the operator\'s link wins, and the partner\'s number is not saved on that customer', async () => {
    await addPartner();
    const customer = await addCustomer();
    const metadata = JSON.stringify({ customer_link_override: { customer_id: customer, by: 'admin-1' } });
    const { row } = await run(await addCall({ customer_id: customer, metadata }), heard({ secondary_contacts: [{ ...client, first_name: 'Jordan', last_name: null, phone: PARTNER }] }));
    expect(row.customer_id).toBe(customer);
    expect(row.metadata.ai_caller_relay).toBeUndefined();
    expect(await customersOn(PARTNER)).toEqual([]);
  });

  test('an inactive partner is any other caller', async () => {
    await addPartner({ active: false });
    const call = await addCall();
    expect(await partners.partnerOnCall(call, trx)).toBeNull();
    const { row } = await run(call, heard({ last_name: 'Example' }));
    expect(row.metadata.ai_caller_relay).toBeUndefined();
    expect(row.customer_id || (await trx('leads').where({ twilio_call_sid: call.twilio_call_sid }).first())?.phone).toBeTruthy();
  });

  test('a failed lookup is any other call, and is logged without the number', async () => {
    const broken = () => { throw Object.assign(new Error(`bad ${PARTNER}`), { code: '42P01' }); };
    expect(await partners.partnerForPhone(PARTNER, broken)).toBeNull();
    expect((await partners.partnersOnCalls([{ id: 'a', direction: 'inbound', from_phone: PARTNER }], broken)).size).toBe(0);
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('5550141');
  });

  test('a failed client lookup leaves out the partner\'s call and keeps the others', async () => {
    await addPartner();
    const other = await addCall({ from_phone: '+12395550147' });
    const calls = [await addCall(), other];
    const broken = Object.assign((table) => { if (table === 'call_log') throw new Error('down'); return trx(table); }, { raw: (...args) => trx.raw(...args) });
    expect(await partners.asClientCalls(calls, broken)).toEqual([other]);
  });

  describe('the Unbooked card on Schedule', () => {
    const NOW = new Date('2027-01-11T15:00:00Z');
    const held = async (call) => (await listHeldVisits('2027-01-12', { now: NOW })).filter((row) => row.call_log_id === call.id);
    const agreed = {
      created_at: new Date('2027-01-11T14:00:00Z'), processing_status: 'processed', v2_extraction_status: 'valid',
      ai_extraction_enriched: JSON.stringify({
        caller: { name_full: 'Jordan', first_name: 'Jordan' },
        property: { service_address: { street_line_1: '12 Test Lane', city: 'Bradenton', postal_code: '34205' } },
        service_request: { specific_service_name: 'Termite Inspection' },
        scheduling: { status: 'confirmed', confirmed_start_at: '2027-01-12T11:00:00-05:00' },
      }),
    };

    test('is never in the partner\'s name', async () => {
      const call = await addCall(agreed);
      expect(await held(call)).toHaveLength(1); // today's card, before he is a partner
      await addPartner();
      expect(await held(call)).toEqual([]);
    });

    test('is in the client\'s name and phone when the call made their lead', async () => {
      await addPartner();
      const call = await addCall(agreed);
      await trx('leads').insert({ first_name: 'Casey', last_name: 'Rivera', phone: CLIENT, twilio_call_sid: call.twilio_call_sid, status: 'new' });
      expect(await held(call)).toEqual([expect.objectContaining({ caller_name: 'Casey Rivera', phone: CLIENT, payer: null })]);
    });

    test('is in the client\'s name with no number when he left none', async () => {
      await addPartner();
      const call = await addCall(agreed);
      await trx('leads').insert({ first_name: 'Casey', last_name: 'Rivera', email: 'casey@example.com', twilio_call_sid: call.twilio_call_sid, status: 'new' });
      const [card] = await held(call);
      expect(card).toMatchObject({ caller_name: 'Casey Rivera' });
      expect(card.phone || null).toBeNull();
    });

    test('is in the client\'s last name when that is all he gave', async () => {
      await addPartner();
      const call = await addCall(agreed);
      await trx('leads').insert({ last_name: 'Rivera', phone: CLIENT, twilio_call_sid: call.twilio_call_sid, status: 'new' });
      expect(await held(call)).toEqual([expect.objectContaining({ caller_name: 'Rivera' })]);
    });

    test('goes away once the client is booked by hand, and a visit for somebody with the partner\'s name does not clear it', async () => {
      await addPartner({ contact_name: 'Jordan Example' });
      const call = await addCall({ ...agreed, ai_extraction_enriched: agreed.ai_extraction_enriched.replace('"first_name":"Jordan"', '"first_name":"Jordan","last_name":"Example"') });
      await trx('leads').insert({ first_name: 'Casey', last_name: 'Rivera', phone: CLIENT, twilio_call_sid: call.twilio_call_sid, status: 'new' });
      const book = async (person) => trx('scheduled_services').insert({ customer_id: await addCustomer(person), scheduled_date: '2027-01-12', window_start: '11:00:00', service_type: 'Termite Inspection', status: 'pending', created_at: new Date('2027-01-11T14:30:00Z') });
      await book({ first_name: 'Jordan', last_name: 'Example' });
      expect(await held(call)).toHaveLength(1);
      await book({ first_name: 'Casey', last_name: 'Rivera', phone: CLIENT });
      expect(await held(call)).toEqual([]);
    });

    test('is not drawn from a lead the office took off the call', async () => {
      await addPartner();
      const call = await addCall({ ...agreed, metadata: JSON.stringify({ customer_link_override: { customer_id: null, by: 'admin-1' } }) });
      await trx('leads').insert({ first_name: 'Casey', last_name: 'Rivera', phone: CLIENT, twilio_call_sid: call.twilio_call_sid, status: 'new' });
      expect(await held(call)).toEqual([]);
    });

    test('is not drawn from an old lead on the partner\'s own number', async () => {
      await addPartner();
      const call = await addCall(agreed);
      await trx('leads').insert({ first_name: 'Jordan', phone: PARTNER, twilio_call_sid: call.twilio_call_sid, status: 'new' });
      expect(await held(call)).toEqual([]);
    });

    test('is the customer the office linked, even one with no phone on file', async () => {
      await addPartner();
      const call = await addCall({ ...agreed, customer_id: await addCustomer({ phone: '' }) });
      expect(await held(call)).toEqual([expect.objectContaining({ caller_name: 'Morgan Brooks', phone: null })]);
    });
  });

  test('the pop-up and its push name him while the phone rings', async () => {
    await addPartner();
    const call = await addCall({ created_at: new Date() });
    const [io, push] = [{ emit: jest.fn(), to() { return this; } }, { sendToAdmins: jest.fn(async () => ({})) }];
    expect(await notifyInboundCallScreenPop({ callSid: call.twilio_call_sid, stage: 'ring', db: trx, io, push })).toMatchObject({ caller_type: 'partner', pushed: true });
    expect(io.emit.mock.calls[0][1]).toMatchObject({ caller_name: LABEL, customer_id: null, lead_id: null });
    expect(push.sendToAdmins.mock.calls[0][0].title).toBe(`Incoming call: ${LABEL}`);
  });

  test('his name is spoken to staff when they pick up; anyone else is still only a number', async () => {
    const { ringingCallerName } = require('../routes/twilio-voice-webhook')._test;
    expect(await ringingCallerName(null, PARTNER)).toBeNull();
    await addPartner();
    expect(await ringingCallerName(null, PARTNER)).toBe(LABEL);
  });
});
