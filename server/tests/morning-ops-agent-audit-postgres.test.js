// Real migrated PostgreSQL, synthetic records, rolled back after every test: the "Agents" lines of the 5:30 AM email.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

const { randomUUID } = require('node:crypto');

let mockConnection;
jest.mock('../models/db', () => new Proxy((...args) => mockConnection(...args), {
  get(_target, key) {
    const value = mockConnection?.[key];
    return typeof value === 'function' ? value.bind(mockConnection) : value;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { runAgentAuditChecks } = require('../services/morning-ops-agent-audit');
const { loadRealAdYesterday } = require('../services/ads/lsa-simulation');
const { DEFAULT_CUSTOMER_ID } = require('../services/ads/google-lsa')._private;
const { _private: { runCheck } } = require('../services/morning-ops-audit-checks');

jest.setTimeout(120000);

postgres('what agents did, on real tables', () => {
  const NOW = new Date('2031-03-05T10:30:00Z'); // Wed 5:30 AM ET, far from other suites' rows
  const at = (hours) => new Date(Date.parse('2031-03-04T15:00:00Z') + hours * 3600000); // Tue 10 AM ET + hours
  let database;
  let trx;

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    if (!['localhost', '127.0.0.1'].includes(new URL(connection).hostname)) throw new Error('Use disposable CI or a private local QA database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => { trx = await database.transaction(); mockConnection = trx; });
  afterEach(async () => { await trx.rollback(); });
  afterAll(async () => { await database.destroy(); });

  async function customer(first) {
    const id = randomUUID();
    await trx('customers').insert({ id, first_name: first, last_name: 'Synthetic', phone: `+1202555${String(Math.floor(Math.random() * 9000) + 1000)}`, email: `${id}@example.invalid`, property_type: 'residential' });
    return id;
  }
  const lines = async (key) => {
    const checks = await runAgentAuditChecks(trx, NOW, runCheck);
    const check = checks.find((c) => c.key === key);
    expect([check.ok, check.error]).toEqual([true, null]);
    return check.meta.lines;
  };
  const autoMerge = async (fields = {}) => trx('customer_merge_journal').insert({
    winner_customer_id: await customer('Pat'), loser_customer_id: randomUUID(), loser_snapshot: '{}', tier: 'green', performed_by: 'auto:dedupe-cron', created_at: at(0), ...fields,
  });
  const audit = (action, metadata, hours, fields = {}) => trx('audit_log').insert({ actor_type: 'system', action, metadata: JSON.stringify(metadata), created_at: at(hours), ...fields });
  const activity = (action, metadata, hours, fields = {}) => trx('activity_log').insert({ action, description: 'x', metadata: JSON.stringify(metadata), created_at: at(hours), ...fields });
  const review = async (name) => {
    const [row] = await trx('google_reviews').insert({ google_review_id: randomUUID(), location_id: 'bradenton', reviewer_name: name, star_rating: 5 }).returning('id');
    return String(row.id ?? row);
  };

  test('only the app\'s own quotes of yesterday, each with its reason', async () => {
    const quote = (name, source, autoSend, sentAt = at(0)) => trx('estimates').insert({
      customer_name: name, source, status: 'sent', sent_at: sentAt, token: randomUUID().replace(/-/g, ''), estimate_data: JSON.stringify(autoSend ? { automation: { autoSend } } : {}),
    });
    await quote('Ann Web', 'lead_webhook', { attemptedAt: at(0), result: 'sent' });
    await quote('Bo Call', 'estimator_engine', { attemptedAt: at(1), result: 'sent' }, at(30)); // sent again later by a person
    await quote('Cy Person', 'lead_webhook', null);
    await quote('Di Failed', 'lead_webhook', { attemptedAt: at(0), result: 'not_sent' });
    await quote('Ed Older', 'lead_webhook', { attemptedAt: at(-40), result: 'sent' });
    await activity('moving_auto_estimate_sent', {}, 2, { customer_id: await customer('Flo') });
    expect(await lines('agents_acted')).toEqual(['Sent 3 quotes: Ann Web (web lead), Bo Call (promised on a call), Flo Synthetic (new home).']);
  });

  test('a draft bill, a lead email, a text and a Google review, by name', async () => {
    const [bill] = await trx('invoices').insert({ customer_id: await customer('Gil'), invoice_number: `SYN-${randomUUID().slice(0, 8)}`, total: 89, token: randomUUID().replace(/-/g, ''), status: 'sent' }).returning('id');
    await trx('agent_runs').insert({
      workflow_id: 'draft_invoice_auto_send', source_system: 'portal-auto-mode', source_run_id: `draft-inv:${bill.id ?? bill}`, lifecycle: 'terminal', result: 'succeeded', disposition: 'applied', created_at: at(0),
    });
    await trx('sms_log').insert({ direction: 'outbound', message_type: 'cold_text_auto_reply', message_body: 'x', status: 'delivered', from_phone: '+12025550199', to_phone: '+12025550177', created_at: at(0) });
    await activity('review_auto_replied', { reviewId: await review('Hal R'), googlePosted: true }, 0);
    await audit('lead_email.auto_reply_sent', {}, 0, { resource_type: 'email', resource_id: randomUUID() });
    expect(await lines('agents_acted')).toEqual([
      'Emailed 1 forgotten draft bill: Gil Synthetic $89.00.', 'Answered 1 text from a new number: number ending 0177.', 'Answered 1 lead email: no name.', 'Answered 1 Google review: Hal R (5 stars).',
    ]);
  });

  test('a merge by a person, or by Claude on his word, is not an agent\'s merge', async () => {
    await autoMerge();
    await autoMerge({ performed_by: 'owner via Claude', tier: 'manual' });
    expect(await lines('agents_acted')).toEqual(['Merged 1 duplicate customer: Pat Synthetic.']);
  });

  test('undone by a person counts only within 48 hours of the agent, and only yesterday', async () => {
    expect(await lines('agents_undone')).toEqual([]);
    await autoMerge({ created_at: at(-80), undone_at: at(0) }); // too long after
    await autoMerge({ created_at: at(-2), undone_at: at(-20) }); // not yesterday
    expect(await lines('agents_undone')).toEqual([]);
    await autoMerge({ created_at: at(-20), undone_at: at(0) });
    const [kept, changed] = [await review('Ida R'), await review('Jo R')];
    await activity('review_auto_replied', { reviewId: changed, source: 'auto', googlePosted: true }, -5);
    await activity('review_replied', { reviewId: changed, source: 'admin' }, 1);
    await activity('review_replied', { reviewId: kept, source: 'admin' }, 1); // no agent reply before it
    const fix = { proposal_id: randomUUID(), scope_type: 'customer', scope_id: await customer('Kay') };
    await audit('data_hygiene.proposal.apply', { ...fix, reviewed_via: 'auto' }, -3);
    await audit('data_hygiene.proposal.revert', { ...fix, reviewed_via: 'ui' }, 1);
    expect(await lines('agents_undone')).toEqual(['A person undid or changed what an agent did: customer merge (Pat Synthetic); review reply (Jo R); record fix (Kay Synthetic).']);
  });

  test('the real ad reads yesterday only, and says when the cost is not in', async () => {
    const now = new Date('2026-12-30T10:30:00Z');
    const account = DEFAULT_CUSTOMER_ID.replace(/-/g, '');
    await trx('ad_campaigns').where({ platform: 'google_lsa' }).del();
    const [campaign] = await trx('ad_campaigns').insert({ platform: 'google_lsa', campaign_name: 'Synthetic LSA', status: 'active', metadata: JSON.stringify({ lsa_customer_id: account }) }).returning('id');
    const day = (date, cost) => trx('ad_performance_daily').insert({ campaign_id: campaign.id ?? campaign, date, cost });
    await day('2026-12-28', 60);
    await day('2026-12-29', 42.5);
    const lead = (when) => trx('lsa_leads').insert({ google_lead_id: randomUUID(), account_id: account, lead_type: 'calls', charged: true, lead_created_at: when });
    await lead('2026-12-28T15:00:00Z');
    await lead('2026-12-29T15:00:00Z');
    const synced = (when) => trx('job_health').insert({ job_name: 'google-lsa-sync', last_success_at: when }).onConflict('job_name').merge();
    await synced('2026-12-29T11:10:00Z');
    expect(await loadRealAdYesterday({ conn: trx, now })).toEqual(['Local Services ad, Tue Dec 29: cost not in from Google yet, 1 paid call, 0 missed (1 not matched to our phone log yet), 0 new customers.']);
    await synced('2026-12-30T10:10:00Z');
    expect(await loadRealAdYesterday({ conn: trx, now })).toEqual([expect.stringContaining('Tue Dec 29: $43 spent, 1 paid call')]);
    expect(await loadRealAdYesterday({ conn: trx, now: new Date('2026-12-28T10:30:00Z') })).toEqual([]);
  });
});
