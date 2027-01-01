// Recorded annual prepay must commit its receipt job with the payment.
// The route and queue insert are real; database and delivery are isolated.
jest.mock('../models/db', () => {
  const db = jest.fn();
  db.fn = { now: () => new Date() };
  db.raw = jest.fn((sql) => sql);
  db.schema = { hasTable: jest.fn(async () => true) };
  db.transaction = jest.fn();
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/receipt-round', () => ({
  ...jest.requireActual('../services/receipt-round'),
  autoReceiptEmailKey: jest.fn(async (id) => `receipt_email_auto:${id}`),
}));
jest.mock('../services/audit-log', () => ({ recordAuditEvent: jest.fn(async () => {}) }));
jest.mock('../routes/estimate-public', () => ({ acceptanceServiceLists: jest.fn() }));
jest.mock('../services/lead-scorer', () => ({}));
jest.mock('../services/pipeline-manager', () => ({}));
jest.mock('../services/photos', () => ({}));
jest.mock('../services/account-membership-email', () => ({}));
jest.mock('../services/contracts', () => ({}));
jest.mock('../services/customer-credit', () => ({}));
jest.mock('../services/secure-appointment-plans', () => ({
  findDirectRodentSetupObligationForCoverage: jest.fn(async () => null),
}));
jest.mock('../services/billing-pause', () => ({ maybeResumeBillingPauseOnPayment: jest.fn(async () => {}) }));
jest.mock('../services/invoice', () => ({
  create: jest.fn(async ({ database, customerId, lineItems }) => {
    const [invoice] = await database('invoices').insert({
      id: 'invoice-1', invoice_number: 'TEST-ANNUAL', customer_id: customerId,
      total: lineItems[0].unit_price, status: 'draft',
    }).returning('*');
    return invoice;
  }),
  sendReceipt: jest.fn(),
}));
jest.mock('../services/invoice-email', () => ({ sendReceiptEmail: jest.fn() }));
// The retired-plan gate reads the real cadence inference (codex r17 P1);
// term creation stays faked.
jest.mock('../services/annual-prepay-renewals', () => ({
  inferCoverageCadence: (...args) => jest.requireActual('../services/annual-prepay-renewals').inferCoverageCadence(...args),
  serviceMatchesCoverage: (...args) => jest.requireActual('../services/annual-prepay-renewals').serviceMatchesCoverage(...args),
  normalizeCoverageServiceType: (...args) => jest.requireActual('../services/annual-prepay-renewals').normalizeCoverageServiceType(...args),
  createTermForAnnualPrepay: jest.fn(async ({ conn, customerId, prepayInvoiceId, prepayAmount, termStart, termEnd }) => {
    const [term] = await conn('annual_prepay_terms').insert({
      id: 'term-1', customer_id: customerId, prepay_invoice_id: prepayInvoiceId,
      prepay_amount: prepayAmount, term_start: termStart, term_end: termEnd, status: 'active',
    }).returning('*');
    return term;
  }),
}));
jest.mock('../services/service-library', () => ({
  retiredServicesNotHeldBy: jest.fn(async () => []),
}));
jest.mock('../services/receipt-delivery-queue', () => ({
  ...jest.requireActual('../services/receipt-delivery-queue'),
  scheduleReceiptDeliveryDrain: jest.fn(),
}));

const db = require('../models/db');
const { gates } = require('../config/feature-gates');
const InvoiceService = require('../services/invoice');
const { sendReceiptEmail } = require('../services/invoice-email');
const { scheduleReceiptDeliveryDrain, processReceiptDeliveryJob } = require('../services/receipt-delivery-queue');
const { checkSendWindow } = require('../services/messaging/validators/send-window');
const { maybeResumeBillingPauseOnPayment } = require('../services/billing-pause');
const { recordAuditEvent } = require('../services/audit-log');
const { retiredServicesNotHeldBy } = require('../services/service-library');
const { retiredSaleKeyForLabel } = require('../services/pricing-engine/retired-sale-catalog');
const router = require('../routes/admin-customers');
const route = router.stack.find((layer) => layer.route?.path === '/:id/annual-prepay' && layer.route.methods.post);
const handler = route.route.stack.at(-1).handle;
const originalGate = gates.recordedAnnualPrepayReceipt;

let committed;
let transactionWrites;
let queueError;
let commitError;
let events;

