// invoice-followups (the per-invoice sequence, the PRIMARY dunner): when an
// invoice is blocked on ACH micro-deposit verification, fireStep swaps the touch
// to the verification re-nudge (SMS-only) and still advances the cadence, instead
// of sending the generic "amount due" dunning + email.
// The dispute-hold read is not what this suite exercises (its db is a queue of
// canned chains): no active hold. The hold behavior has its own suites.
jest.mock('../services/collections/collection-hold', () => ({
  ...jest.requireActual('../services/collections/collection-hold'),
  messagingHeldByCollectionHold: jest.fn(async () => ({ held: false })),
}));
jest.mock('../models/db', () => jest.fn());
// Collections contact ledger (record-then-send, codex 2026-08-14): the rails
// now insert a ledger row BEFORE each delivery attempt and SKIP the send if
// the insert fails. Mock it as always-succeeding so this suite keeps testing
// its own concern; the ledger discipline itself is pinned in
// collections-rails-policy.test.js.
jest.mock('../services/collections/contact-ledger', () => ({
  recordContact: jest.fn(async () => ({ id: 'led-1', metadata: {} })),
  markSendFailed: jest.fn(async () => true),
}));

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/stripe', () => ({
  isInvoiceAwaitingMicrodepositVerification: jest.fn(async () => true),
}));
jest.mock('../services/sms-template-renderer', () => ({
  renderSmsTemplate: jest.fn(async (templateKey) => `sms body for ${templateKey}`),
}));
jest.mock('../services/short-url', () => ({
  shortenOrPassthrough: jest.fn(async () => 'https://portal.wavespestcontrol.com/l/pay123'),
  invoiceShortCodePrefix: jest.fn(() => 'INV'),
}));
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: jest.fn(async () => ({ sent: true, blocked: false })),
}));
jest.mock('../services/customer-credit', () => ({
  autoApplyAccountCreditIfEnabled: jest.fn(async () => ({ applied: 0 })),
  reverseAppliedCredit: jest.fn(async () => undefined),
}));
jest.mock('../routes/admin-sms-templates', () => ({
  getTemplate: jest.fn(async () => 'generic followup body'),
}));
jest.mock('../services/email-template-library', () => ({
  sendTemplate: jest.fn(async () => ({ sent: true })),
}));
jest.mock('../services/customer-contact', () => ({ getInvoiceEmailRecipients: jest.fn(() => []) }));
jest.mock('../services/autopay-eligibility', () => ({ customerOnAutopay: jest.fn(async () => false) }));
jest.mock('../services/email-template', () => ({ currency: jest.fn((v) => `$${v}`) }));
jest.mock('../services/microdeposit-verification-email', () => ({
  sendMicrodepositVerificationEmail: jest.fn(async () => ({ ok: true })),
}));

const db = require('../models/db');
const StripeService = require('../services/stripe');
const { renderSmsTemplate } = require('../services/sms-template-renderer');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const smsTemplatesRouter = require('../routes/admin-sms-templates');
const EmailTemplateLibrary = require('../services/email-template-library');
const { sendMicrodepositVerificationEmail } = require('../services/microdeposit-verification-email');
const InvoiceFollowUps = require('../services/invoice-followups');

function chain({ result = [], first, updateResult = 1 } = {}) {
  const q = {};
  ['where', 'whereIn', 'whereNotIn', 'whereNull', 'whereNot', 'orWhereNot', 'orWhereNull', 'whereRaw', 'andWhere', 'orWhere', 'join', 'limit', 'select', 'returning', 'forUpdate']
    .forEach((m) => { q[m] = jest.fn((arg) => { if (typeof arg === 'function') arg.call(q); return q; }); });
  q.first = jest.fn(async () => first);
  q.insert = jest.fn(async () => undefined);
  q.update = jest.fn(async () => updateResult);
  q.then = (resolve, reject) => Promise.resolve(result).then(resolve, reject);
  q.catch = (reject) => Promise.resolve(result).catch(reject);
  return q;
}

function setDbQueues(queues) {
  const tableQueues = new Map(Object.entries(queues));
  // runPending always opens with the reopened-invoice revival read on
  // `invoice_followup_sequences as s` (nothing to revive here), then the batch.
  const batch = tableQueues.get('invoice_followup_sequences as s');
  if (batch) tableQueues.set('invoice_followup_sequences as s', [chain({ result: [] }), ...batch]);
  db.mockImplementation((table) => {
    const queue = tableQueues.get(table);
    if ((!queue || !queue.length) && table === 'customer_dunning_schedules') return chain({ result: [] });
    if ((!queue || !queue.length) && table === 'stripe_invoice_charge_attempts') return chain({ first: undefined });
    if (!queue || !queue.length) throw new Error(`Unexpected db table ${table}`);
    return queue.shift();
  });
}

