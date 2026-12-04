/**
 * Follow-up emails omit pricing and monthly averages (owner 2026-12-03, "remove price from all"):
 * customers click through to the estimate page/PDF to see prices, while the
 * PDF provider-boundary fence and retry rails in sendDualChannel stay intact.
 */
const NOTE_BLOCKS = [
  { type: 'details', rows: [{ label: 'Estimate', value: '{{price_summary}}' }] },
  { type: 'paragraph', content: '{{estimate_average_note}}' },
];
const mockTemplate = { activeVersion: { blocks: NOTE_BLOCKS, text_body: null } };
jest.mock('../models/db', () => {
  const mockDb = jest.fn();
  mockDb.raw = jest.fn((expr) => expr);
  mockDb.fn = { now: jest.fn(() => 'NOW()') };
  // The final send check reads from one snapshot transaction.
  mockDb.transaction = jest.fn(async (fn) => fn(mockDb));
  return mockDb;
});
jest.mock('../config/feature-gates', () => ({ isEnabled: jest.fn(() => false) }));
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: jest.fn(async () => ({ sent: true })) }));
jest.mock('../services/email-template-library', () => ({
  sendTemplate: jest.fn(async () => ({ sent: true })),
  loadTemplateByKey: jest.fn(async () => ({ template: { status: 'active' }, activeVersion: mockTemplate.activeVersion })),
  redactEmailAddresses: (s) => String(s || ''),
}));
jest.mock('../services/short-url', () => ({ shortenOrPassthrough: jest.fn(async (url, opts = {}) => `https://short.test/${opts.channel}`) }));
jest.mock('../routes/admin-sms-templates', () => ({ getTemplate: jest.fn(async () => 'SMS body'), isTemplateActive: jest.fn(async () => true) }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/estimate-conversion-guard', () => ({ customerConvertedSince: jest.fn(async () => ({ converted: false })) }));
jest.mock('../services/estimate-lead-linkage', () => ({ leadIdForEstimate: jest.fn(async () => 'lead-9') }));
const mockPdf = { copy: { attachments: [], payload: {} } };
jest.mock('../services/estimate-email-pdf', () => ({
  openEstimateEmailPdf: jest.fn(async () => mockPdf.copy),
}));
const mockBilling = { ctx: { billsPerApplication: true, livePricing: null } };
jest.mock('../services/estimate-proposal-billing', () => ({
  resolveProposalBillingContext: jest.fn(async () => mockBilling.ctx),
}));

const db = require('../models/db');
const EmailTemplates = require('../services/email-template-library');
const EstimateFollowUp = require('../services/estimate-follow-up');
const { _private } = EstimateFollowUp;

const NOW = new Date('2026-06-10T15:00:00Z');
const H = 3600000;
const DAY = 24 * H;

const pestBundle = { frequencies: [{ key: 'quarterly', perTreatment: 94, visitsPerYear: 4, monthly: 31.33, annual: 376 }] };
const multiBundle = {
  combinedRecurring: { waveGuardDiscountPct: 0.1 },
  frequencies: [{
    key: 'quarterly', monthly: 72.3, annual: 867.6,
    perServiceTreatments: [
      { label: 'Lawn Care', service: 'lawn_care', displayPrice: 56.4, visitsPerYear: 9, monthly: 42.3 },
      { label: 'Pest Control', service: 'pest_control', displayPrice: 90, visitsPerYear: 4, monthly: 30 },
    ],
  }],
};
const row = (overrides = {}) => ({
  id: 'est-1', status: 'sent', category: 'RESIDENTIAL', customer_id: 'cust-1', customer_name: 'Taylor Doe',
  customer_phone: '+19415550100', customer_email: 'taylor@example.com', token: 'tok-xyz', service_interest: 'Pest Control',
  address: '1 Main St', monthly_total: '31.33', annual_total: '376.00', onetime_total: '0',
  sent_at: new Date(NOW.getTime() - 30 * H), viewed_at: null, created_at: new Date(NOW.getTime() - 31 * H),
  expires_at: new Date(NOW.getTime() + 2 * DAY),
  estimate_data: { sendSnapshot: { pricingBundle: pestBundle } },
  ...overrides,
});
const multiRow = (overrides = {}) => row({
  service_interest: 'Lawn + Pest', monthly_total: '72.30', annual_total: '867.60', onetime_total: '99',
  estimate_data: { sendSnapshot: { pricingBundle: multiBundle } }, ...overrides,
});

let candidate; // the row the stage query returns, and the fresh read returns
let freshOverride;
let stageWanted;

function stageOf(calls) {
  const where = calls.filter((c) => c[0] === 'where');
  if (calls.some((c) => c[0] === 'whereBetween')) return 'expiring';
  const status = where.find((c) => c[1] && typeof c[1] === 'object' && c[1].status)?.[1].status;
  if (status === 'sent') return 'unviewed';
  if (status === 'viewed') {
    const lt = where.find((c) => c[1] === 'viewed_at' && c[2] === '<');
    const age = lt ? NOW.getTime() - new Date(lt[3]).getTime() : 0;
    return age > 4 * DAY ? 'final' : 'viewed';
  }
  return null;
}

function makeBuilder(table) {
  const calls = [];
  const b = {};
  for (const m of ['join', 'whereIn', 'whereNotIn', 'whereNotNull', 'whereNull', 'whereNot', 'where', 'whereBetween', 'select', 'groupBy', 'max', 'as', 'orderBy', 'orWhereNull', 'andWhere', 'whereNotExists', 'whereRaw', 'distinctOn']) {
    b[m] = jest.fn((...args) => { calls.push([m, ...args]); return b; });
  }
  b.first = jest.fn(() => { b._mode = 'first'; return b; });
  b.update = jest.fn(() => { b._mode = 'update'; return b; });
  b.then = (resolve, reject) => {
    let value;
    if (table !== 'estimates') value = b._mode === 'first' ? undefined : (b._mode === 'update' ? 1 : []);
    else if (b._mode === 'update') value = 1;
    else if (b._mode === 'first') value = freshOverride === undefined ? candidate : freshOverride;
    else value = stageOf(calls) === stageWanted ? [candidate] : [];
    return Promise.resolve(value).then(resolve, reject);
  };
  b.catch = (onRejected) => b.then(undefined, onRejected);
  return b;
}

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] }).setSystemTime(NOW);
  jest.clearAllMocks();
  mockBilling.ctx = { billsPerApplication: true, livePricing: null };
  mockPdf.copy = { attachments: [], payload: {} };
  mockTemplate.activeVersion = { id: 'ver-1', blocks: NOTE_BLOCKS, text_body: null };
  candidate = row();
  freshOverride = undefined;
  stageWanted = 'unviewed';
  db.mockImplementation((table) => makeBuilder(table));
});
afterEach(() => { jest.useRealTimers(); });