// Only the columns/operations this route uses; transaction writes live in a
// separate snapshot until commit. This is not PostgreSQL verification.
function table(rows, name) {
  if (!rows[name]) throw new Error(`Unexpected table: ${name}`);
  const q = {};
  let selected = rows[name];
  let result = selected;
  q.where = (condition) => {
    if (condition && typeof condition === 'object') {
      selected = selected.filter((row) => Object.entries(condition).every(([key, value]) => row[key] === value));
    }
    result = selected;
    return q;
  };
  q.whereNotIn = (col, vals) => {
    const blocked = new Set(vals || []);
    selected = selected.filter((row) => !blocked.has(row[col]));
    result = selected;
    return q;
  };
  q.whereNull = () => q;
  q.forUpdate = () => q;
  q.select = () => q;
  q.orderBy = () => q;
  q.first = async () => selected[0] || null;
  q.update = (values) => {
    for (const row of selected) Object.assign(row, values);
    result = selected;
    return q;
  };
  q.insert = (values) => {
    if (name === 'receipt_delivery_jobs' && queueError) throw queueError;
    const row = { id: `${name}-1`, ...values };
    rows[name].push(row);
    result = [row];
    events.push(`insert:${name}`);
    return q;
  };
  q.onConflict = () => q;
  q.ignore = () => q;
  q.merge = () => q;
  q.returning = async () => result;
  q.then = (resolve, reject) => Promise.resolve(result).then(resolve, reject);
  q.catch = (reject) => Promise.resolve(result).catch(reject);
  return q;
}

beforeEach(() => {
  jest.clearAllMocks();
  gates.recordedAnnualPrepayReceipt = true;
  queueError = null;
  commitError = null;
  events = [];
  committed = {
    check_deposits: [],
    check_deposit_invoices: [],
    customers: [{ id: 'customer-1', monthly_rate: null, deleted_at: null }],
    // Sign-before-pay overlap check (termite annual-plan restructure):
    // lockAndAssertNoAnnualPrepayOverlap now also queries estimates for an
    // awaiting-signature termite annual plan — empty here since this
    // route's flow never involves one.
    estimates: [],
    'estimates as e': [],
    scheduled_services: [],
    invoices: [], payments: [], annual_prepay_terms: [], activity_log: [], receipt_delivery_jobs: [],
  };
  db.mockImplementation((name) => {
    if (name === 'receipt_delivery_jobs') throw new Error('Receipt enqueue escaped the payment transaction');
    return table(committed, name);
  });
  db.transaction.mockImplementation(async (callback) => {
    transactionWrites = structuredClone(committed);
    const trx = (name) => table(transactionWrites, name);
    trx.fn = db.fn;
    trx.raw = jest.fn(async () => ({}));
    trx.transaction = async (inner) => inner(trx);
    await callback(trx);
    if (commitError) throw commitError;
    committed = transactionWrites;
    events.push('commit');
  });
  scheduleReceiptDeliveryDrain.mockImplementation(() => {
    expect(committed.invoices[0].status).toBe('paid');
    expect(committed.payments).toHaveLength(1);
    expect(committed.receipt_delivery_jobs).toHaveLength(1);
    events.push('drain');
  });
});

afterAll(() => { gates.recordedAnnualPrepayReceipt = originalGate; });

async function recordPrepay(overrides = {}) {
  const req = {
    params: { id: 'customer-1' }, technicianId: 'admin-1', get: () => 'test',
    body: {
      amount: 420, visitCount: 4, serviceType: 'Quarterly Pest Control', coverageCadence: 'quarterly',
      method: 'cash', termStart: '2030-01-10', termEnd: '2031-01-10', ...overrides,
    },
  };
  const res = { status: jest.fn(), json: jest.fn() };
  res.status.mockReturnValue(res);
  const next = jest.fn();
  await handler(req, res, next);
  return { res, next };
}

test.each(['cash', 'check', 'card_present', 'zelle', 'venmo', 'paypal', 'other'])(
  '%s: records payment and queues one receipt before commit; drains after commit', async (method) => {
    const { res, next } = await recordPrepay({ method });
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      success: true, invoice: expect.objectContaining({ status: 'paid', total: 420, payment_method: method }),
    }));
    expect(committed.receipt_delivery_jobs).toEqual([expect.objectContaining({
      invoice_id: 'invoice-1', stripe_payment_intent_id: null, source: 'customer360_annual_prepay',
      status: 'queued', customer_initiated: false,
    })]);
    expect(events.indexOf('insert:payments')).toBeLessThan(events.indexOf('insert:receipt_delivery_jobs'));
    expect(events.indexOf('insert:receipt_delivery_jobs')).toBeLessThan(events.indexOf('commit'));
    expect(events.indexOf('commit')).toBeLessThan(events.indexOf('drain'));
    expect(scheduleReceiptDeliveryDrain).toHaveBeenCalledTimes(1);
    expect(InvoiceService.sendReceipt).not.toHaveBeenCalled();
    expect(sendReceiptEmail).not.toHaveBeenCalled();
  },
);

