'use strict';
// Estimates that learn from the owner's price edits, on PostgreSQL: what is counted, when he is asked, and what his yes does.
const SKIP = !process.env.DATABASE_URL;

const db = require('../models/db');
const Learned = require('../services/learned-prices');
const { runLearnedPricesWeekly } = require('../services/learned-prices-weekly');
const { recordPreSendRevision, recordSentLearningEvent } = require('../services/estimate-learning');
const { executeLearnedPriceTool } = require('../services/intelligence-bar/learned-price-tools');

jest.setTimeout(60000);

const SETTING = 'estimate.learned_prices';
const GATES = ['GATE_ESTIMATE_LEARNED_PRICES', 'GATE_ESTIMATE_PRICE_RAISE', 'GATE_IB_PLATFORM'];
const ENGINE = { callLogId: '00000000-0000-4000-8000-000000000001', lane: 'yellow' };

(SKIP ? describe.skip : describe)('learned prices on PostgreSQL', () => {
  const ids = [];
  const env = {};
  let owner;
  let madeOwner = false;
  let settingBefore;

  const cards = () => db('ib_pending_actions').where({ tool_name: 'set_learned_price', requested_by: String(owner.id) });
  const clearCards = async () => {
    const tasks = await cards().pluck('task_id');
    await cards().del();
    await db('ib_tasks').whereIn('id', tasks.filter(Boolean)).del();
    await db('notifications').whereRaw("metadata->>'dedupeKey' = ?", [`approvals:${owner.id}`]).del();
  };

  // One AI draft with pest and lawn, saved again in the estimate tool with this lawn raise (0 = as calculated), then sent.
  async function sendDraft(raise, { engine = ENGINE, autoSent = false, edited = true } = {}) {
    const drafted = { engineInputs: { services: { pest: {}, lawn: {} } }, estimatorEngine: engine };
    const [row] = await db('estimates').insert({ source: 'estimator_engine', status: 'draft', customer_name: 'Fixture Learner', token: `fixture-learn-${Date.now()}-${Math.random()}`, estimate_data: JSON.stringify(drafted) }).returning('*');
    ids.push(row.id);
    if (!edited) return recordSentLearningEvent({ estimateId: row.id, sentRow: autoSent ? { ...row, estimate_data: { ...drafted, automation: { autoSend: { claimedAt: new Date().toISOString() } } } } : row });
    await recordPreSendRevision({ priorEstimate: row });
    const saved = { engineRequest: { profile: { homeSqFt: 2000, lotSqFt: 9000 }, selectedServices: ['PEST', 'LAWN'], options: raise ? { linePriceOverrides: { lawn_care: { raiseAmount: raise, reason: 'Hard access' } } } : {} } };
    return recordSentLearningEvent({ estimateId: row.id, sentRow: { ...row, estimate_data: saved } });
  }
  const confirm = async (input) => {
    const { _version } = await executeLearnedPriceTool('set_learned_price', input, { fullAccess: true });
    return executeLearnedPriceTool('set_learned_price', { ...input, confirmed: true, _verified_learned_price_version: _version }, { fullAccess: true });
  };
  const age = (days) => db('estimates').whereIn('id', ids).update({ created_at: db.raw(`created_at - interval '${days} days'`) });

  beforeAll(async () => {
    for (const gate of GATES) { env[gate] = process.env[gate]; process.env[gate] = 'true'; }
    settingBefore = await db('system_settings').where({ key: SETTING }).first();
    const { DEFAULT_FULL_ACCESS_EMAILS: [address] } = require('../services/intelligence-bar/ib-access');
    owner = await db('technicians').where({ role: 'admin', active: true }).whereRaw('lower(email) = ?', [address]).orderBy('created_at').first();
    if (!owner) { [owner] = await db('technicians').insert({ name: 'Fixture Owner', email: address, role: 'admin', active: true }).returning('*'); madeOwner = true; }
  });
  beforeEach(async () => {
    await db('estimates').whereIn('id', ids.splice(0)).del();
    await db('system_settings').where({ key: SETTING }).del();
    await clearCards();
  });
  afterAll(async () => {
    await db('estimates').whereIn('id', ids).del();
    await clearCards();
    await db('system_settings').where({ key: SETTING }).del();
    if (settingBefore) await db('system_settings').insert(settingBefore);
    if (madeOwner) await db('technicians').where({ id: owner.id }).del();
    for (const gate of GATES) { if (env[gate] === undefined) delete process.env[gate]; else process.env[gate] = env[gate]; }
    await db.destroy();
  });

  test('a sent draft records the raise on every repeating service it holds', async () => {
    expect((await sendDraft(6)).lineRaises).toEqual({ pest_control: 0, lawn_care: 6 });
    expect((await sendDraft(0, { edited: false })).lineRaises).toEqual({ pest_control: 0, lawn_care: 0 });
    expect(await Learned.raisesSent('lawn_care')).toEqual([0, 6]);
  });

  test('a draft that sent itself, or was not made from a call or text, is not counted', async () => {
    expect((await sendDraft(0, { edited: false, autoSent: true })).lineRaises).toBeUndefined();
    expect((await sendDraft(6, { engine: { lane: 'yellow' } })).lineRaises).toBeUndefined();
    expect(await Learned.raisesSent('lawn_care')).toEqual([]);
  });

  test('four raises out of seven ask once, and change nothing until he taps', async () => {
    for (const raise of [5, 0, 6, 8, 0, 7, 0]) await sendDraft(raise);
    expect(await runLearnedPricesWeekly()).toEqual({ asked: [{ line: 'lawn_care', to: 6 }] });
    const [card, ...others] = await cards();
    expect(others).toEqual([]);
    expect(card.params).toMatchObject({ service: 'lawn_care', raise_per_visit: 6 });
    expect(card.contract.plain).toMatchObject({ title: 'Start lawn $6 higher on AI drafts?',
      rows: [{ label: 'Your edits', value: 'Raised on 4 of 7, by $5 to $8' }, { label: 'Now', value: 'The calculated price' }, { label: 'New', value: '$6 above the calculated price each visit' }] });
    expect(await Learned.approvedRaises()).toEqual({});
    expect(await runLearnedPricesWeekly()).toEqual({ asked: [] });
  });

  test('after a no, the same edits are not asked about again; four new ones are', async () => {
    for (const raise of [6, 6, 6, 6]) await sendDraft(raise);
    expect((await runLearnedPricesWeekly()).asked).toHaveLength(1);
    await cards().update({ status: 'cancelled' });
    expect((await runLearnedPricesWeekly()).asked).toEqual([]);
    for (const raise of [6, 6, 6, 6]) await sendDraft(raise);
    expect((await runLearnedPricesWeekly()).asked).toHaveLength(1);
  });

  test('edits older than 90 days do not count', async () => {
    for (const raise of [6, 6, 6, 6]) await sendDraft(raise);
    await age(91);
    expect((await runLearnedPricesWeekly()).asked).toEqual([]);
  });

  test('his yes is what new drafts start at, and leaving it alone never raises it again', async () => {
    expect(await confirm({ service: 'lawn_care', raise_per_visit: 6 })).toMatchObject({ success: true });
    expect(await Learned.approvedRaises()).toEqual({ lawn_care: 6 });
    for (const raise of [6, 6, 6, 6, 6]) await sendDraft(raise);
    expect((await runLearnedPricesWeekly()).asked).toEqual([]);
    for (const raise of [0, 0, 0, 0, 0, 0]) await sendDraft(raise);
    expect((await runLearnedPricesWeekly()).asked).toEqual([{ line: 'lawn_care', to: 0 }]);
    expect(await confirm({ service: 'lawn_care', raise_per_visit: 0 })).toMatchObject({ success: true });
    expect(await Learned.approvedRaises()).toEqual({});
  });

  test('a card whose "now" is out of date saves nothing, and only the owner login may save', async () => {
    const stale = { service: 'lawn_care', raise_per_visit: 9, confirmed: true, _verified_learned_price_version: { from: 4 } };
    expect(await executeLearnedPriceTool('set_learned_price', stale, { fullAccess: true })).toMatchObject({ code: 'preview_changed' });
    expect(await executeLearnedPriceTool('set_learned_price', { ...stale, _verified_learned_price_version: { from: 0 } }, {})).toMatchObject({ code: 'permission_denied' });
    expect(await Learned.approvedRaises()).toEqual({});
  });

  test('switched off, an approved raise is not used and nobody is asked', async () => {
    await confirm({ service: 'lawn_care', raise_per_visit: 6 });
    process.env.GATE_ESTIMATE_LEARNED_PRICES = 'false';
    try {
      expect(await Learned.approvedRaises()).toEqual({});
      expect(await runLearnedPricesWeekly()).toEqual({ skipped: 'gate_off' });
    } finally { process.env.GATE_ESTIMATE_LEARNED_PRICES = 'true'; }
  });
});
