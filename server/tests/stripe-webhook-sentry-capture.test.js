/**
 * Stripe webhook → Sentry capture contract.
 *
 * Sentry is initialized in prod (instrument.js) but the webhook route's
 * handler catch previously never reached it: a handler exception was logged
 * to console-only winston, written to the ledger's error column (purged at
 * 90d), and 500'd back to Stripe — a durable failure with no durable
 * operator-visible record. Contract pinned here:
 *
 *  - a handler-path exception calls Sentry.captureException with the
 *    area:stripe-webhook tag and eventType/eventId extras (identifiers
 *    only — the payload never leaves the process), and still records the
 *    ledger error + returns 500 so Stripe retries;
 *  - the capture payload carries FIXED generic text + safe identifiers
 *    (event type/id, error name/code) — NEVER any part of the original
 *    message or stack. Scrub regexes cannot recognize every PII form (an
 *    unquoted customer name or street address passes any pattern
 *    allowlist — codex on #3268), so nothing derived from the original
 *    error text may appear anywhere in the payload; the full detail lives
 *    in the ledger error column and the Railway console log. An explicit
 *    fingerprint keeps grouping stable without a stack;
 *  - a signature-verification failure does NOT capture (public endpoint —
 *    attack traffic would be Sentry-quota noise, not app failure) and
 *    returns 400 as before.
 *
 * Real listen + fetch round-trips (repo has no supertest at the root) so the
 * express.raw pipeline and the route's own catch block are what run.
 */

jest.setTimeout(30000);

const mockConstructEvent = jest.fn();
jest.mock('stripe', () => jest.fn(() => ({ webhooks: { constructEvent: mockConstructEvent } })));
jest.mock('@sentry/node', () => ({ captureException: jest.fn() }));
jest.mock('../models/db', () => {
  const dbMock = jest.fn();
  dbMock.transaction = jest.fn();
  return dbMock;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../config/stripe-config', () => ({ secretKey: 'sk_test_mock', webhookSecret: 'whsec_mock' }));
jest.mock('../routes/stripe-webhook-helpers', () => ({
  classifyExistingWebhookEvent: jest.fn(),
  invoicePaymentIntentBlocksFallback: jest.fn(() => false),
  lateSavedCardPaymentNeedsOrphan: jest.fn(() => false),
  savedCardAttemptMatchesPaymentIntent: jest.fn(() => false),
  savedCardCreditAdjustment: jest.fn(() => null),
  STALE_CLAIM_WINDOW_MS: 60000,
}));
jest.mock('../services/notification-triggers', () => ({ triggerNotification: jest.fn() }));
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: jest.fn() }));
jest.mock('../services/sms-template-renderer', () => ({ renderRequiredSmsTemplate: jest.fn() }));
jest.mock('../services/stripe-invoice-state', () => ({
  isInvoiceCollectibleStatus: jest.fn(() => true),
  invoiceStatusForSuccessfulPayment: jest.fn(),
  invoiceStatusForFailedPayment: jest.fn(),
  INVOICE_COLLECTIBLE_STATUSES: [],
}));
jest.mock('../services/stripe-pricing', () => ({ computeChargeAmount: jest.fn() }));
jest.mock('../config/feature-gates', () => ({ isEnabled: jest.fn(() => false), gates: {} }));
jest.mock('../services/invoice-helpers', () => ({
  INVOICE_UNCOLLECTIBLE_STATUSES: ['void'],
  invoiceAmountDue: jest.fn(),
  invoiceWithdrawnFromCustomer: jest.fn(() => false),
  invoicePrincipalCents: jest.fn(() => 0),
}));
jest.mock('../utils/portal-url', () => ({ publicPortalUrl: jest.fn(() => 'https://portal.test') }));
jest.mock('../services/payment-lifecycle-email', () => ({ sendRefundIssued: jest.fn() }));
jest.mock('../services/receipt-delivery-queue', () => ({}));
jest.mock('../services/annual-prepay-renewals', () => ({ syncTermForInvoicePayment: jest.fn() }));
jest.mock('../services/estimate-deposits', () => ({
  handleDepositChargeReversed: jest.fn(async () => ({ handled: false })),
  handleDepositIntentSucceeded: jest.fn(),
}));
jest.mock('../services/stripe', () => ({
  retrievePaymentIntent: jest.fn(async (piId) => ({ id: piId, metadata: {} })),
  // The unstamped recurring-card backstop re-reads the intent live.
  retrieveSetupIntent: jest.fn(async (id) => ({ id, metadata: {} })),
  assertNoInvoiceChargeReconciliationPending: jest.fn(async () => {}),
  parkInvoiceForSavedCardReconciliation: jest.fn(async () => {}),
  savedCardClaimIsStale: jest.fn(() => false),
  promoteStaleSavedCardClaim: jest.fn(async () => true),
  resolveSettledInvoiceSavedCardChargeAttempt: jest.fn(async () => false),
}));
jest.mock('../services/appointment-card-request', () => ({
  completeSecureCardCaptureFromWebhook: jest.fn(),
}));

const express = require('express');
jest.mock('../services/recurring-card-on-file', () => ({
  isRecurringCardOnFileEnabled: jest.fn(() => true),
  completeRecurringCardEnrollment: jest.fn(),
}));
jest.mock('../routes/estimate-public', () => ({
  findLinkedUpcomingAppointment: jest.fn(async () => ({ id: 'appt_test' })),
  isEstimateAcceptActive: jest.fn(() => true),
}));
jest.mock('../services/payer', () => ({ resolveForInvoice: jest.fn(async () => null) }));
jest.mock('../services/payment-method-consents', () => ({
  hasEnrollmentScopedConsent: jest.fn(async () => true),
  hasConsentSnapshotForVariant: jest.fn(async () => false),
  refuseDeferredConsentRecording: jest.fn(async () => {}),
  linkPaymentMethodId: jest.fn(async () => {}),
}));
jest.mock('../services/autopay-enrollment', () => ({ enrollConsentedMethod: jest.fn() }));
const Payer = require('../services/payer');
const ConsentService = require('../services/payment-method-consents');
const { enrollConsentedMethod } = require('../services/autopay-enrollment');
const RecurringCards = require('../services/recurring-card-on-file');
const AppointmentCardRequests = require('../services/appointment-card-request');
const Sentry = require('@sentry/node');
const db = require('../models/db');
const router = require('../routes/stripe-webhook');

