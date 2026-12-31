// Tests services/ads/call-attribution.js — recording inbound paid call leads in
// the PPC funnel (ad_service_attribution), keyed by lead_id.

let firstByTable = {};
let firstQueueByTable = {};
let listQueueByTable = {};
const insertCalls = [];
const updateCalls = [];
const deleteCalls = [];

const mockDb = jest.fn((table) => {
  const b = {};
  const self = () => b;
  ['where', 'whereIn', 'whereNot', 'whereRaw', 'whereNull', 'whereNotExists', 'forUpdate', 'select', 'orderBy', 'limit', 'onConflict', 'ignore', 'merge'].forEach((m) => { b[m] = jest.fn(self); });
  // Real knex .modify invokes the callback with the builder.
  b.modify = jest.fn((fn) => { fn(b); return b; });
  // Ordered .first reads consume a per-table queue when one is set (the
  // successor scan's arms hit the same table several times with different
  // results); the static firstByTable stays the fallback.
  b.first = jest.fn(() => {
    const q = firstQueueByTable[table];
    if (q && q.length) return Promise.resolve(q.shift());
    return Promise.resolve(firstByTable[table]);
  });
  b.del = jest.fn(() => { deleteCalls.push({ table }); return Promise.resolve(1); });
  b.insert = jest.fn((row) => { insertCalls.push({ table, row }); return b; });
  b.update = jest.fn((row) => { updateCalls.push({ table, row }); return Promise.resolve(1); });
  // Awaited list queries consume a per-table queue when one is set (the
  // backfill's sid/stamp candidate reads); an awaited
  // insert(...).onConflict(...).ignore() chain still resolves [1].
  b.then = (res, rej) => {
    const q = listQueueByTable[table];
    const val = (q && q.length) ? q.shift() : [1];
    return Promise.resolve(val).then(res, rej);
  };
  return b;
});
mockDb.transaction = jest.fn(async (fn) => fn(mockDb));
mockDb.raw = jest.fn((sql) => `raw(${sql})`);