test('an after-hours admin entry holds its receipt SMS until 8 AM ET without losing the email', async () => {
  const originalSendWindow = gates.smsSendWindow;
  gates.smsSendWindow = true;
  jest.useFakeTimers().setSystemTime(new Date('2030-01-11T02:00:00Z')); // Jan 10, 9 PM ET
  try {
    await recordPrepay();
    const job = committed.receipt_delivery_jobs[0];
    committed.notification_prefs = [];
    db.mockImplementation((name) => table(committed, name));
    // Exercise the real queue and window validator; no provider is called.
    InvoiceService.sendReceipt.mockImplementationOnce(async (_invoiceId, options) => {
      const decision = checkSendWindow({
        channel: 'sms', audience: 'customer', entryPoint: 'invoice_receipt_sms',
        customerInitiated: options.customerInitiated,
      });
      return { ...decision, sent: decision.ok };
    });
    sendReceiptEmail.mockResolvedValueOnce({ ok: true });

    await processReceiptDeliveryJob({ ...job, attempts: 1 });

    expect(job).toMatchObject({
      status: 'retry_scheduled',
      sms_result: { sent: false, code: 'QUIET_HOURS_HOLD' },
      email_result: { ok: true },
      next_attempt_at: new Date('2030-01-11T13:00:00Z'), // Jan 11, 8 AM ET
      attempts: 'GREATEST(attempts - 1, 0)',
    });
    expect(sendReceiptEmail).toHaveBeenCalledTimes(1);
  } finally {
    gates.smsSendWindow = originalSendWindow;
    jest.useRealTimers();
  }
});

test('gate off records the payment without a receipt job or delivery nudge', async () => {
  gates.recordedAnnualPrepayReceipt = false;
  const { res, next } = await recordPrepay();
  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(201);
  expect(committed.payments).toHaveLength(1);
  expect(committed.receipt_delivery_jobs).toHaveLength(0);
  expect(scheduleReceiptDeliveryDrain).not.toHaveBeenCalled();
});

test.each(['queue', 'commit'])('%s failure rolls back payment, coverage and receipt; never starts delivery', async (failure) => {
  const error = new Error(`${failure} unavailable`);
  if (failure === 'queue') queueError = error;
  else commitError = error;
  const { res, next } = await recordPrepay();
  expect(next).toHaveBeenCalledWith(error);
  expect(res.status).not.toHaveBeenCalled();
  for (const name of ['invoices', 'payments', 'annual_prepay_terms', 'receipt_delivery_jobs']) {
    expect(committed[name]).toHaveLength(0);
  }
  expect(scheduleReceiptDeliveryDrain).not.toHaveBeenCalled();
});

test('invalid amount never creates a payment or receipt', async () => {
  const { res } = await recordPrepay({ amount: 0 });
  expect(res.status).toHaveBeenCalledWith(400);
  expect(db.transaction).not.toHaveBeenCalled();
  expect(scheduleReceiptDeliveryDrain).not.toHaveBeenCalled();
});

test('retrying the recorded prepay refuses overlapping coverage without a second receipt', async () => {
  await recordPrepay();
  const { res, next } = await recordPrepay();
  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(409);
  expect(committed.payments).toHaveLength(1);
  expect(committed.receipt_delivery_jobs).toHaveLength(1);
  expect(scheduleReceiptDeliveryDrain).toHaveBeenCalledTimes(1);
});

test('a post-commit audit failure cannot lose the already queued receipt', async () => {
  recordAuditEvent.mockRejectedValueOnce(new Error('audit unavailable'));
  const { next } = await recordPrepay();
  expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: 'audit unavailable' }));
  expect(committed.receipt_delivery_jobs).toHaveLength(1);
  expect(scheduleReceiptDeliveryDrain).toHaveBeenCalledTimes(1);
  expect(maybeResumeBillingPauseOnPayment).toHaveBeenCalled();
});