let server;
let baseUrl;

beforeAll((done) => {
  const app = express();
  app.use('/api/stripe/webhook', router);
  server = app.listen(0, () => {
    baseUrl = `http://127.0.0.1:${server.address().port}/api/stripe/webhook`;
    done();
  });
});

afterAll((done) => {
  server.close(done);
});

function postWebhook() {
  return fetch(baseUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'stripe-signature': 't=1,v1=test',
    },
    body: '{}',
  });
}

// Ledger builder: the atomic claim succeeds (we own the event); the
// mark-processed update rejects per-test to force the handler catch, and the
// catch's own error-record update resolves.
function ledgerBuilder({ update }) {
  const builder = {
    insert: jest.fn(() => builder),
    onConflict: jest.fn(() => builder),
    ignore: jest.fn(() => builder),
    returning: jest.fn(async () => ['evt_test_1']),
    where: jest.fn(() => builder),
    update,
  };
  return builder;
}

beforeEach(() => {
  jest.clearAllMocks();
});

test('a retryable deposit close leaves the event unprocessed and the same event can reclaim and settle', async () => {
  const { handleDepositIntentSucceeded } = require('../services/estimate-deposits');
  const { classifyExistingWebhookEvent } = require('../routes/stripe-webhook-helpers');
  classifyExistingWebhookEvent.mockImplementation(
    jest.requireActual('../routes/stripe-webhook-helpers').classifyExistingWebhookEvent,
  );
  const retry = Object.assign(new Error('deposit close must retry'), { code: 'DEPOSIT_SETTLEMENT_RETRYABLE' });
  handleDepositIntentSucceeded.mockRejectedValueOnce(retry).mockResolvedValue({ handled: true });
  const ledger = { id: 'evt_deposit_retry', processed: false, error: null };
  const update = jest.fn(async (values) => { Object.assign(ledger, values); return 1; });
  const builder = ledgerBuilder({ update });
  builder.returning.mockResolvedValueOnce(['evt_deposit_retry']).mockResolvedValue([]);
  builder.first = jest.fn(async () => ledger);
  db.mockImplementation((table) => {
    if (table === 'stripe_webhook_events') return builder;
    throw new Error(`Unexpected table ${table}`);
  });
  mockConstructEvent.mockReturnValue({
    id: ledger.id, type: 'payment_intent.succeeded', created: 1754500000,
    data: { object: { id: 'pi_deposit_retry', metadata: { purpose: 'estimate_deposit', estimate_id: 'estimate-1' } } },
  });

  expect((await postWebhook()).status).toBe(500);
  expect(ledger.processed).toBe(false);
  expect(ledger.error).toBe(retry.message);
  expect((await postWebhook()).status).toBe(200);
  expect(ledger.processed).toBe(true);
  expect(handleDepositIntentSucceeded).toHaveBeenCalledTimes(2);
  expect((await postWebhook()).status).toBe(200);
  expect(handleDepositIntentSucceeded).toHaveBeenCalledTimes(2);
});

test('handler-path exception captures generic text + identifiers to Sentry, records the ledger error, and 500s', async () => {
  const boom = new Error('handler exploded');
  boom.code = 'ECONNRESET';
  const update = jest.fn()
    .mockRejectedValueOnce(boom) // mark-processed → throws into the catch
    .mockResolvedValue(1); // catch's error-record write succeeds
  const builder = ledgerBuilder({ update });
  db.mockImplementation((table) => {
    if (table === 'stripe_webhook_events') return builder;
    throw new Error(`Unexpected db table: ${table}`);
  });
  mockConstructEvent.mockReturnValue({
    id: 'evt_test_1',
    type: 'waves.test_event',
    created: 1754500000,
    data: { object: { id: 'obj_1' } },
  });

  const res = await postWebhook();
  expect(res.status).toBe(500);

  expect(Sentry.captureException).toHaveBeenCalledTimes(1);
  const [capturedErr, context] = Sentry.captureException.mock.calls[0];
  expect(capturedErr).toBeInstanceOf(Error);
  // Fixed generic text — the original message never reaches the payload.
  expect(capturedErr.message).toBe('stripe-webhook handler failure (waves.test_event)');
  expect(context).toEqual({
    tags: { area: 'stripe-webhook' },
    extra: {
      eventType: 'waves.test_event',
      eventId: 'evt_test_1',
      errorName: 'Error',
      errorCode: 'ECONNRESET',
    },
    fingerprint: ['stripe-webhook-handler', 'waves.test_event', 'Error'],
  });

  // The existing ledger error-record contract survives the capture — the
  // DB-internal ledger keeps the ORIGINAL message (that is where the
  // operator reads the real failure).
  expect(update).toHaveBeenCalledWith({ error: 'handler exploded' });
});