jest.mock('../models/db', () => mockDb);
jest.mock('../services/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn() }));
jest.mock('../utils/datetime-et', () => ({
  etDateString: (d) => (d ? new Date(d).toISOString().slice(0, 10) : '2026-06-26'),
}));

const CallAttribution = require('../services/ads/call-attribution');
const { resolveCampaignId } = CallAttribution._private;
const { inferServiceLine, inferSpecificService, inferServiceBucket, reportedService } = require('../utils/service-line-infer');

beforeEach(() => {
  jest.clearAllMocks();
  firstByTable = {};
  firstQueueByTable = {};
  listQueueByTable = {};
  insertCalls.length = 0;
  updateCalls.length = 0;
  deleteCalls.length = 0;
});

describe('shared service-line inference (utils/service-line-infer)', () => {
  test('maps interest to line / specific / bucket', () => {
    expect(inferServiceLine('Lawn Care')).toBe('lawn');
    expect(inferServiceLine('mosquito treatment')).toBe('mosquito');
    expect(inferServiceLine('rat exclusion')).toBe('rodent');
    expect(inferSpecificService('rat exclusion')).toBe('rodent_exclusion');
    expect(inferServiceBucket('rat exclusion')).toBe('high_ticket_specialty');
    expect(inferSpecificService('mosquito treatment')).toBe('mosquito_program');
    expect(inferServiceBucket('mosquito treatment')).toBe('recurring');
    // Ask Waves gate-input services (2026-07-05): palm and lawn-pest must not
    // fall through to pest / quarterly_pest.
    expect(inferServiceLine('Palm Injections')).toBe('tree_shrub');
    expect(inferSpecificService('Palm Injections')).toBe('palm_injection');
    expect(inferServiceBucket('Palm Injections')).toBe('high_ticket_specialty');
    expect(inferServiceLine('Lawn Pest Control')).toBe('lawn');
    expect(inferSpecificService('Lawn Pest Control')).toBe('lawn_pest_control');
    expect(inferServiceBucket('Lawn Pest Control')).toBe('one_time_entry');
  });

  test('termite bonds, lawn care and rodents are not quarterly pest, and stay in the recurring bucket', () => {
    const asked = ['Termite Bond (Quarterly, 5-Year Term)', 'Termite Inspection', 'Lawn Care Service', 'Rodent Control', 'Quarterly Pest Control Service'];
    expect(asked.map(inferSpecificService)).toEqual(['termite_bond', 'termite_other', 'lawn_program', 'rodent_control', 'quarterly_pest']);
    expect(asked.map(inferServiceBucket)).toEqual(Array(5).fill('recurring'));
    expect(inferSpecificService('Termite Trenching')).toBe('termite_trenching');
    // Two services asked for: the first one, also for callers that pass the whole stored label.
    expect(inferSpecificService('Quarterly Pest Control Service + Lawn Care Service')).toBe('quarterly_pest');
    expect(inferSpecificService('Lawn Care Service + Pest Control Service')).toBe('lawn_program');
  });

  test('an old row stored as quarterly pest is reported as what its lead asked for', () => {
    const old = (service_line) => ({ service_line, specific_service: 'quarterly_pest', service_bucket: 'recurring' });
    const services = [[old('termite'), 'Termite Bond'], [old('termite'), undefined], [old('pest'), ''], [old('pest'), undefined], [old('pest'), 'Bed Bug Treatment']]
      .map(([row, asked]) => reportedService(row, asked));
    expect(services).toEqual([
      { service: 'termite_bond', bucket: 'recurring' }, { service: 'termite_other', bucket: 'recurring' }, { service: 'unknown', bucket: 'unknown' },
      { service: 'quarterly_pest', bucket: 'recurring' }, { service: 'bed_bug', bucket: 'high_ticket_specialty' },
    ]);
    expect(reportedService({ service_line: 'lawn', specific_service: 'lawn_program', service_bucket: 'recurring' }, '')).toEqual({ service: 'lawn_program', bucket: 'recurring' });
  });

  test('mosquito misting system is a distinct high-ticket lead identity, not the recurring barrier program (catalog 20260924000020)', () => {
    expect(inferSpecificService('mosquito misting system')).toBe('mosquito_misting');
    expect(inferServiceBucket('mosquito misting system')).toBe('high_ticket_specialty');
    expect(inferServiceLine('mosquito misting system')).toBe('mosquito');
    expect(inferSpecificService('Mosquito Misting System Service')).toBe('mosquito_misting');
    // A bare "misting system" — no literal "mosquito" in the lead copy —
    // still routes to the mosquito line (Codex round-1 P2 on PR #4762).
    expect(inferServiceLine('misting system')).toBe('mosquito');
    expect(inferServiceLine('Automatic Misting System Install')).toBe('mosquito');
    expect(inferSpecificService('misting system')).toBe('mosquito_misting');
    // Plain "mosquito control" (barrier program) is unaffected — still the
    // recurring bucket.
    expect(inferSpecificService('mosquito control')).toBe('mosquito_program');
    expect(inferServiceBucket('mosquito control')).toBe('recurring');
  });

  test('palmetto bugs are a PEST term, not a palm match (codex rd3)', () => {
    for (const interest of ['Palmetto Bugs', 'palmetto bug treatment']) {
      expect(inferServiceLine(interest)).toBe('pest');
      expect(inferSpecificService(interest)).toBe('quarterly_pest');
      expect(inferServiceBucket(interest)).toBe('recurring');
    }
    // Real palm phrasings still classify as palm.
    expect(inferSpecificService('palm tree injections')).toBe('palm_injection');
    expect(inferServiceLine('palms looking sick')).toBe('tree_shrub');
  });

  test("'+ Roach Knockdown' add-on suffix never reclassifies a recurring pest quote (codex rd3)", () => {
    for (const interest of [
      'Quarterly Pest Control + Roach Knockdown',
      'Quarterly Pest + Roach Knockdown', // compact label
      'Bi-Monthly Pest Control + Roach Knockdown',
    ]) {
      expect(inferServiceLine(interest)).toBe('pest');
      expect(inferSpecificService(interest)).toBe('quarterly_pest');
      expect(inferServiceBucket(interest)).toBe('recurring');
    }
    // A PRIMARY roach interest still classifies as cockroach.
    expect(inferSpecificService('Cockroach Treatment')).toBe('cockroach');
    expect(inferSpecificService('german roach cleanout')).toBe('cockroach');
  });

  test('renamed + per-species roach suffixes never reclassify a recurring pest quote (codex #3078 r3)', () => {
    // The suffix now carries the per-species configured display name — the
    // German default and any admin rename must strip like the legacy marker.
    for (const interest of [
      'Quarterly Pest Control + Cockroach Treatment',
      'Quarterly Pest Control + German Cockroach Treatment',
      'Monthly Pest + Roach', // compact label
      'Bi-Monthly Pest + German Roach', // compact label
    ]) {
      expect(inferServiceLine(interest)).toBe('pest');
      expect(inferSpecificService(interest)).toBe('quarterly_pest');
      expect(inferServiceBucket(interest)).toBe('recurring');
    }
    // An admin rename in the live display config strips at runtime too.
    const { PEST } = require('../services/pricing-engine/constants');
    const original = PEST.pestInitialRoach.display.regular;
    PEST.pestInitialRoach.display.regular = { name: 'Roach Rescue Visit', treatments: 1 };
    try {
      expect(inferSpecificService('Quarterly Pest Control + Roach Rescue Visit')).toBe('quarterly_pest');
      expect(inferServiceBucket('Quarterly Pest Control + Roach Rescue Visit')).toBe('recurring');
    } finally {
      PEST.pestInitialRoach.display.regular = original;
    }
  });

  test('unknown/empty interest falls back to the same defaults as web leads', () => {
    expect(inferServiceLine('')).toBe('pest');
    expect(inferSpecificService('')).toBe('quarterly_pest');
    expect(inferServiceBucket('')).toBe('recurring');
  });
});

describe('resolveCampaignId', () => {
  test('returns null without a google campaign id', async () => {
    expect(await resolveCampaignId(null)).toBeNull();
  });
  test('maps a Google campaign id to the local ad_campaigns id', async () => {
    firstByTable.ad_campaigns = { id: 'local-1' };
    expect(await resolveCampaignId('22594274874')).toBe('local-1');
  });
  test('returns null when no local campaign matches', async () => {
    firstByTable.ad_campaigns = undefined;
    expect(await resolveCampaignId('999')).toBeNull();
  });
});

describe('attributionForSourceType', () => {
  test('paid tracking numbers stay paid, mapped to their own channel', () => {
    expect(CallAttribution.attributionForSourceType('google_ads')).toEqual({ leadSource: 'google_ads', isPaid: true });
    expect(CallAttribution.attributionForSourceType('facebook')).toEqual({ leadSource: 'facebook', isPaid: true });
    expect(CallAttribution.attributionForSourceType('google_lsa')).toEqual({ leadSource: 'google_lsa', isPaid: true });
  });
  test('organic marketing sources map to their funnel channel, is_paid=false', () => {
    expect(CallAttribution.attributionForSourceType('spoke_site')).toEqual({ leadSource: 'domain_website', isPaid: false });
    expect(CallAttribution.attributionForSourceType('main_site')).toEqual({ leadSource: 'waves_website', isPaid: false });
    expect(CallAttribution.attributionForSourceType('gbp')).toEqual({ leadSource: 'google_business', isPaid: false });
    expect(CallAttribution.attributionForSourceType('website_organic')).toEqual({ leadSource: 'google_business', isPaid: false });
    // Van wrap: offline advertising on a dedicated number → its own no-spend channel
    // (is_paid=false; the wrap's amortized cost lives in channel_fixed_costs).
    expect(CallAttribution.attributionForSourceType('vehicle')).toEqual({ leadSource: 'van_wrap', isPaid: false });
    // Referral: its cost is the per-conversion reward (applied in fetchChannelAttribution).
    expect(CallAttribution.attributionForSourceType('referral')).toEqual({ leadSource: 'referral', isPaid: false });
    // AI-assistant referral (owner-approved 2026-09-27) — resolveLeadSource
    // (property-lookup / quote-calculate) resolves this source_type via the
    // seeded lead_sources row (migration 20260928030000); this entry is what
    // lets that resolution actually produce an ad_service_attribution funnel
    // row instead of silently dropping (codex pre-push P1-a).
    expect(CallAttribution.attributionForSourceType('ai_assistant')).toEqual({ leadSource: 'ai_assistant', isPaid: false });
    // NB: main_site maps to waves_website, but the caller suppresses the single
    // shared bridge-target number via google-call-bridge.isBridgeTargetNumber (so
    // paid Google calls on that line aren't pre-locked organic). The other
    // main_site city-page numbers attribute organic normally.
  });
  test('offline / unknown sources are not attributed (null)', () => {
    for (const t of ['walk_in', 'tollfree', 'direct', 'marketplace', 'unknown', undefined, null]) {
      expect(CallAttribution.attributionForSourceType(t)).toBeNull();
    }
  });
});

describe('recordCallPpcAttribution', () => {
  test('skips when there is no customer', async () => {
    const res = await CallAttribution.recordCallPpcAttribution({ customerId: null, leadId: 'L1' });
    expect(res).toEqual({ recorded: false, reason: 'no_customer' });
    expect(insertCalls).toHaveLength(0);
  });

  test('skips when there is no lead (existing-customer call that matched no lead)', async () => {
    const res = await CallAttribution.recordCallPpcAttribution({ customerId: 'C1', leadId: null });
    expect(res).toEqual({ recorded: false, reason: 'no_lead' });
    expect(insertCalls).toHaveLength(0);
  });

  test('inserts a lead-keyed row with resolved campaign + full service fields', async () => {
    firstByTable.ad_service_attribution = undefined; // no existing row for this lead
    firstByTable.ad_campaigns = { id: 'local-7' };

    const res = await CallAttribution.recordCallPpcAttribution({
      customerId: 'C1',
      leadId: 'L1',
      leadSourceDetail: 'Waves - GBP Search',
      googleCampaignId: '22594274874',
      serviceInterest: 'Mosquito Control',
      leadDate: new Date('2026-03-15T18:00:00Z'),
    });

    expect(res).toEqual({ recorded: true, campaignId: 'local-7' });
    expect(insertCalls).toHaveLength(1);
    expect(insertCalls[0].row).toEqual({
      campaign_id: 'local-7',
      customer_id: 'C1',
      lead_id: 'L1',
      service_line: 'mosquito',
      source_call_id: null,
      specific_service: 'mosquito_program',
      service_bucket: 'recurring',
      lead_date: '2026-03-15',
      lead_source: 'google_ads',
      lead_source_detail: 'Waves - GBP Search',
      funnel_stage: 'lead',
      is_paid: true, // call-sourced rows are inherently paid (paid tracking number)
      // Writer marker: NULL for every caller except the unclaimed sweep's
      // self-identified writes (ambiguity-reopen retirement reads it).
      attribution_basis: null,
    });
  });

  test('records a Facebook paid call with lead_source=facebook and a null campaign (Meta has no call→campaign reporting)', async () => {
    firstByTable.ad_service_attribution = undefined; // no existing row for this lead
    firstByTable.ad_campaigns = undefined; // no campaign lookup for Facebook calls

    const res = await CallAttribution.recordCallPpcAttribution({
      customerId: 'C9',
      leadId: 'L9',
      leadSource: 'facebook',
      leadSourceDetail: 'Facebook Ads — Pest (call-extension)',
      serviceInterest: 'Lawn Care',
      leadDate: new Date('2026-06-28T18:00:00Z'),
    });

    expect(res).toEqual({ recorded: true, campaignId: null });
    expect(insertCalls).toHaveLength(1);
    expect(insertCalls[0].row).toMatchObject({
      campaign_id: null,
      customer_id: 'C9',
      lead_id: 'L9',
      lead_source: 'facebook',
      lead_source_detail: 'Facebook Ads — Pest (call-extension)',
      service_line: 'lawn',
      funnel_stage: 'lead',
      // Facebook calls carry no fbclid/_fbc, so is_paid is what keeps them in the
      // PAID Meta bucket (channel-attribution / ad-cost-allocation).
      is_paid: true,
    });
  });

  test('records an ORGANIC marketing call (spoke domain) with is_paid=false so it stays out of the paid ratio', async () => {
    firstByTable.ad_service_attribution = undefined; // no existing row for this lead
    firstByTable.ad_campaigns = undefined; // organic call — no campaign

    const res = await CallAttribution.recordCallPpcAttribution({
      customerId: 'C7',
      leadId: 'L7',
      leadSource: 'domain_website', // spoke_site → domain_website
      isPaid: false,
      leadSourceDetail: 'Spoke Pest — bradentonflpestcontrol.com',
      serviceInterest: 'Pest Control',
      leadDate: new Date('2026-06-20T18:00:00Z'),
    });

    expect(res).toEqual({ recorded: true, campaignId: null });
    expect(insertCalls).toHaveLength(1);
    expect(insertCalls[0].row).toMatchObject({
      customer_id: 'C7',
      lead_id: 'L7',
      lead_source: 'domain_website',
      lead_source_detail: 'Spoke Pest — bradentonflpestcontrol.com',
      funnel_stage: 'lead',
      is_paid: false, // organic call → its own no-spend channel, not the paid LTV:CAC blend
    });
  });

  test('falls back to the lead service_interest when none is passed', async () => {
    firstByTable.ad_service_attribution = undefined;
    firstByTable.leads = { service_interest: 'Lawn Care' };

    const res = await CallAttribution.recordCallPpcAttribution({
      customerId: 'C2', leadId: 'L2', leadSourceDetail: 'tracking line',
    });

    expect(res).toEqual({ recorded: true, campaignId: null });
    expect(insertCalls[0].row).toMatchObject({
      lead_id: 'L2', service_line: 'lawn', campaign_id: null, funnel_stage: 'lead',
    });
  });

  test('backfills campaign on an existing lead row instead of skipping', async () => {
    firstByTable.ad_service_attribution = { id: 'row-1', campaign_id: null, lead_source_detail: null, service_line: 'pest', specific_service: 'quarterly_pest', service_bucket: 'recurring' };
    firstByTable.ad_campaigns = { id: 'local-9' };

    const res = await CallAttribution.recordCallPpcAttribution({
      customerId: 'C1', leadId: 'L1', leadSourceDetail: 'Search - Bradenton', googleCampaignId: '22594274874',
    });

    expect(res).toEqual({ recorded: true, updated: true, campaignId: 'local-9' });
    expect(insertCalls).toHaveLength(0);
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0].row).toMatchObject({ campaign_id: 'local-9', lead_source_detail: 'Search - Bradenton' });
  });

  test('upgrades a placeholder detail + default service when the bridge later brings campaign + a known service', async () => {
    // dedicated-number path recorded this first: null campaign, generic detail, default service.
    firstByTable.ad_service_attribution = {
      id: 'row-x', lead_source: 'google_ads', campaign_id: null,
      lead_source_detail: 'inbound call', service_line: 'pest', specific_service: 'quarterly_pest', service_bucket: 'recurring',
    };
    firstByTable.ad_campaigns = { id: 'local-7' };

    const res = await CallAttribution.recordCallPpcAttribution({
      customerId: 'C1', leadId: 'L1', leadSource: 'google_ads',
      leadSourceDetail: 'Search - Mosquito', googleCampaignId: '22594274874',
      serviceInterest: 'Mosquito Control',
    });

    expect(res).toEqual({ recorded: true, updated: true, campaignId: 'local-7' });
    expect(updateCalls[0].row).toMatchObject({
      campaign_id: 'local-7',
      lead_source_detail: 'Search - Mosquito', // generic "inbound call" replaced
      service_line: 'mosquito',                // default "pest" upgraded
      specific_service: 'mosquito_program',
    });
  });

  test('does not overwrite an already-set campaign with a different one (first-touch wins)', async () => {
    firstByTable.ad_service_attribution = { id: 'row-y', lead_source: 'google_ads', customer_id: 'C1', campaign_id: 'local-existing', lead_source_detail: 'Old Campaign', service_line: 'pest', specific_service: 'quarterly_pest', service_bucket: 'recurring' };
    firstByTable.ad_campaigns = { id: 'local-9' };

    const res = await CallAttribution.recordCallPpcAttribution({
      customerId: 'C1', leadId: 'L1', googleCampaignId: '22594274874', leadSourceDetail: 'New Campaign',
    });

    expect(res).toEqual({ recorded: false, reason: 'already_recorded' });
    expect(updateCalls).toHaveLength(0);
  });

  test('leaves a click-attributed (web) row untouched so first-touch campaign survives', async () => {
    // A google_ads WEB lead: same source, no campaign_id, but it has a gclid.
    firstByTable.ad_service_attribution = { id: 'web', lead_source: 'google_ads', gclid: 'abc123', campaign_id: null, lead_source_detail: 'web detail', service_line: 'lawn' };
    firstByTable.ad_campaigns = { id: 'local-9' };

    const res = await CallAttribution.recordCallPpcAttribution({
      customerId: 'C1', leadId: 'L1', leadSource: 'google_ads', googleCampaignId: '22594274874', leadSourceDetail: 'Call Campaign',
    });

    expect(res).toEqual({ recorded: false, reason: 'web_attributed' });
    expect(updateCalls).toHaveLength(0);
    expect(insertCalls).toHaveLength(0);
  });

  test('leaves a UTM-only web row (no click id) untouched too', async () => {
    firstByTable.ad_service_attribution = { id: 'web2', lead_source: 'google_ads', gclid: null, utm_campaign: 'spring_lawn', campaign_id: null, lead_source_detail: 'web detail' };
    firstByTable.ad_campaigns = { id: 'local-9' };

    const res = await CallAttribution.recordCallPpcAttribution({
      customerId: 'C1', leadId: 'L1', leadSource: 'google_ads', googleCampaignId: '22594274874', leadSourceDetail: 'Call Campaign',
    });

    expect(res).toEqual({ recorded: false, reason: 'web_attributed' });
    expect(updateCalls).toHaveLength(0);
    expect(insertCalls).toHaveLength(0);
  });

  test('leaves a Meta web first-touch row (fbclid) untouched when a Facebook call arrives', async () => {
    // A facebook WEB lead: same source, no campaign_id, but it has an fbclid.
    firstByTable.ad_service_attribution = { id: 'fbweb', lead_source: 'facebook', fbclid: 'fb.click.1', campaign_id: null, lead_source_detail: 'web detail', service_line: 'lawn' };

    const res = await CallAttribution.recordCallPpcAttribution({
      customerId: 'C1', leadId: 'L1', leadSource: 'facebook', leadSourceDetail: 'Facebook Ads — call-extension',
    });

    expect(res).toEqual({ recorded: false, reason: 'web_attributed' });
    expect(updateCalls).toHaveLength(0);
    expect(insertCalls).toHaveLength(0);
  });

  test('leaves a Meta web first-touch row (_fbc cookie, no fbclid) untouched too', async () => {
    firstByTable.ad_service_attribution = { id: 'fbweb2', lead_source: 'facebook', fbclid: null, fbc: 'fb.1.1700000000.abc', campaign_id: null, lead_source_detail: 'web detail' };

    const res = await CallAttribution.recordCallPpcAttribution({
      customerId: 'C1', leadId: 'L1', leadSource: 'facebook', leadSourceDetail: 'Facebook Ads — call-extension',
    });

    expect(res).toEqual({ recorded: false, reason: 'web_attributed' });
    expect(updateCalls).toHaveLength(0);
    expect(insertCalls).toHaveLength(0);
  });

  test('does not duplicate or override when the lead already has a different-source row (reused web lead)', async () => {
    firstByTable.ad_service_attribution = { id: 'web-row', lead_source: 'domain_website', campaign_id: null, service_line: 'pest' };
    firstByTable.ad_campaigns = { id: 'local-9' };

    const res = await CallAttribution.recordCallPpcAttribution({
      customerId: 'C1', leadId: 'L1', googleCampaignId: '22594274874', leadSourceDetail: 'Search',
    });

    expect(res).toEqual({ recorded: false, reason: 'other_source' });
    expect(insertCalls).toHaveLength(0);
    expect(updateCalls).toHaveLength(0);
  });

  test('does not touch an existing lead row that already has its campaign', async () => {
    firstByTable.ad_service_attribution = { id: 'row-2', customer_id: 'C1', campaign_id: 'local-existing', lead_source_detail: 'x', service_line: 'pest', specific_service: 'quarterly_pest', service_bucket: 'recurring' };
    firstByTable.ad_campaigns = { id: 'local-9' };

    const res = await CallAttribution.recordCallPpcAttribution({
      customerId: 'C1', leadId: 'L1', googleCampaignId: '22594274874', leadSourceDetail: 'y',
    });

    expect(res).toEqual({ recorded: false, reason: 'already_recorded' });
    expect(updateCalls).toHaveLength(0);
    expect(insertCalls).toHaveLength(0);
  });
});