const row = {
  id: 'seq-1',
  invoice_id: 'inv-1',
  customer_id: 'cust-1',
  step_index: 0,
  touches_sent: 0,
  token: 'token-1',
  title: 'Quarterly Pest Control',
  total: '129.00',
  credit_applied: null,
  invoice_status: 'viewed',
  invoice_payer_id: null,
  invoice_stripe_pi: 'pi_microdeposit',
  service_date: '2026-05-01',
  due_date: '2026-05-10',
  invoice_number: 'WPC-2026-1042',
  invoice_sent_at: '2026-05-01T12:00:00.000Z',
  invoice_sms_sent_at: null,
  invoice_created_at: '2026-05-01T12:00:00.000Z',
};
const customer = { id: 'cust-1', first_name: 'Taylor', phone: '+19415550101' };

describe('invoice-followups micro-deposit diversion', () => {
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2026-05-26T14:00:00.000Z')); // a Tuesday (in send window)
    jest.clearAllMocks();
    StripeService.isInvoiceAwaitingMicrodepositVerification.mockResolvedValue(true);
    // fireStep claims inside a transaction that locks the invoice row —
    // pass-through so the queued table chains serve it.
    db.transaction = jest.fn(async (fn) => fn(db));
    // fireStep takes the customer's dunning key (SHARED) and reads ownership
    // (customer_dunning_schedules) under it; no schedule rows here.
    db.raw = jest.fn(async () => ({ rows: [] }));
    // Sequence UPDATEs stamp updated_at via knex's .fn.now() (the
    // touched-since signal), so the stub connection needs that surface too.
    db.fn = { now: jest.fn(() => 'CURRENT_TIMESTAMP') };
  });
  afterEach(() => jest.useRealTimers());

  test('swaps the touch to the verification re-nudge (SMS-only) and advances the sequence', async () => {
    setDbQueues({
      'invoice_followup_sequences as s': [chain({ result: [row] })],
      customers: [chain({ first: customer })],
      // Claim-txn row lock read + credit re-read.
      invoices: [
        chain({ first: { id: 'inv-1', customer_id: 'cust-1', status: 'viewed', token: 'token-1' } }),
        // fireTouch's live ownership re-read before anything else runs
        chain({ first: { payer_id: null, scheduled_send_error: null } }),
        chain({ first: { total: '129.00', credit_applied: null, status: 'viewed', title: 'Quarterly Pest Control', token: 'token-1', due_date: '2026-05-10', invoice_number: 'WPC-2026-1042' } }),
      ],
      notification_prefs: [chain({ first: {} })],
      // Post-lock revalidation → claim → cadence advance → claim clear.
      invoice_followup_sequences: [
        chain({ first: { id: 'seq-1', customer_id: 'cust-1', status: 'active', step_index: 0, next_touch_at: '2026-05-26T13:00:00.000Z', anchor_at: null } }),
        chain({ updateResult: 1 }),
        chain({ updateResult: 1 }),
        chain({ updateResult: 1 }),
      ],
      customer_interactions: [chain()],
    });

    const result = await InvoiceFollowUps.runPending();

    // Verification copy was sent, NOT the generic step template (resolveBody).
    expect(renderSmsTemplate).toHaveBeenCalledWith(
      'bank_verification_incomplete',
      expect.objectContaining({ first_name: 'Taylor' }),
      expect.objectContaining({ workflow: 'microdeposit_verification_reminder' }),
    );
    expect(smsTemplatesRouter.getTemplate).not.toHaveBeenCalled();
    expect(sendCustomerMessage).toHaveBeenCalledWith(expect.objectContaining({
      to: '+19415550101',
      body: 'sms body for bank_verification_incomplete',
      metadata: expect.objectContaining({ original_message_type: 'bank_verification_incomplete' }),
    }));
    // Branded verification email replaces the generic "amount due" follow-up email,
    // keyed to this step so it re-nudges on the same cadence.
    expect(sendMicrodepositVerificationEmail).toHaveBeenCalledWith(expect.objectContaining({
      invoice: expect.objectContaining({ id: 'inv-1' }),
      touchKey: 'd3_friendly',
    }));
    expect(EmailTemplateLibrary.sendTemplate).not.toHaveBeenCalled();
    // The touch still counted (cadence advanced), so the re-nudge repeats on schedule.
    expect(result.sent).toBe(1);
  });

  // Pre-push audit P1 (#5503): the nudge of an invoice on a customer's combined schedule claims only its own
  // row. Its progress write must not overwrite a landing a release wrote during the send.
  describe('a verification nudge for a customer on a combined schedule (ownedMicrodeposit)', () => {
    const queues = (progress) => ({
      customers: [chain({ first: customer })],
      invoices: [
        chain({ first: { id: 'inv-1', customer_id: 'cust-1', status: 'viewed', token: 'token-1' } }),
        chain({ first: { payer_id: null, scheduled_send_error: null } }),
        chain({ first: { total: '129.00', credit_applied: null, status: 'viewed', title: 'Quarterly Pest Control', token: 'token-1', due_date: '2026-05-10', invoice_number: 'WPC-2026-1042' } }),
      ],
      notification_prefs: [chain({ first: {} })],
      invoice_followup_sequences: [
        chain({ first: { id: 'seq-1', customer_id: 'cust-1', status: 'active', step_index: 0, next_touch_at: '2026-05-26T13:00:00.000Z', anchor_at: null } }),
        chain({ updateResult: 1 }), // claim
        progress, // cadence advance
        chain({ updateResult: 1 }), // claim clear
      ],
      customer_interactions: [chain()],
    });
    const owned = () => { db.raw = jest.fn(async (sql) => ({ rows: /customer_dunning_schedules/.test(sql) ? [{ id: 'sched-1' }] : [] })); };

    test('the cadence advance is guarded on its own claim, step and status', async () => {
      owned();
      const progress = chain({ updateResult: 1 });
      setDbQueues(queues(progress));
      await InvoiceFollowUps._test.fireStep({ ...row }, { ownedMicrodeposit: true });
      expect(renderSmsTemplate).toHaveBeenCalledWith('bank_verification_incomplete', expect.anything(), expect.anything());
      const claimStamp = progress.where.mock.calls[0][0].touch_claimed_at;
      expect(claimStamp).toBeInstanceOf(Date);
      expect(progress.where.mock.calls[0][0]).toEqual({ id: 'seq-1', touch_claimed_at: claimStamp, step_index: 0, status: 'active' });
      expect(progress.update).toHaveBeenCalledWith(expect.objectContaining({ step_index: 1 }));
    });

    test('the row changed under the send (a release landed it): nothing overwritten, a warning', async () => {
      owned();
      setDbQueues(queues(chain({ updateResult: 0 })));
      await InvoiceFollowUps._test.fireStep({ ...row }, { ownedMicrodeposit: true });
      expect(require('../services/logger').warn).toHaveBeenCalledWith(expect.stringContaining('not advanced after its verification nudge'));
    });

    test('an ordinary (unowned) touch advances only while the row is still active (no claim or step guard)', async () => {
      const progress = chain({ updateResult: 1 });
      setDbQueues(queues(progress));
      await InvoiceFollowUps._test.fireStep({ ...row });
      // A pause or stop that landed during the send is not overwritten.
      expect(progress.where.mock.calls[0][0]).toEqual({ id: 'seq-1', status: 'active' });
    });
  });

  test('non-micro-deposit invoice keeps the generic follow-up (no diversion)', async () => {
    StripeService.isInvoiceAwaitingMicrodepositVerification.mockResolvedValue(false);
    setDbQueues({
      'invoice_followup_sequences as s': [chain({ result: [row] })],
      customers: [chain({ first: customer })],
      invoices: [
        chain({ first: { id: 'inv-1', customer_id: 'cust-1', status: 'viewed', token: 'token-1' } }), // claim-txn row lock read
        chain({ first: { payer_id: null, scheduled_send_error: null } }), // fireTouch's live ownership re-read
        chain({ first: { total: '129.00', credit_applied: null, status: 'viewed', title: 'Quarterly Pest Control', token: 'token-1', due_date: '2026-05-10', invoice_number: 'WPC-2026-1042', payer_id: null, scheduled_send_error: null } }), // credit re-read (ownership judged again)
        chain({ first: { id: 'inv-1', status: 'viewed', title: 'Quarterly Pest Control', total: '129.00', credit_applied: null, due_date: '2026-05-10', service_date: '2026-05-01', invoice_number: 'WPC-2026-1042' } }), // sendFollowupEmail re-read
      ],
      notification_prefs: [chain({ first: {} }), chain({ first: {} })],
      // Post-lock revalidation → claim → cadence advance → claim clear.
      invoice_followup_sequences: [
        chain({ first: { id: 'seq-1', customer_id: 'cust-1', status: 'active', step_index: 0, next_touch_at: '2026-05-26T13:00:00.000Z', anchor_at: null } }),
        chain({ updateResult: 1 }),
        chain({ updateResult: 1 }),
        chain({ updateResult: 1 }),
      ],
      customer_interactions: [chain()],
    });

    await InvoiceFollowUps.runPending();

    // Generic step template (resolveBody → getTemplate), not the verification copy.
    expect(smsTemplatesRouter.getTemplate).toHaveBeenCalledWith(
      'invoice_followup_3day',
      expect.anything(),
      expect.anything(),
    );
    expect(renderSmsTemplate).not.toHaveBeenCalledWith('bank_verification_incomplete', expect.anything(), expect.anything());
  });
});