test('PII-bearing handler error never reaches the Sentry capture payload — not even in scrubber-proof forms', async () => {
  // Synthetic fixture only. Includes PII shapes a scrub regex CANNOT
  // recognize (an unquoted name, a street address) alongside the quoted
  // SQL-literal/email/phone shapes — the contract is that NONE of the
  // original text survives, not that patterns were masked.
  const boom = new Error(
    "update \"customers\" set \"name\" = 'Jane Q Fixture' where id = 7 - relation locked; customer Jane Q Fixture at 123 Palmetto Fixture Ln could not be notified at jane.fixture@example.com or +1 (941) 555-0100"
  );
  boom.stack = 'Error: SMS to +19415550100 for Jane Q Fixture bounced\n    at handler (/app/server/routes/stripe-webhook.js:800:11)';
  boom.code = { nested: 'not a safe short token' }; // must be dropped, not serialized
  const update = jest.fn()
    .mockRejectedValueOnce(boom) // mark-processed → throws into the catch
    .mockResolvedValue(1); // catch's error-record write succeeds
  const builder = ledgerBuilder({ update });
  db.mockImplementation((table) => {
    if (table === 'stripe_webhook_events') return builder;
    throw new Error(`Unexpected db table: ${table}`);
  });
  mockConstructEvent.mockReturnValue({
    id: 'evt_test_pii',
    type: 'waves.test_event',
    created: 1754500000,
    data: { object: { id: 'obj_pii' } },
  });

  const res = await postWebhook();
  expect(res.status).toBe(500);

  expect(Sentry.captureException).toHaveBeenCalledTimes(1);
  const [capturedErr, context] = Sentry.captureException.mock.calls[0];
  const payload = JSON.stringify({ message: capturedErr.message, stack: capturedErr.stack, name: capturedErr.name, context });
  expect(payload).not.toContain('jane.fixture@example.com');
  expect(payload).not.toContain('Jane Q Fixture');
  expect(payload).not.toContain('Palmetto Fixture');
  expect(payload).not.toContain('9415550100');
  expect(payload).not.toContain('555-0100');
  // Fixed generic text; the stack is frame-less (a synthetic stack would
  // point at the catch block for every failure).
  expect(capturedErr.message).toBe('stripe-webhook handler failure (waves.test_event)');
  expect(capturedErr.stack).toBe('Error: stripe-webhook handler failure (waves.test_event)');
  expect(capturedErr.name).toBe('Error');
  expect(context.extra).toEqual({
    eventType: 'waves.test_event',
    eventId: 'evt_test_pii',
    errorName: 'Error',
    errorCode: undefined, // non-token err.code dropped
  });
  expect(context.fingerprint).toEqual(['stripe-webhook-handler', 'waves.test_event', 'Error']);

  // The ledger error record (DB-internal, 90d purge) keeps the original
  // message — that is where the real failure text lives.
  expect(update).toHaveBeenCalledWith({ error: boom.message });
});

test('setup_intent.succeeded expected-retry capture adds safe purpose/branch/reason dimensions', async () => {
  const update = jest.fn().mockResolvedValue(1);
  const builder = ledgerBuilder({ update });
  db.mockImplementation((table) => {
    if (table === 'stripe_webhook_events') return builder;
    throw new Error(`Unexpected db table: ${table}`);
  });
  AppointmentCardRequests.completeSecureCardCaptureFromWebhook.mockResolvedValueOnce({ code: 'completion_in_progress' });
  mockConstructEvent.mockReturnValue({
    id: 'evt_setup_retry',
    type: 'setup_intent.succeeded',
    created: 1754500000,
    data: {
      object: {
        id: 'seti_retry_1',
        metadata: { purpose: 'appointment_card_request' },
      },
    },
  });

  const res = await postWebhook();
  expect(res.status).toBe(500);

  expect(Sentry.captureException).toHaveBeenCalledTimes(1);
  const [capturedErr, context] = Sentry.captureException.mock.calls[0];
  expect(capturedErr.message).toBe('stripe-webhook handler failure (setup_intent.succeeded)');
  expect(context).toEqual({
    tags: {
      area: 'stripe-webhook',
      setupIntentPurpose: 'appointment_card_request',
      handlerBranch: 'appointment_card_request',
      retryClass: 'expected_retry',
    },
    extra: {
      eventType: 'setup_intent.succeeded',
      eventId: 'evt_setup_retry',
      errorName: 'Error',
      errorCode: 'completion_in_progress',
      setupIntentPurpose: 'appointment_card_request',
      handlerBranch: 'appointment_card_request',
      retryClass: 'expected_retry',
      reasonCode: 'completion_in_progress',
    },
    fingerprint: [
      'stripe-webhook-handler',
      'setup_intent.succeeded',
      'Error',
      'appointment_card_request',
      'expected_retry',
      'completion_in_progress',
    ],
  });

  expect(update).toHaveBeenCalledWith({ error: 'appointment card capture seti_retry_1 completion_in_progress — retry' });
});