describe("call provenance protects another call's row (PR #3303)", () => {
  test('a different call never patches a provenanced row', async () => {
    firstByTable.ad_service_attribution = {
      id: 'row-p', lead_source: 'google_ads', customer_id: null,
      campaign_id: null, lead_source_detail: 'inbound call', source_call_id: 'call-A',
    };
    firstByTable.ad_campaigns = { id: 'local-9' };

    const res = await CallAttribution.recordCallPpcAttribution({
      customerId: 'C1', leadId: 'L1', googleCampaignId: '22594274874',
      leadSourceDetail: 'New Campaign', sourceCallId: 'call-B',
    });

    expect(res).toEqual({ recorded: false, reason: 'other_call' });
    expect(updateCalls).toHaveLength(0);
  });

  test('a lead-centric backfill (no call identity) still repairs the row', async () => {
    firstByTable.ad_service_attribution = {
      id: 'row-p', lead_source: 'google_ads', customer_id: null,
      campaign_id: null, lead_source_detail: 'inbound call', source_call_id: 'call-A',
    };
    firstByTable.ad_campaigns = { id: 'local-9' };

    const res = await CallAttribution.recordCallPpcAttribution({
      customerId: 'C1', leadId: 'L1', googleCampaignId: '22594274874', leadSourceDetail: 'New Campaign',
    });

    expect(res).toMatchObject({ recorded: true, updated: true });
    expect(updateCalls[0].row).toMatchObject({ customer_id: 'C1', campaign_id: 'local-9' });
  });
});