test.each([undefined, 'false', '1', 'true'])('receipt rollout requires explicit true (value %s)', (value) => {
  const saved = process.env.GATE_RECORDED_ANNUAL_PREPAY_RECEIPT;
  try {
    if (value === undefined) delete process.env.GATE_RECORDED_ANNUAL_PREPAY_RECEIPT;
    else process.env.GATE_RECORDED_ANNUAL_PREPAY_RECEIPT = value;
    jest.isolateModules(() => {
      expect(require('../config/feature-gates').gates.recordedAnnualPrepayReceipt).toBe(value === 'true');
    });
  } finally {
    if (saved === undefined) delete process.env.GATE_RECORDED_ANNUAL_PREPAY_RECEIPT;
    else process.env.GATE_RECORDED_ANNUAL_PREPAY_RECEIPT = saved;
  }
});

describe('_private.deliverySettledLiveCredit — the annual-prepay-invoice route reuses this for the live send-time credit race (Codex round-8 audit P1 #4131)', () => {
  const { deliverySettledLiveCredit } = router._private;

  test('settled_zero_due: settled by live credit', () => {
    expect(deliverySettledLiveCredit({ ok: true, settled_zero_due: true })).toBe(true);
  });

  test('covered_by_credit: settled by live credit', () => {
    expect(deliverySettledLiveCredit({ ok: true, covered_by_credit: true })).toBe(true);
  });

  test('an ordinary successful send is NOT settled', () => {
    expect(deliverySettledLiveCredit({ ok: true, sms: { ok: true }, email: { ok: true } })).toBe(false);
  });

  test('a genuine failure is NOT settled', () => {
    expect(deliverySettledLiveCredit({ ok: false, error: 'no phone on file' })).toBe(false);
  });

  test('a null delivery (skipped when settledByDepositCredit was already true) is NOT settled', () => {
    expect(deliverySettledLiveCredit(null)).toBe(false);
  });
});

// Codex r17 P1 on #4786: an omitted visitCount defaults to 4, and four stored
// "Tree & Shrub Care" visits make annual-prepay-renewals infer a quarterly
// schedule — the retired plan. The gate must see the plan as the term will
// run it, on both prepay endpoints.
describe('lawn rounds cadence covers a lawn plan only (Codex #7008 r6)', () => {
  test('POST /:id/annual-prepay refuses lawn_rounds_9 for Tree & Shrub before any write', async () => {
    const { res, next } = await recordPrepay({ serviceType: 'Tree & Shrub Care (Every 6 Weeks)', coverageCadence: 'lawn_rounds_9', visitCount: 9 });
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'LAWN_ROUNDS_NOT_LAWN' }));
    expect(committed.invoices).toHaveLength(0);
    expect(committed.annual_prepay_terms).toHaveLength(0);
  });

  test('every staff prepay entry point runs the one check', () => {
    const fs = require('fs');
    const customers = fs.readFileSync(require.resolve('../routes/admin-customers'), 'utf8');
    expect(customers.match(/lawnRoundsCoverageError\(coverageCadence, coverageServiceType\)/g) || []).toHaveLength(2);
    const invoices = fs.readFileSync(require.resolve('../routes/admin-invoices'), 'utf8');
    // The invoices page judges the stored term plus the submitted fields, inside the transaction.
    expect(invoices).toMatch(/lawnRoundsCoverageErrorForEdit\(\{\s*submittedCadence: resolvedCadence, submittedServiceType: resolvedServiceType, storedTerm,/);
  });
});