const STAGES = [
  ['unviewed', 'estimate.unviewed_followup', (r) => r],
  ['viewed', 'estimate.viewed_followup', (r) => ({ ...r, status: 'viewed', viewed_at: new Date(NOW.getTime() - 50 * H) })],
  ['final', 'estimate.followup_final', (r) => ({ ...r, status: 'viewed', viewed_at: new Date(NOW.getTime() - 5.5 * DAY) })],
  ['expiring', 'estimate.expiring_notice', (r) => r],
];

async function runStage(stage, mutate, makeRow = row) {
  stageWanted = stage;
  candidate = mutate(makeRow());
  EmailTemplates.sendTemplate.mockClear();
  await EstimateFollowUp.checkAll();
  return EmailTemplates.sendTemplate.mock.calls.map((c) => c[0]).find((a) => a.templateKey);
}

describe.each(STAGES)('%s stage (%s)', (stage, templateKey, mutate) => {
  test('single service: follow-up email omits price_summary and estimate_average_note so customer clicks through', async () => {
    const sent = await runStage(stage, mutate);
    expect(sent.templateKey).toBe(templateKey);
    expect(sent.payload).not.toHaveProperty('price_summary');
    expect(sent.payload).not.toHaveProperty('estimate_average_note');
    expect(JSON.stringify(sent.payload)).not.toContain('$');
  });

  test('multi service: follow-up email omits bundle/setup dollar amounts too', async () => {
    const sent = await runStage(stage, mutate, multiRow);
    expect(sent.templateKey).toBe(templateKey);
    expect(sent.payload).not.toHaveProperty('price_summary');
    expect(sent.payload).not.toHaveProperty('estimate_average_note');
    expect(JSON.stringify(sent.payload)).not.toContain('$');
  });
});

describe('withMonthlyAverage and withAverageEmail passthroughs (price-free follow-ups)', () => {
  test('withMonthlyAverage returns payload untouched for all estimate types and statuses', async () => {
    for (const est of [row(), multiRow(), row({ category: 'COMMERCIAL' }), row({ status: 'accepted' })]) {
      const payload = _private.estimateEmailPayload(est, 'Taylor', 'https://x.test');
      expect(payload).not.toHaveProperty('price_summary');
      expect(await _private.withMonthlyAverage(payload, est, 'estimate.unviewed_followup')).toBe(payload);
    }
  });

  test('withAverageEmail returns email spec unchanged without versionId or pricing notes', async () => {
    const plain = { templateKey: 'estimate.unviewed_followup', stage: 'unviewed', payload: _private.estimateEmailPayload(row(), 'Taylor', 'https://x.test') };
    const out = await _private.withAverageEmail(plain, row());
    expect(out).toBe(plain);
    expect(out).not.toHaveProperty('versionId');
    expect(out.payload).not.toHaveProperty('price_summary');
    expect(out.payload).not.toHaveProperty('estimate_average_note');
  });
});