describe('backfillCallLeadAttribution — provenance resolved and written under ONE lock (PR #3303 r5)', () => {
  const LEAD = {
    id: 'lead-1',
    customer_id: 'cust-1',
    lead_source_id: 'src-1',
    service_interest: 'pest control',
    created_at: '2026-08-01T12:00:00.000Z',
    twilio_call_sid: null,
  };
  const SOURCE = { id: 'src-1', source_type: 'google_ads', name: 'Tracked Line' };

  test('a single sid-linked call verified settled UNDER LOCK becomes provenance; the funnel write rides the same transaction', async () => {
    firstByTable.leads = { ...LEAD, twilio_call_sid: 'CAx' };
    firstByTable.lead_sources = SOURCE;
    listQueueByTable.call_log = [[{ id: 'call-1' }]];
    firstByTable.call_log = { id: 'call-1', processing_token: null, processing_status: 'processed', metadata: '{}' };

    const res = await CallAttribution.backfillCallLeadAttribution({ leadId: 'lead-1', customerId: 'cust-1' });

    expect(res.recorded).toBe(true);
    expect(mockDb.transaction).toHaveBeenCalledTimes(1);
    const insert = insertCalls.find((c) => c.table === 'ad_service_attribution');
    expect(insert.row.source_call_id).toBe('call-1');
  });

  test('a sid candidate whose LOCKED re-read shows an in-flight reprocess refuses — the retired row never resurrects', async () => {
    firstByTable.leads = { ...LEAD, twilio_call_sid: 'CAx' };
    firstByTable.lead_sources = SOURCE;
    listQueueByTable.call_log = [[{ id: 'call-1' }]];
    firstByTable.call_log = { id: 'call-1', processing_token: 'tok-live', processing_status: 'processing', metadata: '{}' };

    const res = await CallAttribution.backfillCallLeadAttribution({ leadId: 'lead-1', customerId: 'cust-1' });

    expect(res).toEqual({ recorded: false, reason: 'call_rejected' });
    expect(insertCalls.filter((c) => c.table === 'ad_service_attribution')).toHaveLength(0);
  });

  test('TWO settled stamped calls leave provenance NULL — never newest-wins (codex P1 r5)', async () => {
    firstByTable.leads = { ...LEAD };
    firstByTable.lead_sources = SOURCE;
    listQueueByTable.call_log = [[{ id: 's1' }, { id: 's2' }]];

    const res = await CallAttribution.backfillCallLeadAttribution({ leadId: 'lead-1', customerId: 'cust-1' });

    expect(res.recorded).toBe(true);
    const insert = insertCalls.find((c) => c.table === 'ad_service_attribution');
    expect(insert.row.source_call_id).toBeNull();
  });

  test('exactly ONE settled stamped call becomes provenance after its locked re-check', async () => {
    firstByTable.leads = { ...LEAD };
    firstByTable.lead_sources = SOURCE;
    listQueueByTable.call_log = [[{ id: 's1' }]];
    // The locked re-read must still show the stamp naming THIS lead — a
    // repoint that landed while we waited refuses (see the r8 suite).
    firstByTable.call_log = {
      id: 's1', processing_token: null, processing_status: 'processed',
      metadata: JSON.stringify({ lead_id: 'lead-1' }),
    };

    const res = await CallAttribution.backfillCallLeadAttribution({ leadId: 'lead-1', customerId: 'cust-1' });

    expect(res.recorded).toBe(true);
    expect(insertCalls.find((c) => c.table === 'ad_service_attribution').row.source_call_id).toBe('s1');
  });

  test('a stamped candidate that turns in-flight under the lock refuses with call_unsettled (retryable, no NULL-provenance row)', async () => {
    firstByTable.leads = { ...LEAD };
    firstByTable.lead_sources = SOURCE;
    listQueueByTable.call_log = [[{ id: 's1' }]];
    firstByTable.call_log = { id: 's1', processing_token: 'tok-live', processing_status: 'processing', metadata: '{}' };

    const res = await CallAttribution.backfillCallLeadAttribution({ leadId: 'lead-1', customerId: 'cust-1' });

    expect(res).toEqual({ recorded: false, reason: 'call_unsettled' });
    expect(insertCalls.filter((c) => c.table === 'ad_service_attribution')).toHaveLength(0);
  });
});

describe('resolveSourceCallProvenanceLocked — settled dissenting stamp (GH P1 r6)', () => {
  const LEAD2 = {
    id: 'lead-old',
    customer_id: 'cust-1',
    lead_source_id: 'src-1',
    service_interest: 'pest control',
    created_at: '2026-08-01T12:00:00.000Z',
    twilio_call_sid: 'CAy',
  };

  test('a sid candidate whose SETTLED stamp points at a DIFFERENT lead refuses — the repoint is authoritative', async () => {
    firstByTable.leads = { ...LEAD2 };
    firstByTable.lead_sources = { id: 'src-1', source_type: 'google_ads', name: 'Tracked Line' };
    listQueueByTable.call_log = [[{ id: 'call-9' }]];
    firstByTable.call_log = {
      id: 'call-9',
      processing_token: null,
      processing_status: 'processed',
      metadata: JSON.stringify({ lead_id: 'lead-new' }),
    };

    const res = await CallAttribution.backfillCallLeadAttribution({ leadId: 'lead-old', customerId: 'cust-1' });

    expect(res).toEqual({ recorded: false, reason: 'call_repointed' });
    expect(insertCalls.filter((c) => c.table === 'ad_service_attribution')).toHaveLength(0);
  });

  test('a sid candidate whose settled stamp AGREES with the lead still becomes provenance', async () => {
    firstByTable.leads = { ...LEAD2 };
    firstByTable.lead_sources = { id: 'src-1', source_type: 'google_ads', name: 'Tracked Line' };
    listQueueByTable.call_log = [[{ id: 'call-9' }]];
    firstByTable.call_log = {
      id: 'call-9',
      processing_token: null,
      processing_status: 'processed',
      metadata: JSON.stringify({ lead_id: 'lead-old' }),
    };

    const res = await CallAttribution.backfillCallLeadAttribution({ leadId: 'lead-old', customerId: 'cust-1' });

    expect(res.recorded).toBe(true);
    expect(insertCalls.find((c) => c.table === 'ad_service_attribution').row.source_call_id).toBe('call-9');
  });
});

describe('resolveSourceCallProvenanceLocked — anonymous stamp-less repoint (codex P1, PR #3303 r16)', () => {
  test("a stamp-less CUSTOMER-LESS sid candidate whose provenanced row sits on ANOTHER lead refuses — 'call_repointed'", async () => {
    // The owner-conflict test is unreachable when call_log.customer_id is
    // NULL (anonymous caller) — but the funnel row on the new lead records
    // the repoint; claiming the sid candidate would transfer it back.
    firstByTable.leads = {
      id: 'lead-old',
      customer_id: 'cust-1',
      lead_source_id: 'src-1',
      service_interest: 'pest control',
      created_at: '2026-08-01T12:00:00.000Z',
      twilio_call_sid: 'CAy',
    };
    firstByTable.lead_sources = { id: 'src-1', source_type: 'google_ads', name: 'Tracked Line' };
    listQueueByTable.call_log = [[{ id: 'call-9' }]];
    firstByTable.call_log = {
      id: 'call-9',
      processing_token: null,
      processing_status: 'processed',
      metadata: '{}', // stamp-less: the phone-matched repoint writes no stamp
      customer_id: null, // anonymous — no owner to conflict with
    };
    firstByTable.ad_service_attribution = { id: 'row-1', lead_id: 'lead-new' };

    const res = await CallAttribution.backfillCallLeadAttribution({ leadId: 'lead-old', customerId: 'cust-1' });

    expect(res).toEqual({ recorded: false, reason: 'call_repointed' });
    expect(insertCalls.filter((c) => c.table === 'ad_service_attribution')).toHaveLength(0);
  });

  test("an ORPHANED provenanced row (lead hard-deleted, lead_id NULL) is NOT a repoint — claim-time backfill reaches the orphan transfer (codex P1 r32)", async () => {
    // ad_service_attribution.lead_id is ON DELETE SET NULL. String(null)
    // read the orphan as residing on a different lead and refused
    // 'call_repointed', so the sid-linked replacement lead could never
    // recover the row through reconcileMovedCallAttributionRow's orphan
    // arm — it stayed blocking the partial-UNIQUE slot forever.
    firstByTable.leads = {
      id: 'lead-old',
      customer_id: 'cust-1',
      lead_source_id: 'src-1',
      service_interest: 'pest control',
      created_at: '2026-08-01T12:00:00.000Z',
      twilio_call_sid: 'CAy',
    };
    firstByTable.lead_sources = { id: 'src-1', source_type: 'google_ads', name: 'Tracked Line' };
    listQueueByTable.call_log = [[{ id: 'call-9' }]];
    firstByTable.call_log = {
      id: 'call-9',
      processing_token: null,
      processing_status: 'processed',
      metadata: '{}', // stamp-less
      customer_id: null, // anonymous
    };
    const orphan = { id: 'row-1', lead_id: null };
    firstQueueByTable.ad_service_attribution = [
      orphan, // resolveSourceCallProvenanceLocked's provenance read
      orphan, // recordCallPpcAttribution's provenance recovery read
      { id: 'row-1' }, // reconcile: source row locked by (source_call_id, lead IS NULL)
      undefined, // reconcile: no conflicting row on the target lead
      { // record's dedup lookup: the row NOW TRANSFERRED onto this lead
        id: 'row-1',
        lead_id: 'lead-old',
        source_call_id: 'call-9',
        lead_source: 'google_ads',
        lead_source_detail: null,
        customer_id: 'cust-1',
      },
    ];

    const res = await CallAttribution.backfillCallLeadAttribution({ leadId: 'lead-old', customerId: 'cust-1' });

    expect(res.reason).not.toBe('call_repointed');
    expect(res.recorded).toBe(true);
    // The orphan was TRANSFERRED (updated onto the live lead), never re-inserted.
    expect(insertCalls.filter((c) => c.table === 'ad_service_attribution')).toHaveLength(0);
    const transfer = updateCalls.find((u) => u.table === 'ad_service_attribution' && u.row.lead_id === 'lead-old');
    expect(transfer).toBeTruthy();
    expect(transfer.row.customer_id).toBe('cust-1');
  });
});

