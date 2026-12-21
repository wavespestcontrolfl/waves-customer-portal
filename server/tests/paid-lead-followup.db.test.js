// Synthetic rows only. Run on a migrated test Postgres database, rolling every test back.
const { randomUUID } = require('node:crypto');
const SKIP = !process.env.DATABASE_URL;
const run = SKIP ? describe.skip : describe;
const { gates } = require('../config/feature-gates');

const date = '2024-01-12';
const at = minutes => new Date(Date.parse(date + 'T15:00:00Z') + minutes * 60000);
const sid = () => 'CA' + randomUUID().replace(/-/g, '');
const campaign = 'Fixture search';
const now = at(60);

run('paid lead follow-up', () => {
  const prior = gates.callCommitments;
  let db, adResults, paidCallbacks, buildAdvisorPriorities;
  let trx, campaignId, customerId, leadId, n;
  const callIds = new Set();
  const ownCalls = rows => rows.filter(r => callIds.has(r.callId));
  beforeAll(() => {
    db = require('../models/db');
    ({ adResults } = require('../services/ads/ad-results'));
    ({ paidCallbacks } = require('../services/ads/paid-callbacks'));
    ({ buildAdvisorPriorities } = require('../services/advisor-priorities'));
    require('../services/call-commitments');
    require('../services/lead-reach-stats');
  }, 30000);
  beforeEach(async () => {
    gates.callCommitments = true;
    callIds.clear();
    trx = await db.transaction();
    campaignId = randomUUID();
    customerId = randomUUID();
    leadId = randomUUID();
    n = 0;
    await trx('ad_campaigns').insert({ id: campaignId, platform: 'google_ads', campaign_name: campaign });
    await trx('customers').insert({ id: customerId, first_name: 'Fixture', phone: '+19415550100' });
  });
  afterEach(async () => {
    gates.callCommitments = prior;
    await trx.rollback();
  });
  afterAll(async () => { await db.destroy(); });

  async function paidLead(id = leadId, extra = {}, attribution = {}) {
    const phone = '+194155501' + String(n++).padStart(2, '0');
    await trx('leads').insert({ id, phone, first_contact_at: at(0), status: 'new', customer_id: customerId, ...extra });
    await trx('ad_service_attribution').insert({
      lead_id: id, customer_id: customerId, lead_date: date, campaign_id: campaignId,
      lead_source: 'google_ads', funnel_stage: 'lead', ...attribution,
    });
    return phone;
  }
  async function callback(call = {}, promise = {}) {
    const id = randomUUID();
    callIds.add(id);
    await trx('call_log').insert({
      id, twilio_call_sid: sid(), customer_id: customerId, direction: 'inbound', status: 'completed',
      from_phone: '+19415550100', to_phone: '+19415550109', created_at: at(5), processing_status: 'processed', ...call,
    });
    await trx('call_commitments').insert({
      commitment_key: randomUUID(), call_log_id: id, party: 'waves', kind: 'callback',
      status: 'open', description: 'Fixture only', due_at: at(30), ...promise,
    });
    return id;
  }

  test('an open promise stays visible past the reporting period, while snoozed, stale, quiet and handled work drops out', async () => {
    const twilio = sid();
    await paidLead(leadId, { twilio_call_sid: twilio });
    const callId = await callback({ twilio_call_sid: twilio }, { due_at: at(10) });
    const possible = await callback();
    await callback({}, { status: 'fulfilled' });
    await callback({}, { human_state: 'dismissed' });
    await callback({}, { party: 'customer' });
    await callback({}, { due_at: now });
    await callback({}, { snoozed_until: at(90) });
    await callback({ disposition: 'vendor_logged' });
    const stale = await callback({}, { source: 'ai', last_seen_generation: 1 });
    await trx('call_commitments').insert({
      call_log_id: stale, party: 'waves', kind: 'send_estimate', commitment_key: randomUUID(),
      description: 'Later pass', last_seen_generation: 2,
    });
    const expected = [{ campaign, callId, dueAt: at(10), possible: false },
      { campaign, callId: possible, dueAt: at(30), possible: true }];
    expect(ownCalls(await paidCallbacks(trx, now))).toEqual(expected);
    expect(ownCalls((await buildAdvisorPriorities({ conn: trx, now })).paidCallbacks)).toEqual(expected);
    await trx('call_commitments').where({ call_log_id: callId }).update({ status: 'fulfilled' });
    expect(ownCalls(await paidCallbacks(trx, now))).toEqual(expected.slice(1));
    expect(ownCalls(await paidCallbacks(trx, at(100000))).map(r => r.dueAt)).toEqual([at(30), now, at(90)]);
  });

  test('only the newest prior lead qualifies by customer, and a direct call or settled stamp takes precedence', async () => {
    await paidLead();
    await callback({ created_at: at(-10) });
    await callback({ created_at: at(16 * 1440) });
    const organic = randomUUID();
    const organicSid = sid();
    await trx('leads').insert({ id: organic, twilio_call_sid: organicSid, customer_id: customerId, first_contact_at: at(2) });
    await callback();
    await callback({ metadata: { lead_id: organic } });
    await callback({ metadata: { lead_id: 'malformed' } });
    await callback({ twilio_call_sid: organicSid });
    await callback({ metadata: { lead_id: leadId }, processing_status: 'processing' });
    const stamped = await callback({ metadata: { relay_lead_id: leadId } });
    const direct = await callback({}, { due_at: at(40) });
    await trx('ad_service_attribution').insert({
      source_call_id: direct, lead_date: date, lead_source: 'google_ads', customer_id: customerId,
    });
    expect(ownCalls(await paidCallbacks(trx, now))).toEqual([
      { campaign, callId: stamped, dueAt: at(30), possible: false },
      { campaign: 'google ads', callId: direct, dueAt: at(40), possible: false },
    ]);
    await trx('customers').where({ id: customerId }).update({ first_name: 'Shakedown', last_name: 'Test' });
    expect(ownCalls(await paidCallbacks(trx, now))).toEqual([]);
  });

  test('a failed callback read leaves the other dashboard sources intact and has no empty success state', async () => {
    await paidLead();
    const conn = table => {
      if (table === 'call_commitments as cc') throw new Error('fixture outage');
      return trx(table);
    };
    const loadAdResults = () => adResults({ conn: trx, since: date, until: date });
    const result = await buildAdvisorPriorities({ conn, now, loadAdResults });
    expect(result.paidCallbacks).toBeNull();
    expect(result.ppcSummary).toMatchObject({ leads: 1 });
    gates.callCommitments = false;
    expect(await paidCallbacks(conn, now)).toEqual([]);
  });

  test('campaign totals keep net collections and bookings beside the same first staff contact buckets as Leads', async () => {
    const fast = await paidLead(leadId, {}, { funnel_stage: 'booked' });
    const slow = await paidLead(randomUUID(), { customer_id: null });
    const autoOnly = await paidLead(randomUUID(), { customer_id: null });
    await paidLead(randomUUID(), { status: 'disqualified', customer_id: null });
    await trx('sms_log').insert([[fast, 15], [slow, 16], [autoOnly, 1]].map(([phone, minutes]) => ({
      from_phone: '+19415550109', direction: 'outbound', to_phone: phone, created_at: at(minutes),
      status: 'delivered', metadata: { human_authored: phone !== autoOnly },
    })));
    await trx('payments').insert({ customer_id: customerId, status: 'paid', payment_date: date, amount: 125, refund_amount: 25 });
    const result = await adResults({ conn: trx, since: date, until: date, includeResponse: true });
    const row = result.rows.find(r => r.campaign_id === campaignId);
    expect(row).toMatchObject({ booked: 1, leads: 4, paid90: 100 });
    expect(row.response).toEqual({ withinMinutes: 15, within: 1, later: 1, noContact: 1, unknown: 1 });
    expect(result.totals.response).toEqual(row.response);
  });
});