describe('sendDualChannel PDF handoff and retry rails (price-free follow-ups)', () => {
  const KEY = 'estimate.unviewed_followup';
  const checkOf = async (handoff) => {
    let check;
    const verdict = await handoff(async (_database, providerCheck) => { check = providerCheck; });
    expect(verdict).toEqual({ ok: true });
    return check;
  };
  const installedHandoff = async (email) => {
    EmailTemplates.sendTemplate.mockClear();
    await _private.sendDualChannel(row(), { sms: null, email });
    return EmailTemplates.sendTemplate.mock.calls[0][0].withProviderHandoff;
  };

  test('a PDF-only email keeps the PDF handoff, with the checkout check composed after it', async () => {
    const pdfCheck = jest.fn(async () => ({ ok: true }));
    const pdfHandoff = jest.fn(async (dispatch) => { await dispatch(undefined, pdfCheck); return { ok: true }; });
    mockPdf.copy = { attachments: [], payload: {}, withProviderHandoff: pdfHandoff };
    const email = { templateKey: KEY, stage: 'unviewed', payload: _private.estimateEmailPayload(row(), 'Taylor', 'https://x.test') };
    const check = await checkOf(await installedHandoff(await _private.withAverageEmail(email, row())));
    expect(pdfHandoff).toHaveBeenCalledTimes(1);
    await expect(check()).resolves.toEqual({ ok: true });
    expect(pdfCheck).toHaveBeenCalledTimes(1);
  });

  test('follow-up email categories exclude monthly_average tag', async () => {
    await runStage('unviewed', (r) => r);
    expect(EmailTemplates.sendTemplate.mock.calls[0][0].categories).toEqual(['estimate_followup', 'estimate_followup_unviewed']);
  });

  test('a vetoed send (no text went out) takes the existing abort path: counters stay, the stage claim is released', async () => {
    require('../routes/admin-sms-templates').getTemplate.mockResolvedValueOnce(null);
    stageWanted = 'unviewed';
    candidate = row();
    EmailTemplates.sendTemplate.mockResolvedValueOnce({ sent: false, aborted: true, boundaryBlocked: true, reason: 'provider_boundary_blocked' });
    await EstimateFollowUp.checkAll();
    const updates = db.mock.results.map((r) => r.value).flatMap((b) => b?.update?.mock?.calls || []).map((c) => c[0]);
    expect(updates.some((u) => u && u.follow_up_count)).toBe(false);
    expect(updates).toContainEqual({ followup_unviewed_sent: false });
  });

  test.each([
    ['a thrown provider rejection', () => EmailTemplates.sendTemplate.mockRejectedValueOnce(Object.assign(new Error('SendGrid 400'), { status: 400 }))],
    ['a rejected result row', () => EmailTemplates.sendTemplate.mockResolvedValueOnce({ sent: false, aborted: false, reason: 'provider_rejected' })],
  ])('sendDualChannel with no text reports not attempted on %s, so the stage claim is released for the next sweep', async (_name, arrange) => {
    arrange();
    const email = { templateKey: KEY, stage: 'unviewed', payload: _private.estimateEmailPayload(row(), 'Taylor', 'https://x.test') };
    expect(await _private.sendDualChannel(row(), { sms: null, email })).toBe(false);
  });

  test('through checkAll: a provider rejection with no text releases the stage and bumps no counter', async () => {
    require('../routes/admin-sms-templates').getTemplate.mockResolvedValueOnce(null);
    stageWanted = 'unviewed';
    candidate = row();
    EmailTemplates.sendTemplate.mockRejectedValueOnce(Object.assign(new Error('SendGrid 400'), { status: 400 }));
    await EstimateFollowUp.checkAll();
    const updates = db.mock.results.map((r) => r.value).flatMap((b) => b?.update?.mock?.calls || []).map((c) => c[0]);
    expect(updates.some((u) => u && u.follow_up_count)).toBe(false);
    expect(updates).toContainEqual({ followup_unviewed_sent: false });
    EmailTemplates.sendTemplate.mockResolvedValueOnce({ sent: true });
    await EstimateFollowUp.checkAll();
    expect(EmailTemplates.sendTemplate.mock.calls.filter((c) => c[0].templateKey).map((c) => c[0].idempotencyKey)).toEqual([
      'estimate_followup_unviewed:est-1', 'estimate_followup_unviewed:est-1',
    ]);
  });
});

describe('application months in the follow-ups (omitted from emails so customer clicks through)', () => {
  const est1185 = (overrides = {}) => row({
    service_interest: 'Pest + Mosquito', monthly_total: '113.10', annual_total: '1357.20', onetime_total: '0',
    ...overrides,
  });

  test.each(STAGES)('%s: EST-2026-1185 follow-up email omits price_summary and estimate_average_note', async (stage, templateKey, mutate) => {
    const sent = await runStage(stage, mutate, est1185);
    expect(sent.templateKey).toBe(templateKey);
    expect(sent.payload).not.toHaveProperty('price_summary');
    expect(sent.payload).not.toHaveProperty('estimate_average_note');
  });
});