test.each(['enrollment_transient', 'payer_lookup_failed'])('recurring %s keeps raw one-word exception private while Stripe still retries', async (reasonCode) => {
  const privateReason = 'PrivateCustomerWord';
  const update = jest.fn().mockResolvedValue(1);
  const ledger = ledgerBuilder({ update });
  db.schema = { hasTable: jest.fn(async () => false) };
  db.mockImplementation((table) => {
    if (table === 'stripe_webhook_events') return ledger;
    const row = table === 'estimates'
      ? { id: 'estimate_test', customer_id: 'customer_test', status: 'accepted' }
      : { billing_mode: 'per_application' };
    return { where: jest.fn().mockReturnThis(), first: jest.fn(async () => row) };
  });
  if (reasonCode === 'payer_lookup_failed') {
    Payer.resolveForInvoice.mockRejectedValueOnce(new Error(privateReason));
  } else {
    RecurringCards.completeRecurringCardEnrollment.mockResolvedValueOnce({
      enrolled: false, transient: true, reason: privateReason,
    });
  }
  mockConstructEvent.mockReturnValue({
    id: 'evt_enrollment_transient', type: 'setup_intent.succeeded',
    data: { object: {
      id: 'seti_enrollment', payment_method: 'pm_test',
      metadata: { purpose: 'estimate_recurring_card', estimate_id: 'estimate_test' },
    } },
  });

  expect((await postWebhook()).status).toBe(500);
  expect(RecurringCards.completeRecurringCardEnrollment).toHaveBeenCalledTimes(reasonCode === 'payer_lookup_failed' ? 0 : 1);
  expect(Payer.resolveForInvoice).toHaveBeenCalledWith({
    customerId: 'customer_test', scheduledServiceId: 'appt_test', throwOnError: true,
  });
  expect(Sentry.captureException).toHaveBeenCalledTimes(1);
  const [capturedErr, context] = Sentry.captureException.mock.calls[0];
  expect(context.extra.reasonCode).toBe(reasonCode);
  expect(context.extra.errorCode).toBe(reasonCode);
  expect(context.fingerprint).toEqual([
    'stripe-webhook-handler', 'setup_intent.succeeded', 'Error',
    'estimate_recurring_card', 'expected_retry', reasonCode,
  ]);
  expect(JSON.stringify([capturedErr.message, capturedErr.stack, context])).not.toContain(privateReason);
  expect(update).toHaveBeenCalledWith({
    error: reasonCode === 'payer_lookup_failed'
      ? privateReason
      : `recurring-cof webhook enrollment transient failure (${privateReason}) — retry`,
  });
  expect(update).not.toHaveBeenCalledWith(expect.objectContaining({ processed: true }));
});

test.each([
  ['payer lookup', 'expected_retry', 'payer_lookup_failed'],
  ['consent persistence', 'unexpected_failure', 'ECONNRESET'],
])('portal %s failure preserves retry behavior and its diagnostic classification', async (failureStage, retryClass, reasonCode) => {
  const boom = new Error('private downstream detail');
  boom.code = 'ECONNRESET';
  const update = jest.fn().mockResolvedValue(1);
  const ledger = ledgerBuilder({ update });
  db.mockImplementation((table) => {
    if (table === 'stripe_webhook_events') return ledger;
    if (table === 'payment_methods') {
      return { where: jest.fn().mockReturnThis(), first: jest.fn(async () => ({
        id: 'method_test', customer_id: 'customer_test', method_type: 'card',
      })) };
    }
    throw new Error(`Unexpected db table: ${table}`);
  });
  if (failureStage === 'payer lookup') Payer.resolveForInvoice.mockRejectedValueOnce(boom);
  else ConsentService.linkPaymentMethodId.mockRejectedValueOnce(boom);
  mockConstructEvent.mockReturnValue({
    id: 'evt_portal_retry', type: 'setup_intent.succeeded',
    data: { object: {
      id: 'seti_portal_retry', payment_method: 'pm_test',
      metadata: { purpose: 'portal_add_method', waves_customer_id: 'customer_test' },
    } },
  });

  expect((await postWebhook()).status).toBe(500);
  expect(enrollConsentedMethod).not.toHaveBeenCalled();
  expect(Payer.resolveForInvoice).toHaveBeenCalledTimes(failureStage === 'payer lookup' ? 1 : 0);
  expect(Sentry.captureException).toHaveBeenCalledTimes(1);
  const [capturedErr, context] = Sentry.captureException.mock.calls[0];
  expect(context.extra).toMatchObject({ handlerBranch: 'portal_add_method', retryClass, reasonCode });
  expect(context.fingerprint).toEqual([
    'stripe-webhook-handler', 'setup_intent.succeeded', 'Error', 'portal_add_method', retryClass, reasonCode,
  ]);
  expect(JSON.stringify([capturedErr.message, capturedErr.stack, context])).not.toContain(boom.message);
  expect(update).toHaveBeenCalledWith({ error: boom.message });
  expect(update).not.toHaveBeenCalledWith(expect.objectContaining({ processed: true }));
});

test('unexpected setup capture failures stay distinct from expected retries', async () => {
  const boom = new Error('private provider failure detail');
  boom.code = 'ECONNRESET';
  const update = jest.fn().mockResolvedValue(1);
  db.mockReturnValue(ledgerBuilder({ update }));
  AppointmentCardRequests.completeSecureCardCaptureFromWebhook.mockRejectedValueOnce(boom);
  mockConstructEvent.mockReturnValue({
    id: 'evt_setup_unexpected',
    type: 'setup_intent.succeeded',
    data: { object: { id: 'seti_unexpected', metadata: { purpose: 'appointment_card_request' } } },
  });

  expect((await postWebhook()).status).toBe(500);
  const [capturedErr, context] = Sentry.captureException.mock.calls[0];
  expect(context.tags).toMatchObject({
    setupIntentPurpose: 'appointment_card_request',
    handlerBranch: 'appointment_card_request',
    retryClass: 'unexpected_failure',
  });
  expect(context.fingerprint).toEqual([
    'stripe-webhook-handler', 'setup_intent.succeeded', 'Error',
    'appointment_card_request', 'unexpected_failure', 'ECONNRESET',
  ]);
  expect(JSON.stringify([capturedErr.message, capturedErr.stack, context])).not.toContain(boom.message);
  expect(update).toHaveBeenCalledWith({ error: boom.message });
});