describe('resolveSourceCallProvenanceLocked — stamp re-verified under the lock (codex P1, PR #3303 r8)', () => {
  const LEAD3 = {
    id: 'lead-1',
    customer_id: 'cust-1',
    lead_source_id: 'src-1',
    service_interest: 'pest control',
    created_at: '2026-08-01T12:00:00.000Z',
    twilio_call_sid: null,
  };

  test('a stamp candidate REPOINTED to another lead before the lock refuses', async () => {
    firstByTable.leads = { ...LEAD3 };
    firstByTable.lead_sources = { id: 'src-1', source_type: 'google_ads', name: 'Tracked Line' };
    listQueueByTable.call_log = [[{ id: 's1' }]];
    // Settled and attributable — but the stamp now names a different lead.
    firstByTable.call_log = {
      id: 's1',
      processing_token: null,
      processing_status: 'processed',
      metadata: JSON.stringify({ lead_id: 'lead-other' }),
    };

    const res = await CallAttribution.backfillCallLeadAttribution({ leadId: 'lead-1', customerId: 'cust-1' });

    expect(res).toEqual({ recorded: false, reason: 'call_repointed' });
    expect(insertCalls.filter((c) => c.table === 'ad_service_attribution')).toHaveLength(0);
  });

  test('a stamp candidate still naming this lead under the lock becomes provenance', async () => {
    firstByTable.leads = { ...LEAD3 };
    firstByTable.lead_sources = { id: 'src-1', source_type: 'google_ads', name: 'Tracked Line' };
    listQueueByTable.call_log = [[{ id: 's1' }]];
    firstByTable.call_log = {
      id: 's1',
      processing_token: null,
      processing_status: 'processed',
      metadata: JSON.stringify({ lead_id: 'lead-1' }),
    };

    const res = await CallAttribution.backfillCallLeadAttribution({ leadId: 'lead-1', customerId: 'cust-1' });

    expect(res.recorded).toBe(true);
    expect(insertCalls.find((c) => c.table === 'ad_service_attribution').row.source_call_id).toBe('s1');
  });
});

describe('retire REASSIGNS provenance to a surviving successor (codex P1 r17 + pre-push P0 r19)', () => {
  // The retire reads the row before deciding delete-vs-demote (codex P0
  // r24); a bare history-free row is the delete case these tests model.
  beforeEach(() => {
    firstByTable.ad_service_attribution = { id: 'asa-x', funnel_stage: 'lead', booked_amount: null, completed_revenue: null };
  });

  // The retire reads the row before deciding delete-vs-demote (codex P0
  // r24); a bare history-free row is the delete case these tests model.
  beforeEach(() => {
    firstByTable.ad_service_attribution = { id: 'asa-x', funnel_stage: 'lead', booked_amount: null, completed_revenue: null };
  });

  test('retireCallAttributionRow moves the row to the newest settled successor — history intact, dimensions refreshed', async () => {
    // With multiple calls reusing one lead, the row owner's rejection
    // deleted the lead's booked/completed history even though a later
    // valid call still supported it. The row now survives IN PLACE with
    // every accumulated funnel field; the evidence pointer moves and the
    // attribution DIMENSIONS refresh from the successor's channel
    // (pre-push P1 r19) — a cross-channel successor clears campaign_id
    // so the bridge/backfill can re-supply it.
    firstByTable.call_log = { id: 'call-successor', to_phone: '+19415551234', created_at: '2026-08-09T12:00:00Z' };
    firstByTable.lead_sources = { source_type: 'main_site', name: 'Sarasota city page' };
    firstByTable.ad_service_attribution = { lead_source: 'google_ads', campaign_id: 'camp-1' };
    firstByTable.leads = { service_interest: 'Lawn Care' };

    const n = await CallAttribution.retireCallAttributionRow(mockDb, 'call-rejected', 'lead-1');

    expect(n).toBe(1);
    const reassigned = updateCalls.find((u) => u.table === 'ad_service_attribution'
      && u.row.source_call_id === 'call-successor');
    expect(reassigned).toBeTruthy();
    expect(reassigned.row).toMatchObject({
      lead_source: 'waves_website', // the successor's dialed number's channel
      is_paid: false,
      lead_source_detail: 'Sarasota city page',
      campaign_id: null, // never the rejected call's stale campaign
      service_line: 'lawn', // the lead's LIVE service interest
    });
    expect(deleteCalls.filter((d) => d.table === 'ad_service_attribution')).toHaveLength(0);
  });

  test('a bridge-CONFIRMED successor refreshes to google_ads with its OWN campaign — never number-inferred organic (pre-push P1 r20)', async () => {
    // The bridge's shared main-line number's lead_sources row is NOT
    // google_ads — number-only inference would flip a confirmed-paid call
    // to organic.
    firstByTable.call_log = {
      id: 'call-successor',
      to_phone: '+19415550000', // the shared main line — must NOT drive the decision
      created_at: '2026-08-09T12:00:00Z',
      google_ads_call_resource_name: 'customers/1/callView/2',
      metadata: { google_ads_call_bridge: { campaignId: '22594274874', campaignName: 'Brand Campaign' } },
    };
    firstByTable.ad_campaigns = { id: 'camp-local' };

    const n = await CallAttribution.retireCallAttributionRow(mockDb, 'call-rejected', 'lead-1');

    expect(n).toBe(1);
    const reassigned = updateCalls.find((u) => u.table === 'ad_service_attribution'
      && u.row.source_call_id === 'call-successor');
    expect(reassigned).toBeTruthy();
    expect(reassigned.row).toMatchObject({
      lead_source: 'google_ads',
      is_paid: true,
      campaign_id: 'camp-local', // the successor's bridge-stamped campaign
      lead_source_detail: 'Brand Campaign',
    });
  });

  test('retireAllCallAttributionRows deletes NULL-lead rows directly — no String(null) UUID query (pre-push P1 r19)', async () => {
    listQueueByTable.ad_service_attribution = [[{ lead_id: null }]];

    const n = await CallAttribution.retireAllCallAttributionRows(mockDb, 'call-rejected');

    expect(n).toBe(1);
    expect(deleteCalls.filter((d) => d.table === 'ad_service_attribution')).toHaveLength(1);
    expect(updateCalls.filter((u) => u.table === 'ad_service_attribution')).toHaveLength(0);
  });

  test('no settled successor → the row is deleted (the call supports no lead, nothing survives it)', async () => {
    firstByTable.call_log = undefined;

    const n = await CallAttribution.retireCallAttributionRow(mockDb, 'call-rejected', 'lead-1');

    expect(n).toBe(1);
    expect(deleteCalls.filter((d) => d.table === 'ad_service_attribution')).toHaveLength(1);
    expect(updateCalls.filter((u) => u.table === 'ad_service_attribution')).toHaveLength(0);
  });
});