describe('retired-plan gate reads the effective count/cadence (codex r17)', () => {
  const { annualPrepayRetiredPlanLabels } = router._private;
  const namesRetired = (labels) => labels.map(retiredSaleKeyForLabel).filter(Boolean);

  test('a defaulted four-visit Tree & Shrub prepay names the retired plan', () => {
    const labels = annualPrepayRetiredPlanLabels({
      coverageServiceType: 'Tree & Shrub Care', planLabel: 'Tree & Shrub Care Annual Prepay', coverageCadence: null, visitCount: 4,
    });
    expect(namesRetired(labels)).toEqual(['tree_shrub_quarterly']);
  });

  test('the sold six-visit plan and other quarterly services do not', () => {
    expect(namesRetired(annualPrepayRetiredPlanLabels({
      coverageServiceType: 'Tree & Shrub Care', planLabel: 'Tree & Shrub Care Annual Prepay', coverageCadence: null, visitCount: 6,
    }))).toEqual([]);
    expect(namesRetired(annualPrepayRetiredPlanLabels({
      coverageServiceType: 'Tree & Shrub Care', planLabel: 'Tree & Shrub Care Annual Prepay', coverageCadence: 'bimonthly', visitCount: 6,
    }))).toEqual([]);
    expect(namesRetired(annualPrepayRetiredPlanLabels({
      coverageServiceType: 'Quarterly Pest Control', planLabel: 'Quarterly Pest Control Annual Prepay', coverageCadence: null, visitCount: 4,
    }))).toEqual([]);
  });

  test('an explicit cadence override wins over the visit count (codex r27)', () => {
    // Staff prepays a current bimonthly plan but overrides the count to four
    // applications: the term schedules bimonthly, so it is not the retired plan.
    expect(namesRetired(annualPrepayRetiredPlanLabels({
      coverageServiceType: 'Tree & Shrub Care', planLabel: 'Tree & Shrub Care Annual Prepay', coverageCadence: 'bimonthly', visitCount: 4,
    }))).toEqual([]);
    // A label that names the cadence wins the same way.
    expect(namesRetired(annualPrepayRetiredPlanLabels({
      coverageServiceType: 'Bi-Monthly Tree & Shrub Care', planLabel: 'Bi-Monthly Tree & Shrub Care Annual Prepay', coverageCadence: null, visitCount: 4,
    }))).toEqual([]);
    // No explicit or label cadence: the count still reads as the term's cadence.
    expect(namesRetired(annualPrepayRetiredPlanLabels({
      coverageServiceType: 'Tree & Shrub Care', planLabel: 'Tree & Shrub Care Annual Prepay', coverageCadence: 'nonsense', visitCount: 4,
    }))).toEqual(['tree_shrub_quarterly']);
  });

  test('both prepay endpoints read the one helper', () => {
    const source = require('fs').readFileSync(require.resolve('../routes/admin-customers'), 'utf8');
    const sites = source.match(/serviceTypes: annualPrepayRetiredPlanLabels\(\{ coverageServiceType, planLabel, coverageCadence, visitCount \}\)/g) || [];
    expect(sites).toHaveLength(2);
  });

  test('POST /:id/annual-prepay refuses a non-holder\'s defaulted Tree & Shrub prepay before any write', async () => {
    retiredServicesNotHeldBy.mockImplementationOnce(async ({ serviceTypes }) => (
      serviceTypes.some((t) => retiredSaleKeyForLabel(t) === 'tree_shrub_quarterly')
        ? [{ id: 'svc-retired', service_key: 'tree_shrub_quarterly', name: 'Quarterly Tree & Shrub Care' }]
        : []
    ));
    const { res, next } = await recordPrepay({ serviceType: 'Tree & Shrub Care', visitCount: undefined, coverageCadence: undefined });
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'RETIRED_SERVICE_NOT_SELLABLE' }));
    expect(retiredServicesNotHeldBy).toHaveBeenCalledWith(expect.objectContaining({ customerId: 'customer-1' }));
    expect(committed.invoices).toHaveLength(0);
    expect(committed.annual_prepay_terms).toHaveLength(0);
  });

  test('POST /:id/annual-prepay refuses active monthly-membership customers before any write (B-24)', async () => {
    committed.customers = [{
      id: 'customer-1', status: 'active', billing_mode: 'monthly_membership', monthly_rate: 49, deleted_at: null,
    }];
    const { res, next } = await recordPrepay();
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'ANNUAL_PREPAY_EXISTING_PLAN' }));
    expect(committed.invoices).toHaveLength(0);
    expect(committed.annual_prepay_terms).toHaveLength(0);
  });

  test('POST /:id/annual-prepay refuses when another live recurring service exists on the account (B-24)', async () => {
    committed.scheduled_services = [
      { id: 'ss-lawn', customer_id: 'customer-1', is_recurring: true, status: 'pending', service_type: 'Lawn Care' },
    ];
    const { res, next } = await recordPrepay({ serviceType: 'Quarterly Pest Control' });
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'ANNUAL_PREPAY_EXISTING_PLAN' }));
    expect(committed.invoices).toHaveLength(0);
    expect(committed.annual_prepay_terms).toHaveLength(0);
  });

  test('POST /:id/annual-prepay allows converting the customer\'s own sole matching recurring service (B-24)', async () => {
    committed.customers = [{
      id: 'customer-1', status: 'active', billing_mode: 'per_application', monthly_rate: null, deleted_at: null,
    }];
    committed.scheduled_services = [
      { id: 'ss-pest', customer_id: 'customer-1', is_recurring: true, status: 'pending', service_type: 'Quarterly Pest Control' },
    ];
    const { res, next } = await recordPrepay({ serviceType: 'Quarterly Pest Control' });
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(201);
    expect(committed.annual_prepay_terms).toHaveLength(1);
  });
});