test.each([undefined, 'private_metadata_token', 'private metadata with spaces'])(
  'unrecognized setup purpose %p and unsafe error dimensions never reach Sentry', async (purpose) => {
    const boom = new Error('private handler detail');
    boom.code = 'private error code';
    boom.handlerBranch = 'private_branch_token';
    boom.retryClass = 'private_retry_token';
    const update = jest.fn().mockRejectedValueOnce(boom).mockResolvedValue(1);
    db.mockReturnValue(ledgerBuilder({ update }));
    mockConstructEvent.mockReturnValue({
      id: 'evt_setup_unknown',
      type: 'setup_intent.succeeded',
      data: { object: { id: 'seti_unknown', metadata: { purpose } } },
    });

    expect((await postWebhook()).status).toBe(500);
    const [capturedErr, context] = Sentry.captureException.mock.calls[0];
    expect(context.tags).toEqual({
      area: 'stripe-webhook', setupIntentPurpose: 'unknown',
      handlerBranch: 'unknown', retryClass: 'unexpected_failure',
    });
    expect(context.fingerprint).toEqual([
      'stripe-webhook-handler', 'setup_intent.succeeded', 'Error', 'unknown', 'unexpected_failure',
    ]);
    expect(context.extra.reasonCode).toBeUndefined();
    expect(JSON.stringify([capturedErr.message, capturedErr.stack, context])).not.toContain('private');
    expect(update).toHaveBeenCalledWith({ error: boom.message });
  },
);

test('signature-verification failure returns 400 and does NOT capture to Sentry', async () => {
  db.mockImplementation((table) => {
    throw new Error(`db must not be touched on a signature failure (table: ${table})`);
  });
  mockConstructEvent.mockImplementation(() => {
    throw new Error('No signatures found matching the expected signature for payload');
  });

  const res = await postWebhook();
  expect(res.status).toBe(400);
  expect(Sentry.captureException).not.toHaveBeenCalled();
});

describe('safeErrorToken (third-party egress allowlist)', () => {
  const { safeErrorToken } = require('../utils/sentry-scrub');

  test('accepts single machine tokens', () => {
    expect(safeErrorToken('ECONNRESET')).toBe('ECONNRESET');
    expect(safeErrorToken('23505')).toBe('23505'); // Postgres SQLSTATE
    expect(safeErrorToken(429)).toBe('429'); // numeric HTTP status
    expect(safeErrorToken('ER_DUP_ENTRY')).toBe('ER_DUP_ENTRY');
  });

  test('rejects prose, long digit runs (phone/PAN shapes), and non-strings', () => {
    expect(safeErrorToken('customer Jane Q Fixture missing')).toBeNull(); // whitespace prose
    expect(safeErrorToken('9415550100')).toBeNull(); // phone-shaped
    expect(safeErrorToken('4242424242424242')).toBeNull(); // PAN-shaped
    expect(safeErrorToken('ERR9415550100x')).toBeNull(); // embedded digit run
    expect(safeErrorToken('a@b.com')).toBeNull(); // '@' excluded
    expect(safeErrorToken('x'.repeat(80))).toBeNull(); // over length cap
    expect(safeErrorToken({ nested: true })).toBeNull();
    expect(safeErrorToken(null)).toBeNull();
  });
});

test('clean processing path neither captures nor errors', async () => {
  const update = jest.fn().mockResolvedValue(1);
  const builder = ledgerBuilder({ update });
  db.mockImplementation((table) => {
    if (table === 'stripe_webhook_events') return builder;
    throw new Error(`Unexpected db table: ${table}`);
  });
  mockConstructEvent.mockReturnValue({
    id: 'evt_test_2',
    type: 'waves.test_event',
    created: 1754500000,
    data: { object: { id: 'obj_2' } },
  });

  const res = await postWebhook();
  expect(res.status).toBe(200);
  expect(Sentry.captureException).not.toHaveBeenCalled();
  expect(update).toHaveBeenCalledWith(expect.objectContaining({ processed: true }));
});