describe('phone successor arm requires durable lead evidence (codex P1 r18)', () => {
  // The lead is phone-linked only: no sid, unshared number, owned customer.
  const PHONE_LEAD = { twilio_call_sid: null, phone: '+19415551234', customer_id: 'cust-1' };
  // Workable by default (pre-push P1 r20): customer-less successors now
  // re-judge hasWorkableLeadSignal, so linked-call fixtures carry concrete
  // service intent + reachability (synthetic identity per PII rule).
  const evidence = (extra) => JSON.stringify({
    call_type: 'new_inquiry',
    is_lead: true,
    matched_service: 'pest control',
    email: 'psample00005@example.com',
    ...extra,
  });

  // Same as above: these assert the DELETE branch, so the row must exist.
  beforeEach(() => {
    firstByTable.ad_service_attribution = { id: 'asa-y', funnel_stage: 'lead', booked_amount: null, completed_revenue: null };
  });

  // Same as above: these assert the DELETE branch, so the row must exist.
  beforeEach(() => {
    firstByTable.ad_service_attribution = { id: 'asa-y', funnel_stage: 'lead', booked_amount: null, completed_revenue: null };
  });

  test("a settled billing call from the lead's number can NOT inherit — the row deletes", async () => {
    // An ordinary support/billing call finishes 'processed' with no
    // no_attribution marker, but the processor never linked it to any lead
    // (shouldCreateLead was false) — reassigning booked/completed revenue
    // onto it moved funnel history to a call that owns none.
    firstQueueByTable.call_log = [undefined]; // stamp arm misses
    firstQueueByTable.leads = [PHONE_LEAD, undefined]; // lead read; number not shared
    listQueueByTable.call_log = [[{
      id: 'call-billing',
      created_at: '2026-08-09T12:00:00Z',
      ai_extraction: JSON.stringify({ call_type: 'billing' }),
    }]];

    const n = await CallAttribution.retireCallAttributionRow(mockDb, 'call-rejected', 'lead-1');

    expect(n).toBe(1);
    expect(deleteCalls.filter((d) => d.table === 'ad_service_attribution')).toHaveLength(1);
    expect(updateCalls.filter((u) => u.table === 'ad_service_attribution')).toHaveLength(0);
  });

  test('absent ai_extraction proves nothing — fail closed, the row deletes', async () => {
    firstQueueByTable.call_log = [undefined];
    firstQueueByTable.leads = [PHONE_LEAD, undefined];
    listQueueByTable.call_log = [[
      { id: 'call-legacy', created_at: '2026-08-09T12:00:00Z', ai_extraction: null },
      { id: 'call-garbage', created_at: '2026-08-08T12:00:00Z', ai_extraction: '{not json' },
    ]];

    const n = await CallAttribution.retireCallAttributionRow(mockDb, 'call-rejected', 'lead-1');

    expect(n).toBe(1);
    expect(deleteCalls.filter((d) => d.table === 'ad_service_attribution')).toHaveLength(1);
    expect(updateCalls.filter((u) => u.table === 'ad_service_attribution')).toHaveLength(0);
  });

  test('a lead-evidence call inherits — evidence re-judged from the LOCKED re-read', async () => {
    const successor = {
      id: 'call-successor',
      to_phone: '+19415550001',
      created_at: '2026-08-09T12:00:00Z',
      ai_extraction: evidence(),
    };
    firstQueueByTable.call_log = [undefined, successor]; // stamp arm miss; FOR UPDATE re-select hit
    firstQueueByTable.leads = [PHONE_LEAD, undefined];
    listQueueByTable.call_log = [[successor]];
    firstByTable.lead_sources = { source_type: 'main_site', name: 'Sarasota city page' };

    const n = await CallAttribution.retireCallAttributionRow(mockDb, 'call-rejected', 'lead-1');

    expect(n).toBe(1);
    const reassigned = updateCalls.find((u) => u.table === 'ad_service_attribution'
      && u.row.source_call_id === 'call-successor');
    expect(reassigned).toBeTruthy();
    expect(deleteCalls.filter((d) => d.table === 'ad_service_attribution')).toHaveLength(0);
  });

  test('a newer evidence-less call does not shadow an older valid successor', async () => {
    const older = {
      id: 'call-older-valid',
      to_phone: '+19415550001',
      created_at: '2026-08-08T12:00:00Z',
      ai_extraction: evidence(),
    };
    firstQueueByTable.call_log = [undefined, older];
    firstQueueByTable.leads = [PHONE_LEAD, undefined];
    listQueueByTable.call_log = [[
      { id: 'call-newer-billing', created_at: '2026-08-09T12:00:00Z', ai_extraction: JSON.stringify({ call_type: 'billing' }) },
      older,
    ]];
    firstByTable.lead_sources = { source_type: 'main_site', name: 'Sarasota city page' };

    const n = await CallAttribution.retireCallAttributionRow(mockDb, 'call-rejected', 'lead-1');

    expect(n).toBe(1);
    const reassigned = updateCalls.find((u) => u.table === 'ad_service_attribution'
      && u.row.source_call_id === 'call-older-valid');
    expect(reassigned).toBeTruthy();
  });

  test('evidence that DEGRADED between the scan and the lock is re-judged and refused', async () => {
    // A full force-reprocess cycle (claim → re-extract → settle) can land
    // between the unlocked candidate scan and the FOR UPDATE re-select —
    // the locked row's extraction is the authority.
    const scanned = {
      id: 'call-flipped',
      to_phone: '+19415550001',
      created_at: '2026-08-09T12:00:00Z',
      ai_extraction: evidence(),
    };
    firstQueueByTable.call_log = [undefined, { ...scanned, ai_extraction: JSON.stringify({ call_type: 'wrong_number' }) }];
    firstQueueByTable.leads = [PHONE_LEAD, undefined];
    listQueueByTable.call_log = [[scanned]];

    const n = await CallAttribution.retireCallAttributionRow(mockDb, 'call-rejected', 'lead-1');

    expect(n).toBe(1);
    expect(deleteCalls.filter((d) => d.table === 'ad_service_attribution')).toHaveLength(1);
    expect(updateCalls.filter((u) => u.table === 'ad_service_attribution')).toHaveLength(0);
  });

  test("an ESTABLISHED customer's lead-shaped call can NOT inherit — the processor's customer gate never linked it (codex P1 r19)", async () => {
    // new_inquiry content passes the veto, but shouldCreateLead also
    // requires shouldCreateCallLeadForCustomer for customer-attached
    // calls — an active_customer's call created/reused no lead.
    firstQueueByTable.call_log = [undefined];
    firstQueueByTable.leads = [PHONE_LEAD, undefined];
    firstByTable.customers = { pipeline_stage: 'active_customer' };
    listQueueByTable.call_log = [[{
      id: 'call-established',
      created_at: '2026-08-09T12:00:00Z',
      customer_id: 'cust-1',
      metadata: {},
      ai_extraction: evidence(),
    }]];

    const n = await CallAttribution.retireCallAttributionRow(mockDb, 'call-rejected', 'lead-1');

    expect(n).toBe(1);
    expect(deleteCalls.filter((d) => d.table === 'ad_service_attribution')).toHaveLength(1);
    expect(updateCalls.filter((u) => u.table === 'ad_service_attribution')).toHaveLength(0);
  });

  test('a MID-PIPELINE customer-attached call passes the linkage mirror and inherits (codex P1 r19)', async () => {
    const successor = {
      id: 'call-pipeline',
      to_phone: '+19415550001',
      created_at: '2026-08-09T12:00:00Z',
      customer_id: 'cust-1',
      metadata: {},
      ai_extraction: evidence(),
    };
    firstQueueByTable.call_log = [undefined, successor];
    firstQueueByTable.leads = [PHONE_LEAD, undefined];
    firstByTable.customers = { pipeline_stage: 'estimate_sent' };
    listQueueByTable.call_log = [[successor]];
    firstByTable.lead_sources = { source_type: 'main_site', name: 'Sarasota city page' };

    const n = await CallAttribution.retireCallAttributionRow(mockDb, 'call-rejected', 'lead-1');

    expect(n).toBe(1);
    expect(updateCalls.find((u) => u.table === 'ad_service_attribution'
      && u.row.source_call_id === 'call-pipeline')).toBeTruthy();
  });

  test('a customer CREATED BY the candidate call passes via the durable created_customer_id stamp — no stage read (codex P1 r19)', async () => {
    const successor = {
      id: 'call-creator',
      to_phone: '+19415550001',
      created_at: '2026-08-09T12:00:00Z',
      customer_id: 'cust-1',
      metadata: { created_customer_id: 'cust-1' },
      ai_extraction: evidence(),
    };
    firstQueueByTable.call_log = [undefined, successor];
    firstQueueByTable.leads = [PHONE_LEAD, undefined];
    firstByTable.customers = { pipeline_stage: 'active_customer' }; // would refuse if consulted
    listQueueByTable.call_log = [[successor]];
    firstByTable.lead_sources = { source_type: 'main_site', name: 'Sarasota city page' };

    const n = await CallAttribution.retireCallAttributionRow(mockDb, 'call-rejected', 'lead-1');

    expect(n).toBe(1);
    expect(updateCalls.find((u) => u.table === 'ad_service_attribution'
      && u.row.source_call_id === 'call-creator')).toBeTruthy();
  });

  test('a customer-attached VOICEMAIL never inherits — the processor voicemail-vetoes that linkage path (codex P1 r19)', async () => {
    firstQueueByTable.call_log = [undefined];
    firstQueueByTable.leads = [PHONE_LEAD, undefined];
    firstByTable.customers = { pipeline_stage: 'estimate_sent' }; // stage alone would pass
    listQueueByTable.call_log = [[{
      id: 'call-voicemail',
      created_at: '2026-08-09T12:00:00Z',
      customer_id: 'cust-1',
      metadata: {},
      ai_extraction: evidence({ is_voicemail: true }),
    }]];

    const n = await CallAttribution.retireCallAttributionRow(mockDb, 'call-rejected', 'lead-1');

    expect(n).toBe(1);
    expect(deleteCalls.filter((d) => d.table === 'ad_service_attribution')).toHaveLength(1);
    expect(updateCalls.filter((u) => u.table === 'ad_service_attribution')).toHaveLength(0);
  });

  test('a customer-less call with service intent but NO reachability can NOT inherit — hasWorkableLeadSignal never linked it (pre-push P1 r20)', async () => {
    // A caller leg is present, so the gate's phone branch applies: intent
    // alone without email/address (and not a voicemail) never minted a
    // workable unnamed lead.
    firstQueueByTable.call_log = [undefined];
    firstQueueByTable.leads = [PHONE_LEAD, undefined];
    listQueueByTable.call_log = [[{
      id: 'call-intent-only',
      created_at: '2026-08-09T12:00:00Z',
      from_phone: '+12025550101',
      metadata: {},
      ai_extraction: evidence({ email: undefined }),
    }]];

    const n = await CallAttribution.retireCallAttributionRow(mockDb, 'call-rejected', 'lead-1');

    expect(n).toBe(1);
    expect(deleteCalls.filter((d) => d.table === 'ad_service_attribution')).toHaveLength(1);
    expect(updateCalls.filter((u) => u.table === 'ad_service_attribution')).toHaveLength(0);
  });

  test('a customer-less parseable-but-EMPTY extraction can NOT inherit — no service intent (pre-push P1 r20)', async () => {
    firstQueueByTable.call_log = [undefined];
    firstQueueByTable.leads = [PHONE_LEAD, undefined];
    listQueueByTable.call_log = [[{
      id: 'call-empty-extraction',
      created_at: '2026-08-09T12:00:00Z',
      from_phone: '+12025550101',
      metadata: {},
      ai_extraction: JSON.stringify({ call_type: 'new_inquiry', is_lead: true }),
    }]];

    const n = await CallAttribution.retireCallAttributionRow(mockDb, 'call-rejected', 'lead-1');

    expect(n).toBe(1);
    expect(deleteCalls.filter((d) => d.table === 'ad_service_attribution')).toHaveLength(1);
    expect(updateCalls.filter((u) => u.table === 'ad_service_attribution')).toHaveLength(0);
  });

  test('a customer-less VOICEMAIL with intent and a caller leg inherits — voicemail satisfies the reachback arm, mirroring the processor (pre-push P1 r20)', async () => {
    const successor = {
      id: 'call-vm-lead',
      to_phone: '+19415550001',
      from_phone: '+12025550101',
      created_at: '2026-08-09T12:00:00Z',
      metadata: {},
      ai_extraction: evidence({ email: undefined, is_voicemail: true }),
    };
    firstQueueByTable.call_log = [undefined, successor];
    firstQueueByTable.leads = [PHONE_LEAD, undefined];
    listQueueByTable.call_log = [[successor]];
    firstByTable.lead_sources = { source_type: 'main_site', name: 'Sarasota city page' };

    const n = await CallAttribution.retireCallAttributionRow(mockDb, 'call-rejected', 'lead-1');

    expect(n).toBe(1);
    expect(updateCalls.find((u) => u.table === 'ad_service_attribution'
      && u.row.source_call_id === 'call-vm-lead')).toBeTruthy();
  });

  test('a customer-less PHONE-ONLY call the processor stamped with the caller-ID reachback inherits (owner 2026-11-19)', async () => {
    // The processor links a live phone-only prospect call only when its stored
    // extraction carries caller_id_reachback: true, which it stores only on a
    // pass that reached the lead step. The same call without the stamp
    // (processed before it existed, closed on the phone, or held by the hard
    // veto such as a do-not-contact or out-of-area hold) is the
    // "NO reachability" case above and keeps failing the mirror.
    const successor = {
      id: 'call-phone-only-open',
      to_phone: '+19415550001',
      from_phone: '+12025550101',
      created_at: '2026-11-20T12:00:00Z',
      metadata: {},
      ai_extraction: evidence({ email: undefined, caller_id_reachback: true }),
    };
    firstQueueByTable.call_log = [undefined, successor];
    firstQueueByTable.leads = [PHONE_LEAD, undefined];
    listQueueByTable.call_log = [[successor]];
    firstByTable.lead_sources = { source_type: 'main_site', name: 'Sarasota city page' };

    const n = await CallAttribution.retireCallAttributionRow(mockDb, 'call-rejected', 'lead-1');

    expect(n).toBe(1);
    expect(updateCalls.find((u) => u.table === 'ad_service_attribution'
      && u.row.source_call_id === 'call-phone-only-open')).toBeTruthy();
  });

  test('the scan PAGES past ten rejected candidates to an older valid successor (codex P1 r19)', async () => {
    const routine = (i) => ({
      id: `call-routine-${i}`,
      created_at: `2026-08-09T12:00:${String(59 - i).padStart(2, '0')}Z`,
      ai_extraction: JSON.stringify({ call_type: 'billing' }),
    });
    const older = {
      id: 'call-page-two-valid',
      to_phone: '+19415550001',
      created_at: '2026-08-01T12:00:00Z',
      ai_extraction: evidence(),
    };
    firstQueueByTable.call_log = [undefined, older]; // stamp arm miss; FOR UPDATE re-select hit
    firstQueueByTable.leads = [PHONE_LEAD, undefined];
    listQueueByTable.call_log = [
      Array.from({ length: 10 }, (_, i) => routine(i)), // full first page, all fail the gate
      [older], // second page
    ];
    firstByTable.lead_sources = { source_type: 'main_site', name: 'Sarasota city page' };

    const n = await CallAttribution.retireCallAttributionRow(mockDb, 'call-rejected', 'lead-1');

    expect(n).toBe(1);
    expect(updateCalls.find((u) => u.table === 'ad_service_attribution'
      && u.row.source_call_id === 'call-page-two-valid')).toBeTruthy();
    expect(deleteCalls.filter((d) => d.table === 'ad_service_attribution')).toHaveLength(0);
  });

  test('the phone arm excludes outbound calls and sid-dissenting calls in SQL (durable columns)', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(path.join(__dirname, '../services/ads/call-attribution.js'), 'utf8');
    const arm = src.split('const phoneArm = ()')[1].split('let cursor')[0];
    // The office dialing the number back never creates or reuses a lead.
    expect(arm).toMatch(/NOT LIKE 'outbound%'/);
    // A call whose sid is a DIFFERENT live lead's originating sid is that
    // lead's call — sid dissent mirrors the settled-stamp precedence.
    expect(arm).toMatch(/lo\.twilio_call_sid = call_log\.twilio_call_sid/);
    expect(arm).toMatch(/whereNot\('lo\.id', leadId\)/);
    expect(arm).toMatch(/whereNull\('lo\.deleted_at'\)/);
    // An operator's explicit unlink (customer_link_override with a null
    // customer_id) is a durable dissent: the shared predicate rides the arm.
    expect(arm).toContain('.whereRaw(NOT_EXPLICITLY_UNLINKED_SQL)');
    expect(src).toContain("require('../../utils/call-link-override')");
  });
});

