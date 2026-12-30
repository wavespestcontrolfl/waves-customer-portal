'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { WAVEGUARD } = require('../../../server/services/pricing-engine/constants');
const { etDateString, addETDays } = require('../../../server/utils/datetime-et');
const { insertVisit } = require('../fixtures');

const day = (offset) => etDateString(addETDays(new Date(), offset));
const REASON = { reasonCode: 'price' };
const LAWN = { ...REASON, families: ['lawn_care'] };
// The price before any plan discount, and what each plan makes of it (rounded to the cent).
const GROSS = { pest: 90, lawn: 70 };
const priced = (gross, tier) => Math.round(gross * (1 - WAVEGUARD.tiers[tier].discount) * 100) / 100;

function helpers(ctx) {
  const { page, db, baseUrl, json } = ctx;
  const as = (token) => (token ? { Authorization: `Bearer ${token}` } : {});
  const post = (id, path, data, token = ctx.adminToken) => page.request.post(`${baseUrl}/api/admin/customers/${id}/${path}`, { headers: as(token), data });
  const update = (id, data, token = ctx.adminToken) => page.request.put(`${baseUrl}/api/admin/customers/${id}`, { headers: as(token), data });
  const preview = async (id, data) => json(await post(id, 'cancel-plan/preview', data));
  const customer = (id) => db('customers').where({ id }).first();
  const visits = async (id) => Object.fromEntries((await db('scheduled_services').where({ customer_id: id })).map((row) => [row.id, [row.status, Number(row.estimated_price)]]));
  const cancellations = async (id) => [(await db('service_requests').where({ customer_id: id, category: 'cancellation' })).length, (await db('cancellation_cases').where({ customer_id: id })).length];
  const texts = (phone) => fs.readFileSync(ctx.captureFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((entry) => entry.kind === 'sms' && entry.to === phone);
  return { post, update, preview, customer, visits, cancellations, texts };
}

async function seedPlans(ctx) {
  const { db, fixture: f } = ctx;
  const lawn = await db('services').where({ service_key: 'lawn_care_recurring', is_active: true }).first();
  assert.ok(lawn, 'Migrated recurring lawn catalog row is required');
  const rates = { pest: priced(GROSS.pest, 'silver'), lawn: priced(GROSS.lawn, 'silver') };
  const plan = { is_recurring: true, recurring_ongoing: true, technician_id: null };
  const pest = { ...plan, recurring_pattern: 'quarterly', estimatedPrice: rates.pest };
  const lawnCare = { ...plan, recurring_pattern: 'bimonthly', estimatedPrice: rates.lawn, service_id: lawn.id, service_type: lawn.name };
  await db('customers').where({ id: f.planCustomerId }).update({ billing_mode: 'per_application', waveguard_tier: 'Silver' });
  await db('customers').where({ id: f.duesCustomerId }).update({ billing_mode: 'monthly_membership', waveguard_tier: 'Silver', monthly_rate: rates.pest + rates.lawn });
  await db('customer_plan_rates').insert([
    { customer_id: f.duesCustomerId, family_key: 'pest_control', monthly_rate: rates.pest },
    { customer_id: f.duesCustomerId, family_key: 'lawn_care', monthly_rate: rates.lawn },
  ]);
  for (const [customerId, pestId, lawnId] of [
    [f.planCustomerId, f.planPestAppointmentId, f.planLawnAppointmentId], [f.duesCustomerId, f.duesPestAppointmentId, f.duesLawnAppointmentId],
  ]) {
    await insertVisit(db, f, { ...pest, id: pestId, customer_id: customerId, scheduledDate: day(10), windowStart: '08:00:00' });
    await insertVisit(db, f, { ...lawnCare, id: lawnId, customer_id: customerId, scheduledDate: day(20), windowStart: '11:00:00' });
  }
  return { rates, laterPest: { ...pest, id: f.planLaterPestAppointmentId, customer_id: f.planCustomerId, scheduledDate: day(100), windowStart: '08:00:00', recurring_parent_id: f.planPestAppointmentId } };
}

// Dropping lawn care from a two-service plan billed per visit: refused for the wrong person or a stale preview, then
// done once, with the kept service at the price of the lower plan.
async function downgradePerVisitPlan(ctx, h, { rates, laterPest }) {
  const { db, fixture: f, json } = ctx;
  const id = f.planCustomerId;
  const start = await h.visits(id);
  for (const [token, status] of [[ctx.techToken, 403], [null, 401]]) {
    assert.equal((await h.post(id, 'cancel-plan/preview', LAWN, token)).status(), status);
    assert.equal((await h.post(id, 'cancel-plan', LAWN, token)).status(), status);
    assert.equal((await h.update(id, { tier: 'Platinum' }, token)).status(), status);
  }
  const stale = await h.preview(id, LAWN);
  await insertVisit(db, f, laterPest);
  assert.equal((await json(await h.post(id, 'cancel-plan', { ...LAWN, previewFingerprint: stale.previewFingerprint }), 409)).code, 'preview_changed');
  const untouched = { ...start, [f.planLaterPestAppointmentId]: ['confirmed', rates.pest] };
  assert.deepEqual(await h.visits(id), untouched, 'A refused cancel changes no visit');
  assert.deepEqual(await h.cancellations(id), [0, 0]);

  const { previewFingerprint, impact } = await h.preview(id, LAWN);
  assert.deepEqual([impact.tierBefore, impact.tierAfter, impact.visitsCancelled], ['Silver', 'Bronze', 1]);
  const bronzePest = priced(GROSS.pest, 'bronze');
  assert.ok(bronzePest > rates.pest, 'The lower plan carries a smaller discount');
  assert.deepEqual(impact.perAppChanges.map((change) => [change.before, change.after]), [[rates.pest, bronzePest], [rates.pest, bronzePest]]);

  const textsBefore = h.texts(f.planPhone).length;
  const commit = () => h.post(id, 'cancel-plan', { ...LAWN, previewFingerprint });
  const statuses = (await Promise.all([commit(), commit()])).map((response) => response.status()).sort();
  assert.equal(statuses[0], 200);
  assert.ok([200, 409].includes(statuses[1]), `The second click is refused or repeats the answer (${statuses})`);
  const after = {
    [f.planPestAppointmentId]: ['confirmed', bronzePest], [f.planLaterPestAppointmentId]: ['confirmed', bronzePest],
    [f.planLawnAppointmentId]: ['cancelled', rates.lawn],
  };
  assert.deepEqual(await h.visits(id), after, 'Only lawn care is cancelled, and pest control moves to the price shown');
  assert.deepEqual(await h.cancellations(id), [1, 1]);
  const row = await h.customer(id);
  assert.deepEqual([row.waveguard_tier, row.active, row.pipeline_stage], ['Bronze', true, 'active_customer']);
  const sent = h.texts(f.planPhone).slice(textsBefore);
  assert.equal(sent.length, 1, 'One confirmation text');
  assert.ok(sent[0].body.includes('Lawn Care service is cancelled'), 'The text names the cancelled service');
  assert.ok(sent[0].body.includes(`Your Pest Control service continues at $${bronzePest} per application, starting with your next visit.`), 'The text names the new price');
  return statuses;
}

// The same downgrade for a customer on monthly dues: the bill becomes the kept service at the lower plan's price.
// Then the office picks another plan and price by hand.
async function downgradeAndRetierMonthlyPlan(ctx, h, { rates }) {
  const { db, fixture: f, json } = ctx;
  const id = f.duesCustomerId;
  const ledger = async () => (await db('customer_plan_rates').where({ customer_id: id })).map((row) => [row.family_key, Number(row.monthly_rate)]);
  const bronzePest = priced(GROSS.pest, 'bronze');
  const quiet = { ...LAWN, sendConfirmation: false };
  const { previewFingerprint, impact } = await h.preview(id, quiet);
  assert.deepEqual([impact.accountMonthlyBefore, impact.accountMonthlyAfter], [rates.pest + rates.lawn, bronzePest]);
  const done = await json(await h.post(id, 'cancel-plan', { ...quiet, previewFingerprint }));
  assert.deepEqual([done.confirmationRequested, done.errors || []], [false, []]);
  const repeat = await json(await h.post(id, 'cancel-plan', { ...quiet, previewFingerprint }));
  assert.equal(repeat.caseId, done.caseId, 'Repeating a finished cancel answers with the same case');
  assert.deepEqual(await h.cancellations(id), [1, 1]);
  let row = await h.customer(id);
  assert.deepEqual([row.waveguard_tier, Number(row.monthly_rate)], ['Bronze', bronzePest]);
  assert.deepEqual(await ledger(), [['pest_control', bronzePest]]);

  await json(await h.update(id, { tier: 'Gold', monthlyRate: 60 }));
  row = await h.customer(id);
  assert.deepEqual([row.waveguard_tier, row.waveguard_tier_source, Number(row.monthly_rate)], ['Gold', 'manual', 60]);
  const components = await ledger();
  assert.deepEqual([components.length, components[0][1]], [1, 60], 'The price split matches the new price');
}

// Ending what is left closes the account. No mail service runs here, so the confirmation email stays owed and staff can
// retry it: the old preview is refused, and a new one finishes the same case without a second text.
async function cancelWholePlan(ctx, h) {
  const { fixture: f, json } = ctx;
  const id = f.planCustomerId;
  const textsBefore = h.texts(f.planPhone).length;
  const { previewFingerprint, wholeAccount } = await h.preview(id, REASON);
  assert.equal(wholeAccount, true);
  const first = await json(await h.post(id, 'cancel-plan', { ...REASON, previewFingerprint }));
  assert.equal(first.visitsPulled, 2);
  assert.deepEqual(first.errors, ['confirmation_email_not_sent']);
  assert.equal((await json(await h.post(id, 'cancel-plan', { ...REASON, previewFingerprint }), 409)).code, 'preview_changed');
  const retry = await h.preview(id, REASON);
  assert.equal(retry.repairRetry, true);
  const again = await json(await h.post(id, 'cancel-plan', { ...REASON, previewFingerprint: retry.previewFingerprint }));
  assert.equal(again.caseId, first.caseId, 'The retry finishes the same case');
  const row = await h.customer(id);
  assert.deepEqual([row.active, row.pipeline_stage], [false, 'churned']);
  assert.ok(row.churned_at);
  assert.deepEqual([...new Set(Object.values(await h.visits(id)).map(([status]) => status))], ['cancelled']);
  assert.deepEqual(await h.cancellations(id), [2, 2]);
  assert.equal(h.texts(f.planPhone).length, textsBefore + 1, 'One text for the whole cancel, none for the retry');
}

module.exports = {
  name: 'office-plan-downgrade-tier-change-and-cancel',
  async run(ctx) {
    const { db, fixture: f } = ctx;
    const h = helpers(ctx);
    const own = [f.planCustomerId, f.duesCustomerId];
    const others = async () => ({
      customers: await db('customers').whereNotIn('id', own).orderBy('id').select('id', 'active', 'waveguard_tier', 'monthly_rate', 'pipeline_stage'),
      visits: await db('scheduled_services').whereNotIn('customer_id', own).orderBy('id').select('id', 'status', 'estimated_price'),
    });
    const before = await others();
    const seeded = await seedPlans(ctx);
    const doubleClick = await downgradePerVisitPlan(ctx, h, seeded);
    await downgradeAndRetierMonthlyPlan(ctx, h, seeded);
    await cancelWholePlan(ctx, h);
    assert.equal(h.texts(f.duesPhone).length, 0, 'A cancel with the confirmation off texts nobody');
    assert.equal((await db('invoices').whereIn('customer_id', own)).length, 0, 'No plan change bills the customer');
    assert.deepEqual(await others(), before, 'No other customer changes');
    return { doubleClickStatuses: doubleClick };
  },
};