// GitHub Codex #4144 r3 P1: on the unstamped path the event payload is the
// intent as it SUCCEEDED; a "use a different payment method" replacement
// since then is visible only in Stripe metadata. Re-read live: retired →
// ack without enrolling; unreadable → retry.
describe('unstamped recurring-card backstop re-reads the intent live', () => {
  const StripeService = require('../services/stripe');
  const legacyAcceptedDb = () => {
    const update = jest.fn().mockResolvedValue(1);
    const ledger = ledgerBuilder({ update });
    db.schema = { hasTable: jest.fn(async () => false) };
    db.mockImplementation((table) => {
      if (table === 'stripe_webhook_events') return ledger;
      const row = table === 'estimates'
        ? { id: 'estimate_test', customer_id: 'customer_test', status: 'accepted', estimate_data: {} }
        : { billing_mode: 'per_application' };
      return { where: jest.fn().mockReturnThis(), first: jest.fn(async () => row) };
    });
    return update;
  };
  const event = () => mockConstructEvent.mockReturnValue({
    id: 'evt_retired', type: 'setup_intent.succeeded',
    data: { object: {
      id: 'seti_old', payment_method: 'pm_old',
      metadata: { purpose: 'estimate_recurring_card', estimate_id: 'estimate_test' },
    } },
  });

  test('a retired capture is acked and never enrolled', async () => {
    const update = legacyAcceptedDb();
    StripeService.retrieveSetupIntent.mockResolvedValueOnce({ id: 'seti_old', status: 'succeeded', metadata: { retired: 'true', replaced_by: 'seti_new' } });
    event();
    expect((await postWebhook()).status).toBe(200);
    expect(StripeService.retrieveSetupIntent).toHaveBeenCalledWith('seti_old');
    expect(RecurringCards.completeRecurringCardEnrollment).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ processed: true }));
  });

  test('a live, un-retired capture still enrolls', async () => {
    legacyAcceptedDb();
    RecurringCards.completeRecurringCardEnrollment.mockResolvedValueOnce({ enrolled: true });
    event();
    expect((await postWebhook()).status).toBe(200);
    expect(RecurringCards.completeRecurringCardEnrollment).toHaveBeenCalledTimes(1);
  });

  // codex #5434 r1 P1 (pre-push hook r4): the backstop records consent from
  // the current copy only while the version the accept attested
  // (acceptedRecurringCardConsentVersion) is still current. Otherwise it
  // proceeds only on the customer's own authorization row, else skips with
  // one Billing bell — the plan stays accepted, Auto Pay is not enrolled.
  const acceptedWithVersionDb = (version) => {
    const update = jest.fn().mockResolvedValue(1);
    const ledger = ledgerBuilder({ update });
    db.schema = { hasTable: jest.fn(async () => false) };
    db.mockImplementation((table) => {
      if (table === 'stripe_webhook_events') return ledger;
      const row = table === 'estimates'
        ? { id: 'estimate_test', customer_id: 'customer_test', status: 'accepted', estimate_data: { acceptedRecurringCardSetupIntentId: 'seti_old', ...(version ? { acceptedRecurringCardConsentVersion: version } : {}) } }
        : { billing_mode: 'per_application' };
      return { where: jest.fn().mockReturnThis(), first: jest.fn(async () => row) };
    });
    return update;
  };

  test('an accept that attested the CURRENT version enrolls (the routine may record from the current copy)', async () => {
    acceptedWithVersionDb(require('../services/payment-method-consent-text').CONSENT_VERSION);
    RecurringCards.completeRecurringCardEnrollment.mockResolvedValueOnce({ enrolled: true });
    event();
    expect((await postWebhook()).status).toBe(200);
    expect(RecurringCards.completeRecurringCardEnrollment).toHaveBeenCalledTimes(1);
    expect(ConsentService.refuseDeferredConsentRecording).not.toHaveBeenCalled();
  });

  test("an accept that attested an OLDER version proceeds only on the customer's own row under that version", async () => {
    acceptedWithVersionDb('v11_2026-08-25');
    ConsentService.hasConsentSnapshotForVariant.mockResolvedValueOnce(true);
    RecurringCards.completeRecurringCardEnrollment.mockResolvedValueOnce({ enrolled: true });
    event();
    expect((await postWebhook()).status).toBe(200);
    expect(ConsentService.hasConsentSnapshotForVariant).toHaveBeenCalledWith('customer_test', 'pm_old', { version: 'v11_2026-08-25', source: 'estimate_accept' });
    expect(RecurringCards.completeRecurringCardEnrollment).toHaveBeenCalledTimes(1);
  });

  test('an OLDER version with no authorization row is acked WITHOUT enrolling — one bell, nothing recorded', async () => {
    const update = acceptedWithVersionDb('v11_2026-08-25');
    ConsentService.hasConsentSnapshotForVariant.mockResolvedValueOnce(false);
    event();
    expect((await postWebhook()).status).toBe(200);
    expect(RecurringCards.completeRecurringCardEnrollment).not.toHaveBeenCalled();
    expect(ConsentService.refuseDeferredConsentRecording).toHaveBeenCalledWith(expect.objectContaining({ intentId: 'seti_old', stampedVersion: 'v11_2026-08-25', customerId: 'customer_test' }));
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ processed: true }));
  });

  test('a legacy accept (no stamp) proceeds on an enrollment-scoped row, else skips with a bell', async () => {
    acceptedWithVersionDb(null);
    ConsentService.hasEnrollmentScopedConsent.mockResolvedValueOnce(false);
    event();
    expect((await postWebhook()).status).toBe(200);
    expect(RecurringCards.completeRecurringCardEnrollment).not.toHaveBeenCalled();
    expect(ConsentService.refuseDeferredConsentRecording).toHaveBeenCalledWith(expect.objectContaining({ intentId: 'seti_old', stampedVersion: null }));
  });

  test('an accept that persisted the exact authorized snapshot (#5481) enrolls from it even with no version stamp or ledger row', async () => {
    // Pre-push Codex on the merge: the snapshot bound to the accepted intent
    // IS the authorization — recovery must not refuse it for lacking the
    // newer acceptedRecurringCardConsentVersion stamp or a prior ledger row.
    const update = jest.fn().mockResolvedValue(1);
    const ledger = ledgerBuilder({ update });
    db.schema = { hasTable: jest.fn(async () => false) };
    const snapshot = { text: 'By checking this box, I authorize Waves Pest Control, LLC to save this card…', version: 'v11_2026-08-25' };
    db.mockImplementation((table) => {
      if (table === 'stripe_webhook_events') return ledger;
      const row = table === 'estimates'
        ? { id: 'estimate_test', customer_id: 'customer_test', status: 'accepted', estimate_data: { acceptedRecurringCardSetupIntentId: 'seti_old', acceptedRecurringCardConsent: snapshot } }
        : { billing_mode: 'per_application' };
      return { where: jest.fn().mockReturnThis(), first: jest.fn(async () => row) };
    });
    RecurringCards.completeRecurringCardEnrollment.mockResolvedValueOnce({ enrolled: true });
    event();
    expect((await postWebhook()).status).toBe(200);
    expect(ConsentService.refuseDeferredConsentRecording).not.toHaveBeenCalled();
    expect(ConsentService.hasConsentSnapshotForVariant).not.toHaveBeenCalled();
    expect(ConsentService.hasEnrollmentScopedConsent).not.toHaveBeenCalled();
    expect(RecurringCards.completeRecurringCardEnrollment).toHaveBeenCalledWith(expect.objectContaining({ renderedConsent: snapshot }));
  });

  test('an unreadable intent rethrows for Stripe retry with a safe reason code', async () => {
    const update = legacyAcceptedDb();
    StripeService.retrieveSetupIntent.mockRejectedValueOnce(new Error('PrivateStripeWord'));
    event();
    expect((await postWebhook()).status).toBe(500);
    expect(RecurringCards.completeRecurringCardEnrollment).not.toHaveBeenCalled();
    const [, context] = Sentry.captureException.mock.calls[0];
    expect(context.extra.reasonCode).toBe('setup_intent_lookup_failed');
    expect(JSON.stringify(context)).not.toContain('PrivateStripeWord');
    expect(update).not.toHaveBeenCalledWith(expect.objectContaining({ processed: true }));
  });
});