describe('callCarriesDurableLeadEvidence (codex P1 r18)', () => {
  const { callCarriesDurableLeadEvidence } = CallAttribution._private;

  test('accepts a durable lead-flavored extraction (string or object)', () => {
    expect(callCarriesDurableLeadEvidence(JSON.stringify({ call_type: 'new_inquiry' }))).toBe(true);
    expect(callCarriesDurableLeadEvidence({ is_lead: true })).toBe(true);
    // Omitted signals mirror isNonLeadCallContent's legacy behavior: the
    // veto only fires on an explicit non-lead classification.
    expect(callCarriesDurableLeadEvidence('{}')).toBe(true);
  });

  test('fails CLOSED on absent or unparseable extraction', () => {
    expect(callCarriesDurableLeadEvidence(null)).toBe(false);
    expect(callCarriesDurableLeadEvidence(undefined)).toBe(false);
    expect(callCarriesDurableLeadEvidence('')).toBe(false);
    expect(callCarriesDurableLeadEvidence('{broken')).toBe(false);
    expect(callCarriesDurableLeadEvidence('"a string"')).toBe(false);
  });

  test('refuses every explicit non-lead classification the processor vetoes on', () => {
    for (const t of ['existing_customer_scheduling', 'existing_customer_service', 'complaint', 'billing', 'wrong_number']) {
      expect(callCarriesDurableLeadEvidence(JSON.stringify({ call_type: t }))).toBe(false);
    }
    expect(callCarriesDurableLeadEvidence(JSON.stringify({ is_lead: false }))).toBe(false);
    expect(callCarriesDurableLeadEvidence(JSON.stringify({ is_spam: true }))).toBe(false);
  });
});

// ad_service_attribution.lead_id is ON DELETE SET NULL, so a hard-deleted
// lead orphans this call's row while it still occupies the partial
// UNIQUE(source_call_id) slot (pre-push P1 r22).
describe('orphaned provenance (NULL lead_id) in reconcileMovedCallAttributionRow', () => {
  const fs = require('fs');
  const path = require('path');
  const src = fs.readFileSync(path.join(__dirname, '../services/ads/call-attribution.js'), 'utf8');
  const fn = src.split('async function reconcileMovedCallAttributionRow')[1].split('\nasync function ')[0];

  test('a null fromLeadId is no longer refused outright', () => {
    expect(fn).toMatch(/if \(!callLogId\) return 'none';/);
    expect(fn).not.toMatch(/if \(!callLogId \|\| !fromLeadId\) return 'none';/);
    expect(fn).toMatch(/const orphanSource = fromLeadId == null;/);
  });

  test('the orphan arm matches IS NULL, never the uuid-vs-string trap', () => {
    expect(fn).toMatch(/if \(orphanSource\) qb\.whereNull\('lead_id'\);/);
    expect(fn).not.toMatch(/lead_id: String\(fromLeadId\)/);
  });

  test('the conditioned move re-applies the SAME identity predicate it locked', () => {
    const moveStmt = fn.split('.update({ lead_id: toLeadId')[0].slice(-260);
    expect(moveStmt).toMatch(/\.modify\(applySourceIdentity\)/);
  });

  test('an orphan that cannot transfer is RETIRED history-preservingly, never left holding the slot (codex P0 r25)', () => {
    // Both terminal arms (target-slot conflict, and no target at all) go
    // through the shared primitive, which demotes a history-bearing row to
    // legacy and deletes only a bare one — the blanket delete took
    // booked/completed revenue with it when the lead was hard-deleted.
    const retires = fn.match(/retireRowPreservingHistory\(dbc, oldRow\.id\)/g) || [];
    expect(retires).toHaveLength(2);
    expect(fn).not.toMatch(/whereNull\('lead_id'\)\.del\(\)/);
  });
});

// codex P0 r24 — the successor gates read MUTABLE state (the phone arm
// re-judges the customer's CURRENT pipeline_stage), so "no successor" is
// not proof the lead has none. Deleting is the irreversible direction.
describe('retire NEVER deletes accumulated funnel history', () => {
  const PHONE_LEAD = { id: 'lead-1', phone: '+19415550001', customer_id: null };

  beforeEach(() => {
    firstQueueByTable.call_log = [undefined]; // stamp arm misses
    firstQueueByTable.leads = [PHONE_LEAD, undefined];
    listQueueByTable.call_log = [[]]; // no successor survives the gates
  });

  test('a booked/completed row is DEMOTED to legacy (source_call_id NULL), not deleted', async () => {
    firstByTable.ad_service_attribution = {
      id: 'asa-1', funnel_stage: 'completed', booked_amount: '450.00', completed_revenue: '450.00',
    };

    const n = await CallAttribution.retireCallAttributionRow(mockDb, 'call-rejected', 'lead-1');

    expect(n).toBe(1);
    expect(deleteCalls.filter((d) => d.table === 'ad_service_attribution')).toHaveLength(0);
    const demote = updateCalls.find((u) => u.table === 'ad_service_attribution');
    expect(demote.row).toMatchObject({ source_call_id: null });
  });

  test('revenue alone (still stage lead) is enough to preserve the row', async () => {
    firstByTable.ad_service_attribution = {
      id: 'asa-2', funnel_stage: 'lead', booked_amount: '0', completed_revenue: '125.50',
    };

    await CallAttribution.retireCallAttributionRow(mockDb, 'call-rejected', 'lead-1');

    expect(deleteCalls.filter((d) => d.table === 'ad_service_attribution')).toHaveLength(0);
    expect(updateCalls.find((u) => u.table === 'ad_service_attribution').row)
      .toMatchObject({ source_call_id: null });
  });

  test('a bare history-free row still DELETES — the definitive unlink', async () => {
    firstByTable.ad_service_attribution = {
      id: 'asa-3', funnel_stage: 'lead', booked_amount: null, completed_revenue: null,
    };

    await CallAttribution.retireCallAttributionRow(mockDb, 'call-rejected', 'lead-1');

    expect(deleteCalls.filter((d) => d.table === 'ad_service_attribution')).toHaveLength(1);
    expect(updateCalls.filter((u) => u.table === 'ad_service_attribution')).toHaveLength(0);
  });
});

// codex P1 r29 — allocator-derived spend is NOT customer funnel history.
describe('ad_cost never counts as funnel history', () => {
  test('the metric list excludes ad_cost but keeps earned money and a real estimate', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(path.join(__dirname, '../services/ads/call-attribution.js'), 'utf8');
    const list = src.split('const FUNNEL_METRIC_COLS = [')[1].split('];')[0];
    // ad_cost is repopulated for every paid lead at stage 'lead', so a
    // rejected row would survive as legacy in the spend totals forever.
    expect(list).not.toMatch(/'ad_cost'/);
    expect(list).toMatch(/'estimate_amount'/);
    expect(list).toMatch(/'booked_amount'/);
    expect(list).toMatch(/'completed_revenue'/);
  });

  test('a rejected paid lead carrying ONLY allocated ad_cost still deletes', async () => {
    const PHONE_LEAD = { id: 'lead-1', phone: '+19415550001', customer_id: null };
    firstQueueByTable.call_log = [undefined];
    firstQueueByTable.leads = [PHONE_LEAD, undefined];
    listQueueByTable.call_log = [[]]; // no successor
    firstByTable.ad_service_attribution = {
      id: 'asa-cost', funnel_stage: 'lead', ad_cost: '12.40',
      estimate_amount: null, booked_amount: null, completed_revenue: null,
    };

    await CallAttribution.retireCallAttributionRow(mockDb, 'call-rejected', 'lead-1');

    expect(deleteCalls.filter((d) => d.table === 'ad_service_attribution')).toHaveLength(1);
    expect(updateCalls.filter((u) => u.table === 'ad_service_attribution')).toHaveLength(0);
  });
});

// codex P0 r30 — the history judgement and the delete must see the SAME row.
describe('retirement locks the row before judging it', () => {
  test('EVERY history read takes FOR UPDATE immediately before it', () => {
    // Unlocked, lead-funnel-bridge / ad-attribution-sync can land booked or
    // completed revenue between the read and the delete.
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(path.join(__dirname, '../services/ads/call-attribution.js'), 'utf8');
    const reads = src.match(/\.first\(\.\.\.HISTORY_ROW_COLS\)/g) || [];
    expect(reads.length).toBe(2); // the lead-scoped retire and the orphan helper
    const locked = src.match(/\.forUpdate\(\)\s*\n\s*\.first\(\.\.\.HISTORY_ROW_COLS\)/g) || [];
    expect(locked.length).toBe(reads.length);
  });
});

describe('recordCallPpcAttribution explicitCampaignId + campaignLinkBasis', () => {
  test('writes explicitCampaignId and campaignLinkBasis on insert and when backfilling NULL campaign_id', async () => {
    firstByTable.leads = { service_interest: 'Pest Control' };
    firstByTable.ad_service_attribution = undefined;
    const inserted = await CallAttribution.recordCallPpcAttribution({
      customerId: 'cust-1',
      leadId: 'lead-1',
      leadSource: 'google_lsa',
      leadSourceDetail: 'Local Services',
      campaignId: 'camp-lsa-uuid',
      campaignLinkBasis: 'lsa_account',
      sourceCallId: 'call-1',
    });
    expect(inserted).toEqual({ recorded: true, campaignId: 'camp-lsa-uuid' });
    expect(insertCalls[0].row).toMatchObject({
      campaign_id: 'camp-lsa-uuid',
      campaign_link_basis: 'lsa_account',
      lead_source: 'google_lsa',
    });

    insertCalls.length = 0;
    firstByTable.ad_service_attribution = {
      id: 'asa-1',
      lead_id: 'lead-1',
      lead_source: 'google_lsa',
      source_call_id: 'call-1',
      campaign_id: null,
      service_line: 'pest',
      specific_service: 'quarterly_pest',
      service_bucket: 'recurring',
      customer_id: 'cust-1',
    };
    const updated = await CallAttribution.recordCallPpcAttribution({
      customerId: 'cust-1',
      leadId: 'lead-1',
      leadSource: 'google_lsa',
      leadSourceDetail: 'Local Services',
      campaignId: 'camp-lsa-uuid',
      campaignLinkBasis: 'lsa_account',
      sourceCallId: 'call-1',
    });
    expect(updated).toEqual({ recorded: true, updated: true, campaignId: 'camp-lsa-uuid' });
    expect(updateCalls[0].row).toMatchObject({
      campaign_id: 'camp-lsa-uuid',
      campaign_link_basis: 'lsa_account',
    });
  });
});