describe('expected-retry Sentry severity and fingerprint separation (NODE-EXPRESS-3N / NODE-EXPRESS-2A)', () => {
  const StripeService = require('../services/stripe');
  const { savedCardAttemptMatchesPaymentIntent } = require('../routes/stripe-webhook-helpers');

  function savedCardActiveDb() {
    const update = jest.fn().mockResolvedValue(1);
    const ledger = ledgerBuilder({ update });
    const invoice = {
      id: 'inv_retry_1',
      customer_id: 'cust_retry_1',
      status: 'sent',
      stripe_payment_intent_id: 'pi_retry_1',
    };
    const attempt = {
      id: 'attempt_active_1',
      invoice_id: invoice.id,
      status: 'claimed',
      stripe_payment_intent_id: 'pi_retry_1',
    };
    db.mockImplementation((table) => {
      if (table === 'stripe_webhook_events') return ledger;
      if (table === 'invoices') {
        return { where: jest.fn().mockReturnThis(), first: jest.fn(async () => invoice) };
      }
      if (table === 'stripe_invoice_charge_attempts') {
        const q = {
          where: jest.fn(() => q),
          whereIn: jest.fn(() => q),
          whereNull: jest.fn(() => q),
          forUpdate: jest.fn(() => q),
          orderBy: jest.fn(() => q),
          first: jest.fn(async () => attempt),
        };
        return q;
      }
      if (table === 'payments') {
        const q = { where: jest.fn(() => q), whereIn: jest.fn(() => q), first: jest.fn(async () => null) };
        return q;
      }
      if (table === 'stripe_orphan_charges') {
        const q = {
          insert: jest.fn(() => q),
          onConflict: jest.fn(() => q),
          ignore: jest.fn(async () => []),
        };
        return q;
      }
      throw new Error(`Unexpected db table: ${table}`);
    });
    return { update, invoice, attempt };
  }

  test('young payment_intent.succeeded active saved-card claim race logs at info in a split bucket while still returning 500 for Stripe retry', async () => {
    const { update } = savedCardActiveDb();
    savedCardAttemptMatchesPaymentIntent.mockReturnValueOnce(true);
    StripeService.savedCardClaimIsStale.mockReturnValueOnce(false);
    StripeService.resolveSettledInvoiceSavedCardChargeAttempt.mockResolvedValueOnce(false);
    mockConstructEvent.mockReturnValue({
      id: 'evt_pi_race_young',
      type: 'payment_intent.succeeded',
      created: Math.floor(Date.now() / 1000) - 20,
      data: {
        object: {
          id: 'pi_retry_1',
          amount: 7717,
          amount_received: 7717,
          payment_method_types: ['card'],
          metadata: {
            source: 'admin_card_on_file',
            waves_invoice_id: 'inv_retry_1',
            saved_card_attempt_id: 'attempt_active_1',
          },
        },
      },
    });

    expect((await postWebhook()).status).toBe(500);
    expect(update).toHaveBeenCalledWith({
      error: 'Saved-card charge attempt attempt_active_1 is still active; retry succeeded webhook',
    });
    expect(update).not.toHaveBeenCalledWith(expect.objectContaining({ processed: true }));
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    const [capturedErr, context] = Sentry.captureException.mock.calls[0];
    expect(capturedErr.message).toBe('stripe-webhook handler failure (payment_intent.succeeded)');
    expect(context).toEqual({
      level: 'info',
      tags: { area: 'stripe-webhook', retryClass: 'expected_retry' },
      extra: {
        eventType: 'payment_intent.succeeded',
        eventId: 'evt_pi_race_young',
        errorName: 'Error',
        errorCode: 'saved_card_attempt_active',
        retryClass: 'expected_retry',
        reasonCode: 'saved_card_attempt_active',
      },
      fingerprint: [
        'stripe-webhook-handler',
        'payment_intent.succeeded',
        'Error',
        'expected_retry',
        'saved_card_attempt_active',
      ],
    });
  });

  test.each([
    ['stale (>10 min)', () => Math.floor(Date.now() / 1000) - 11 * 60],
    ['missing created timestamp', () => undefined],
    ['bogus future skew (>5 min ahead)', () => Math.floor(Date.now() / 1000) + 6 * 60],
  ])('payment_intent.succeeded active saved-card claim escalates to error when event is %s', async (_label, createdFn) => {
    const { update } = savedCardActiveDb();
    savedCardAttemptMatchesPaymentIntent.mockReturnValueOnce(true);
    StripeService.savedCardClaimIsStale.mockReturnValueOnce(false);
    StripeService.resolveSettledInvoiceSavedCardChargeAttempt.mockResolvedValueOnce(false);
    mockConstructEvent.mockReturnValue({
      id: 'evt_pi_race_stuck',
      type: 'payment_intent.succeeded',
      created: createdFn(),
      data: {
        object: {
          id: 'pi_retry_1',
          amount: 7717,
          amount_received: 7717,
          payment_method_types: ['card'],
          metadata: {
            source: 'admin_card_on_file',
            waves_invoice_id: 'inv_retry_1',
            saved_card_attempt_id: 'attempt_active_1',
          },
        },
      },
    });

    expect((await postWebhook()).status).toBe(500);
    expect(update).toHaveBeenCalledWith({
      error: 'Saved-card charge attempt attempt_active_1 is still active; retry succeeded webhook',
    });
    expect(update).not.toHaveBeenCalledWith(expect.objectContaining({ processed: true }));
    const [, context] = Sentry.captureException.mock.calls[0];
    expect(context.level).toBe('error');
    expect(context.tags.retryClass).toBe('stuck_retry');
    expect(context.extra.reasonCode).toBe('saved_card_attempt_stuck');
    expect(context.fingerprint).toEqual([
      'stripe-webhook-handler',
      'payment_intent.succeeded',
      'Error',
      'stuck_retry',
      'saved_card_attempt_stuck',
    ]);
  });

  test('competing public PI racing an active saved-card attempt (double-charge risk) keeps full error severity and original fingerprint', async () => {
    const { update } = savedCardActiveDb();
    const inProgressErr = Object.assign(new Error('charge in progress'), {
      code: 'STRIPE_CHARGE_IN_PROGRESS',
      chargeAttemptId: 'attempt_other_9',
    });
    StripeService.assertNoInvoiceChargeReconciliationPending.mockRejectedValueOnce(inProgressErr);
    mockConstructEvent.mockReturnValue({
      id: 'evt_pi_competing',
      type: 'payment_intent.succeeded',
      created: Math.floor(Date.now() / 1000) - 10,
      data: {
        object: {
          id: 'pi_public_competing',
          amount: 7717,
          amount_received: 7717,
          payment_method_types: ['card'],
          metadata: { waves_invoice_id: 'inv_retry_1' },
        },
      },
    });

    expect((await postWebhook()).status).toBe(500);
    expect(update).toHaveBeenCalledWith({
      error: 'Saved-card charge attempt attempt_other_9 is still active; retry succeeded webhook',
    });
    expect(update).not.toHaveBeenCalledWith(expect.objectContaining({ processed: true }));
    const [, context] = Sentry.captureException.mock.calls[0];
    expect(context.level).toBeUndefined();
    expect(context.tags).toEqual({ area: 'stripe-webhook' });
    expect(context.fingerprint).toEqual(['stripe-webhook-handler', 'payment_intent.succeeded', 'Error']);
  });

  test('setup_intent.succeeded awaiting_accept logs at info while still returning 500 for Stripe retry', async () => {
    const update = jest.fn().mockResolvedValue(1);
    const ledger = ledgerBuilder({ update });
    db.mockImplementation((table) => {
      if (table === 'stripe_webhook_events') return ledger;
      if (table === 'estimates') {
        return {
          where: jest.fn().mockReturnThis(),
          first: jest.fn(async () => ({ id: 'estimate_pending', customer_id: 'cust_1', status: 'sent' })),
        };
      }
      throw new Error(`Unexpected db table: ${table}`);
    });
    mockConstructEvent.mockReturnValue({
      id: 'evt_setup_awaiting_accept',
      type: 'setup_intent.succeeded',
      created: Math.floor(Date.now() / 1000) - 15,
      data: {
        object: {
          id: 'seti_awaiting_1',
          payment_method: 'pm_test_1',
          metadata: { purpose: 'estimate_recurring_card', estimate_id: 'estimate_pending' },
        },
      },
    });

    expect((await postWebhook()).status).toBe(500);
    expect(update).toHaveBeenCalledWith({
      error: 'recurring card capture for estimate estimate_pending is awaiting accept — retry later',
    });
    expect(update).not.toHaveBeenCalledWith(expect.objectContaining({ processed: true }));
    const [, context] = Sentry.captureException.mock.calls[0];
    expect(context.level).toBe('info');
    expect(context.tags).toEqual({
      area: 'stripe-webhook',
      setupIntentPurpose: 'estimate_recurring_card',
      handlerBranch: 'estimate_recurring_card',
      retryClass: 'expected_retry',
    });
    expect(context.fingerprint).toEqual([
      'stripe-webhook-handler',
      'setup_intent.succeeded',
      'Error',
      'estimate_recurring_card',
      'expected_retry',
      'awaiting_accept',
    ]);
  });

  test('setup_intent.succeeded non-awaiting_accept expected_retry keeps default error severity', async () => {
    const update = jest.fn().mockResolvedValue(1);
    const ledger = ledgerBuilder({ update });
    db.schema = { hasTable: jest.fn(async () => false) };
    db.mockImplementation((table) => {
      if (table === 'stripe_webhook_events') return ledger;
      if (table === 'estimates') {
        return {
          where: jest.fn().mockReturnThis(),
          first: jest.fn(async () => ({
            id: 'estimate_accepted',
            customer_id: 'cust_1',
            status: 'accepted',
            estimate_data: {},
          })),
        };
      }
      if (table === 'customers') {
        return { where: jest.fn().mockReturnThis(), first: jest.fn(async () => ({ billing_mode: 'per_application' })) };
      }
      throw new Error(`Unexpected db table: ${table}`);
    });
    StripeService.retrieveSetupIntent.mockRejectedValueOnce(new Error('Stripe transient timeout'));
    mockConstructEvent.mockReturnValue({
      id: 'evt_setup_lookup_failed',
      type: 'setup_intent.succeeded',
      created: Math.floor(Date.now() / 1000) - 15,
      data: {
        object: {
          id: 'seti_lookup_fail_1',
          payment_method: 'pm_test_1',
          metadata: { purpose: 'estimate_recurring_card', estimate_id: 'estimate_accepted' },
        },
      },
    });

    expect((await postWebhook()).status).toBe(500);
    expect(update).toHaveBeenCalledWith({
      error: expect.stringContaining('live read failed'),
    });
    expect(update).not.toHaveBeenCalledWith(expect.objectContaining({ processed: true }));
    const [, context] = Sentry.captureException.mock.calls[0];
    expect(context.level).toBeUndefined();
    expect(context.tags.retryClass).toBe('expected_retry');
    expect(context.extra.reasonCode).toBe('setup_intent_lookup_failed');
  });
});
