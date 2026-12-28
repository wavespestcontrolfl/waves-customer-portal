// The dispute-hold read is not what this suite exercises (its db is a queue of
// canned chains): no active hold. The hold behavior has its own suites.
jest.mock('../services/collections/collection-hold', () => ({
  ...jest.requireActual('../services/collections/collection-hold'),
  messagingHeldByCollectionHold: jest.fn(async () => ({ held: false })),
}));
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/sendgrid-mail', () => ({
  isConfigured: jest.fn(() => true),
  sendOne: jest.fn(),
}));
jest.mock('../services/ops-digest', () => ({ deliverOpsDigest: jest.fn(async () => ({ ok: true })) }));
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));
// The per-customer prep-send lock a customer-linked step runs under:
// pass-through by default; a test flips it to "lease held elsewhere".
jest.mock('../utils/cron-lock', () => ({
  runExclusive: jest.fn(async (_name, fn) => fn()),
  wasLockSkipped: jest.requireActual('../utils/cron-lock').wasLockSkipped,
}));
// The new_lead consultation-booking block — mocked here so the runner's
// OWN behavior (skip when the placeholder is absent, read metadata.lead_id,
// splice the result into html/text) is under test, not the block's own
// eligibility rules (lead-consultation-email-block.test.js's contract).
jest.mock('../services/lead-consultation-email-block', () => ({
  buildConsultationEmailBlock: jest.fn(),
}));
// A customer's payment-failed step rides the shared billing email authority
// (owner ruling 2026-09-27). Its own locks, rechecks and suppression reads are
// pinned in billing-channel-email-authority.test.js and the Postgres suite;
// here it authorizes the enrollment's billing recipient, and a test overrides
// it to refuse at the first read or at the provider handoff.
jest.mock('../services/billing-channel-email-authority', () => ({
  loadBillingEmailContext: jest.fn(),
  dispatchUnderBillingEmailAuthority: jest.fn(),
  blocked: (code, reason, { retryable = false } = {}) => ({
    sent: false, blocked: true, code, reason, deliveryOutcome: 'not_sent', ...(retryable ? { retryable: true } : {}),
  }),
}));

// The deferred-send contact recheck (rerouteForContactEmailOptOut): pass-
// through by default — the same answer the real module gives with the
// contact-login gate off — so every other suite is unchanged; the boundary
// suite below flips its SECOND answer.
jest.mock('../services/contact-notification-prefs', () => ({
  ...jest.requireActual('../services/contact-notification-prefs'),
  rerouteForContactEmailOptOut: jest.fn(async (_customerId, email) => ({ email, rerouted: false })),
}));

const {
  renderAutomationStepContent,
  automationSuppressionGroupKey,
  automationSuppressionMatches,
  activeAutomationSuppressionFor,
  sendStep,
  enrollCustomer,
} = require('../services/automation-runner');
const db = require('../models/db');
const sendgrid = require('../services/sendgrid-mail');
const { deliverOpsDigest } = require('../services/ops-digest');
const { buildConsultationEmailBlock } = require('../services/lead-consultation-email-block');
const BillingEmailAuthority = require('../services/billing-channel-email-authority');
const ContactPrefs = require('../services/contact-notification-prefs');

function chain({ result = [], first, returning, updateResult = 1 } = {}) {
  const q = {};
  [
    'where',
    'whereRaw',
    'whereIn',
    'whereNotIn',
    'whereExists',
    'whereNot',
    'join',
    'whereNotNull',
    'whereNull',
    'whereNotNull',
    'orWhereNotNull',
    'orWhereRaw',
    'orderBy',
    'orderByRaw',
    'limit',
  ].forEach((method) => {
    q[method] = jest.fn(() => q);
  });
  q.insert = jest.fn(() => q);
  q.update = jest.fn(() => Promise.resolve(updateResult));
  q.del = jest.fn(() => Promise.resolve(1));
  q.first = jest.fn(async () => first);
  q.returning = jest.fn(() => Promise.resolve(returning || []));
  q.then = (resolve, reject) => Promise.resolve(result).then(resolve, reject);
  q.catch = (reject) => Promise.resolve(result).catch(reject);
  return q;
}

// Records the clauses a query builds; nested where / orWhere callbacks run
// against the same recorder, so a group shows as '(' ... ')'.
function recordingQuery(first) {
  const calls = [];
  const q = { first: jest.fn(async () => first) };
  ['where', 'orWhere', 'whereNotNull', 'orWhereRaw'].forEach((method) => {
    q[method] = jest.fn((...args) => {
      if (typeof args[0] !== 'function') {
        calls.push([method, ...args]);
        return q;
      }
      calls.push([method, '(']);
      args[0](q);
      calls.push([')']);
      return q;
    });
  });
  return { q, calls };
}

function setDbQueues(queues) {
  const tableQueues = new Map(Object.entries(queues));
  db.mockImplementation((table) => {
    const queue = tableQueues.get(table);
    if (!queue || !queue.length) throw new Error(`Unexpected db table ${table}`);
    return queue.shift();
  });
  // Customer-linked enrollments ride a customer-comms-locked transaction
  // (r21) — pass the queue-backed connection through with a raw stub for
  // the advisory lock.
  db.transaction = jest.fn(async (fn) => {
    const trx = (table) => db(table);
    trx.raw = jest.fn(async () => ({ rows: [] }));
    return fn(trx);
  });
}

describe('automation runner rendering', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  });

  test('renders service automation content without newsletter chrome or legal unsubscribe text', () => {
    const rendered = renderAutomationStepContent({
      template: { asm_group: 'service' },
      htmlBody: '<p>Hi {{first_name}}, your estimate is ready.</p>',
      textBody: 'Hi {{first_name}}, your estimate is ready.',
      customer: { first_name: 'Taylor', email: 'taylor@example.com' },
      asmGroupId: 202,
    });

    expect(rendered.html).toContain('Waves');
    expect(rendered.html).toContain('Hi Taylor');
    expect(rendered.html).not.toContain('Waves Newsletter');
    expect(rendered.html).not.toContain('<%asm_group_unsubscribe_raw_url%>');
    expect(rendered.text).toBe('Hi Taylor, your estimate is ready.');
  });

  test('renders marketing automation content with service chrome but keeps the unsubscribe footer', () => {
    const rendered = renderAutomationStepContent({
      template: { asm_group: 'newsletter' },
      htmlBody: '<p>Hi {{first_name}}, thanks for your interest in Waves.</p>',
      textBody: 'Hi {{first_name}}, thanks for your interest in Waves.',
      customer: { first_name: 'Taylor', email: 'taylor@example.com' },
      asmGroupId: 101,
    });

    // Newsletter chrome is reserved for actual newsletter sends — marketing
    // drips (new_lead/cold_lead/referral_nudge) wear the service shell.
    expect(rendered.html).not.toContain('Waves Newsletter');
    expect(rendered.html).toContain('Hi Taylor');
    // Still a commercial email on the marketing ASM group: the visible
    // unsubscribe link must survive the wrapper swap.
    expect(rendered.html).toContain('<%asm_group_unsubscribe_raw_url%>');
    expect(rendered.text).toContain('Hi Taylor, thanks for your interest in Waves.');
    expect(rendered.text).toContain('Unsubscribe: <%asm_group_unsubscribe_raw_url%>');
  });

  // Sweep #4616 B2: a lead form can carry markup in the name field and a
  // stranger's address in the email field. The HTML email must show that
  // markup as inert text; the plain-text part shows it as typed.
  test('escapes form-typed names in the HTML body and keeps the text body as typed', () => {
    const rendered = renderAutomationStepContent({
      template: { asm_group: 'service' },
      htmlBody: '<p>Hi {{first_name}} {{last_name}} ({{email}})</p>',
      textBody: 'Hi {{first_name}} {{last_name}} ({{email}})',
      customer: {
        first_name: '<a href="https://evil.example">Claim',
        last_name: 'prize</a>',
        email: 'x"onmouseover="y@example.com',
      },
      asmGroupId: 202,
    });

    expect(rendered.html).not.toContain('href="https://evil.example"');
    expect(rendered.html).toContain('Hi &lt;a href=&quot;https://evil.example&quot;&gt;Claim prize&lt;/a&gt; (x&quot;onmouseover=&quot;y@example.com)');
    expect(rendered.text).toBe('Hi <a href="https://evil.example">Claim prize</a> (x"onmouseover="y@example.com)');
  });

  test('a name holding $& or $\' is inserted as typed, not as replace() syntax', () => {
    const rendered = renderAutomationStepContent({
      template: { asm_group: 'service' },
      htmlBody: '<p>Hi {{first_name}}, welcome.</p>',
      textBody: 'Hi {{first_name}}, welcome.',
      customer: { first_name: "A$&B$'", email: 'a@example.com' },
      asmGroupId: 202,
    });

    expect(rendered.text).toBe("Hi A$&B$', welcome.");
    expect(rendered.html).toContain('Hi A$&amp;B$&#39;, welcome.');
  });
});

describe('automation runner suppression guardrails', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  });

  test('maps automation ASM groups to local email preference groups', () => {
    expect(automationSuppressionGroupKey({ asm_group: 'newsletter' })).toBe('marketing_newsletter');
    expect(automationSuppressionGroupKey({ asm_group: 'service' })).toBe('service_operational');
    expect(automationSuppressionGroupKey({})).toBe('service_operational');
  });

  test('matches group-scoped and global suppressions for automations', () => {
    const newsletterTemplate = { asm_group: 'newsletter' };
    const serviceTemplate = { asm_group: 'service' };

    expect(automationSuppressionMatches(newsletterTemplate, {
      suppression_type: 'manual',
      group_key: 'marketing_newsletter',
    })).toBe(true);
    expect(automationSuppressionMatches(newsletterTemplate, {
      suppression_type: 'manual',
      group_key: 'service_operational',
    })).toBe(false);
    expect(automationSuppressionMatches(serviceTemplate, {
      suppression_type: 'manual',
      group_key: 'service_operational',
    })).toBe(true);
    expect(automationSuppressionMatches(serviceTemplate, {
      suppression_type: 'bounce',
      group_key: 'marketing_newsletter',
    })).toBe(true);
    expect(automationSuppressionMatches(newsletterTemplate, {
      suppression_type: 'unsubscribe',
      group_key: null,
    })).toBe(true);
  });

  test('loads the first active suppression that applies to the automation stream', async () => {
    const serviceSuppression = {
      id: 'suppression-2',
      email: 'customer@example.com',
      suppression_type: 'manual',
      group_key: 'service_operational',
      status: 'active',
    };
    setDbQueues({
      email_suppressions: [
        chain({
          result: [
            {
              id: 'suppression-1',
              email: 'customer@example.com',
              suppression_type: 'manual',
              group_key: 'marketing_newsletter',
              status: 'active',
            },
            serviceSuppression,
          ],
        }),
      ],
    });

    await expect(activeAutomationSuppressionFor(
      { asm_group: 'service' },
      'Customer@Example.com',
    )).resolves.toEqual(serviceSuppression);
  });

  test('blocks real automation sends for locally suppressed recipients', async () => {
    const sendUpdate = chain();
    const enrollmentUpdate = chain();
    setDbQueues({
      automation_enrollments: [
        chain({
          first: {
            id: 'enrollment-1',
            template_key: 'cold_lead',
            status: 'active',
            current_step: 0,
            email: 'customer@example.com',
            first_name: 'Sam',
            last_name: 'Customer',
          },
        }),
        enrollmentUpdate,
      ],
      automation_templates: [
        chain({ first: { key: 'cold_lead', name: 'Cold Lead', asm_group: 'newsletter' } }),
      ],
      automation_steps: [
        chain({
          result: [{
            id: 'step-1',
            step_order: 1,
            subject: 'Hi {{first_name}}',
            html_body: '<p>Hello {{first_name}}</p>',
            text_body: 'Hello {{first_name}}',
            from_email: 'automations@wavespestcontrol.com',
            enabled: true,
          }],
        }),
      ],
      automation_step_sends: [
        chain({ returning: [{ id: 'send-1' }] }),
        sendUpdate,
      ],
      email_suppressions: [
        chain({
          result: [{
            id: 'suppression-1',
            email: 'customer@example.com',
            suppression_type: 'unsubscribe',
            group_key: 'marketing_newsletter',
            status: 'active',
          }],
        }),
      ],
    });

    await expect(sendStep('enrollment-1')).resolves.toEqual({
      sent: false,
      blocked: true,
      reason: 'Suppressed: unsubscribe (marketing_newsletter)',
    });
    expect(sendgrid.sendOne).not.toHaveBeenCalled();
    expect(sendUpdate.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'blocked',
      failure_reason: 'Suppressed: unsubscribe (marketing_newsletter)',
    }));
    expect(enrollmentUpdate.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'cancelled',
      next_send_at: null,
    }));
  });

  function paymentFailedQueues({ enrollmentUpdate = chain(), sendUpdate = chain(), suppressions = [] } = {}) {
    const enrollment = {
      id: 'enrollment-1', template_key: 'payment_failed', customer_id: 'cust-1', status: 'active',
      current_step: 0, email: 'customer@example.com', first_name: 'Sam', last_name: 'Customer',
    };
    setDbQueues({
      automation_enrollments: [chain({ first: enrollment }), chain({ first: enrollment }), enrollmentUpdate],
      automation_templates: [chain({ first: { key: 'payment_failed', name: 'Payment Failed', asm_group: 'service' } })],
      automation_steps: [chain({ result: [{ id: 'step-1', step_order: 0, subject: 'Payment issue',
        html_body: '<p>Please update payment.</p>', text_body: 'Please update payment.',
        from_email: 'automations@wavespestcontrol.com', enabled: true }] })],
      automation_step_sends: [chain({ returning: [{ id: 'send-1' }] }), sendUpdate],
      email_suppressions: [chain({ result: suppressions })],
    });
    return { enrollmentUpdate, sendUpdate };
  }

  function authorizeBillingRecipient(email = 'customer@example.com', name = 'Sam Customer') {
    BillingEmailAuthority.loadBillingEmailContext.mockReset().mockResolvedValue({
      category: 'payment_issue', recipient: { email, name }, recipientEmail: email,
    });
    BillingEmailAuthority.dispatchUnderBillingEmailAuthority.mockReset()
      .mockImplementation(async ({ dispatch, state }) => {
        await dispatch('authority-trx', providerBoundaryCheck);
        state.providerAccepted = true;
        return { ok: true };
      });
  }
  const providerBoundaryCheck = jest.fn(async () => ({ ok: true }));

  test('a customer\'s payment-failed step goes to the billing recipient through the shared billing email authority', async () => {
    paymentFailedQueues();
    authorizeBillingRecipient();
    sendgrid.sendOne.mockResolvedValue({ messageId: 'sg-billing' });

    await expect(sendStep('enrollment-1')).resolves.toMatchObject({ sent: true, done: true });

    const input = { customerId: 'cust-1', channel: 'email', metadata: { billingDeliveryCategory: 'payment_issue' } };
    expect(BillingEmailAuthority.loadBillingEmailContext).toHaveBeenCalledWith(input);
    expect(BillingEmailAuthority.dispatchUnderBillingEmailAuthority).toHaveBeenCalledWith(expect.objectContaining({
      input, recipientEmail: 'customer@example.com', emailSuppression: expect.any(Function),
    }));
    // The authority's final check rides into sendOne, which runs it right
    // before the provider request (#5041).
    expect(sendgrid.sendOne).toHaveBeenCalledWith(expect.objectContaining({
      to: 'customer@example.com', providerBoundaryCheck,
    }));
  });

  test('the locked suppression recheck is this automation\'s own group, read on the authority\'s transaction', async () => {
    paymentFailedQueues();
    authorizeBillingRecipient();
    sendgrid.sendOne.mockResolvedValue({ messageId: 'sg-billing' });
    await sendStep('enrollment-1');
    const { emailSuppression } = BillingEmailAuthority.dispatchUnderBillingEmailAuthority.mock.calls[0][0];

    const groupUnsubscribe = { suppression_type: 'unsubscribe', group_key: 'service_operational', status: 'active' };
    const trx = jest.fn(() => chain({ result: [groupUnsubscribe] }));
    await expect(emailSuppression(trx, 'customer@example.com')).resolves.toMatchObject({
      code: 'EMAIL_SUPPRESSED', reason: 'Suppressed: unsubscribe (service_operational)',
    });
    expect(trx).toHaveBeenCalledWith('email_suppressions');

    const newsletterOnly = jest.fn(() => chain({ result: [{ suppression_type: 'unsubscribe', group_key: 'marketing_newsletter' }] }));
    await expect(emailSuppression(newsletterOnly, 'customer@example.com')).resolves.toBeNull();
  });

  test.each([
    ['an explicit payment-issue choice without Email', {
      code: 'BILLING_PREFERENCES_CHANGED', reason: 'Email is not selected for this billing category', retryable: true, deferred: true,
    }, 'billing_email_deselected'],
    ['the portal-wide email switch', { code: 'BILLING_EMAIL_DISABLED', reason: 'Email notifications are disabled for this customer' },
      'billing_email_disabled'],
    ['no billing email on file', { code: 'NO_EMAIL_RECIPIENT', reason: 'No billing email recipient is available' },
      'no_email_recipient'],
    ['a deleted customer', { code: 'CUSTOMER_NOT_FOUND', reason: 'Customer is unavailable' }, 'customer_not_found'],
  ])('%s at the first read cancels the enrollment, as before', async (_label, block, cancelReason) => {
    const { enrollmentUpdate, sendUpdate } = paymentFailedQueues();
    authorizeBillingRecipient();
    BillingEmailAuthority.loadBillingEmailContext.mockResolvedValueOnce({ error: { blocked: true, ...block } });

    await expect(sendStep('enrollment-1')).resolves.toEqual({ sent: false, blocked: true, reason: block.reason });
    expect(sendgrid.sendOne).not.toHaveBeenCalled();
    expect(sendUpdate.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'blocked', failure_reason: block.reason }));
    expect(enrollmentUpdate.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'cancelled', next_send_at: null }));
    expect(db.raw.mock.calls.at(-1)[1]).toEqual([JSON.stringify(cancelReason)]);
  });

  test('an unreadable billing context leaves the step due instead of failing or cancelling the enrollment', async () => {
    const { enrollmentUpdate, sendUpdate } = paymentFailedQueues();
    authorizeBillingRecipient();
    BillingEmailAuthority.loadBillingEmailContext.mockRejectedValueOnce(new Error('connection reset'));

    await expect(sendStep('enrollment-1')).resolves.toEqual({
      sent: false, deferred: true, reason: 'Billing email authority could not be verified',
    });
    expect(sendgrid.sendOne).not.toHaveBeenCalled();
    expect(sendUpdate.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }));
    expect(enrollmentUpdate.update).not.toHaveBeenCalled();
  });

  test.each([
    ['a suppression found under the recipient lock cancels', {
      code: 'EMAIL_SUPPRESSED', reason: 'Suppressed: bounce',
    }, 'cancelled'],
    ['a staff do-not-contact cancels', { code: 'SUPPRESSED_MANUAL_DNC', reason: 'manual_dnc' }, 'cancelled'],
    ['a recipient that moved mid-send stays due', {
      code: 'EMAIL_RECIPIENT_CHANGED', reason: 'Billing email recipient changed before delivery', retryable: true,
    }, 'due'],
  ])('at the provider handoff, %s', async (_label, block, outcome) => {
    const { enrollmentUpdate } = paymentFailedQueues();
    authorizeBillingRecipient();
    BillingEmailAuthority.dispatchUnderBillingEmailAuthority.mockImplementationOnce(async ({ state }) => {
      state.boundaryBlock = { blocked: true, ...block };
      return { ok: false };
    });

    const result = await sendStep('enrollment-1');

    expect(sendgrid.sendOne).not.toHaveBeenCalled();
    if (outcome === 'cancelled') {
      expect(result).toEqual({ sent: false, blocked: true, reason: block.reason });
      expect(enrollmentUpdate.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'cancelled' }));
    } else {
      expect(result).toEqual({ sent: false, deferred: true, reason: block.reason });
      expect(enrollmentUpdate.update).not.toHaveBeenCalled();
    }
  });

  test('a suppression on the address snapshotted at enrollment does not cancel a step whose billing recipient moved', async () => {
    // The old address bounced; billing now goes to the bookkeeper.
    const { enrollmentUpdate } = paymentFailedQueues({
      suppressions: [{ suppression_type: 'bounce', group_key: null, status: 'active' }],
    });
    authorizeBillingRecipient('bookkeeper@example.com', 'Jordan Lee');

    await expect(sendStep('enrollment-1')).resolves.toEqual({
      sent: false, deferred: true, reason: 'billing_recipient_changed',
    });
    expect(enrollmentUpdate.update).toHaveBeenCalledWith(expect.objectContaining({ email: 'bookkeeper@example.com' }));
    expect(enrollmentUpdate.update).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'cancelled' }));
  });

  test('an operator test send goes straight to the test address, outside the billing authority', async () => {
    paymentFailedQueues();
    authorizeBillingRecipient();
    sendgrid.sendOne.mockResolvedValue({ messageId: 'sg-test' });

    await expect(sendStep('enrollment-1', { testRecipient: 'owner@example.com' }))
      .resolves.toMatchObject({ sent: true, test: true });
    expect(BillingEmailAuthority.loadBillingEmailContext).not.toHaveBeenCalled();
    expect(sendgrid.sendOne).toHaveBeenCalledWith(expect.objectContaining({ to: 'owner@example.com' }));
  });

  test('a billing recipient changed since enrollment re-points the enrollment and sends next tick, re-rendered', async () => {
    const { enrollmentUpdate, sendUpdate } = paymentFailedQueues();
    authorizeBillingRecipient('bookkeeper@example.com', 'Jordan Lee');

    await expect(sendStep('enrollment-1')).resolves.toEqual({
      sent: false, deferred: true, reason: 'billing_recipient_changed',
    });
    expect(sendgrid.sendOne).not.toHaveBeenCalled();
    expect(BillingEmailAuthority.dispatchUnderBillingEmailAuthority).not.toHaveBeenCalled();
    expect(sendUpdate.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'blocked', failure_reason: 'Billing recipient changed since enrollment',
    }));
    expect(enrollmentUpdate.where).toHaveBeenCalledWith({ id: 'enrollment-1', current_step: 0 });
    expect(enrollmentUpdate.update).toHaveBeenCalledWith(expect.objectContaining({
      email: 'bookkeeper@example.com', first_name: 'Jordan', last_name: 'Lee',
    }));
  });

  // Collections DISPUTE hold (owner ruling 2026-09-30, #5424 round 10): the payment-failed
  // email's hold check rides the authority's preSendCheck, which the authority re-runs at the
  // FINAL provider boundary - not only in the one-time suppression callback.
  describe('collections dispute hold rides the authority\'s final provider-boundary check', () => {
    const Hold = require('../services/collections/collection-hold');
    afterEach(() => { Hold.messagingHeldByCollectionHold.mockReset().mockResolvedValue({ held: false }); });

    test('the authority call carries a hold-aware preSendCheck that refuses with the retryable defer code', async () => {
      paymentFailedQueues();
      authorizeBillingRecipient();
      sendgrid.sendOne.mockResolvedValue({ messageId: 'sg-billing' });
      await sendStep('enrollment-1');
      const { preSendCheck, emailSuppression } = BillingEmailAuthority.dispatchUnderBillingEmailAuthority.mock.calls[0][0];
      expect(preSendCheck).toEqual(expect.any(Function));

      const trx = jest.fn();
      await expect(preSendCheck({ channel: 'email', database: trx, providerBoundary: true })).resolves.toEqual({ ok: true });
      expect(Hold.messagingHeldByCollectionHold).toHaveBeenLastCalledWith('cust-1', trx);

      Hold.messagingHeldByCollectionHold.mockResolvedValueOnce({ held: true });
      await expect(preSendCheck({ channel: 'email', database: trx, providerBoundary: true })).resolves.toMatchObject({
        ok: false, code: 'COLLECTION_HOLD_DEFER', retryable: true,
      });
      Hold.messagingHeldByCollectionHold.mockResolvedValueOnce({ held: true, reason: 'lookup_failed' });
      await expect(preSendCheck({ channel: 'email', database: trx })).resolves.toMatchObject({
        ok: false, code: 'COLLECTION_HOLD_DEFER', retryable: true, reason: expect.stringContaining('lookup failed'),
      });
      // The one-time suppression callback no longer owns the hold read.
      Hold.messagingHeldByCollectionHold.mockClear();
      await emailSuppression(jest.fn(() => chain({ result: [] })), 'customer@example.com');
      expect(Hold.messagingHeldByCollectionHold).not.toHaveBeenCalled();
    });

    test('a hold that commits during request preparation is caught at the final boundary: no send, step deferred, enrollment kept', async () => {
      const { enrollmentUpdate } = paymentFailedQueues();
      authorizeBillingRecipient();
      // Emulate the authority's providerBoundaryCheck: it re-runs preSendCheck (providerBoundary
      // true) right before the request, and a refusal lands on state.boundaryBlock.
      BillingEmailAuthority.dispatchUnderBillingEmailAuthority.mockImplementationOnce(async ({ preSendCheck, dispatch, state }) => {
        const boundary = async () => {
          const verdict = await preSendCheck({ channel: 'email', database: 'authority-trx', providerBoundary: true });
          if (verdict.ok === true) return { ok: true };
          state.boundaryBlock = BillingEmailAuthority.blocked(verdict.code, verdict.reason, { retryable: verdict.retryable });
          throw Object.assign(new Error(verdict.reason), { providerBoundaryBlocked: true });
        };
        // Clear at the pre-dispatch read; a hold commits while the provider request is prepared.
        await preSendCheck({ channel: 'email', database: 'authority-trx' });
        Hold.messagingHeldByCollectionHold.mockResolvedValueOnce({ held: true });
        try { await dispatch('authority-trx', boundary); } catch (err) { if (!err.providerBoundaryBlocked) throw err; }
        return { ok: false };
      });
      sendgrid.sendOne.mockImplementationOnce(async ({ providerBoundaryCheck }) => { await providerBoundaryCheck(); return { messageId: 'never' }; });

      const result = await sendStep('enrollment-1');
      expect(result).toMatchObject({ sent: false, deferred: true, held: true });
      expect(enrollmentUpdate.update).toHaveBeenCalledWith(expect.objectContaining({ next_send_at: expect.any(Date) }));
      expect(enrollmentUpdate.update).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'cancelled' }));
    });
  });

  // service_renewal is termite-bond renewal copy: an enrollment queued before
  // the enrollment gate existed (or whose bond was cleared since) must be
  // cancelled at delivery, never sent.
  function renewalQueues({ bondRow, sendUpdate = chain(), enrollmentUpdate = chain() }) {
    const enrollment = {
      id: 'enrollment-r', template_key: 'service_renewal', customer_id: 'cust-r', status: 'active',
      current_step: 0, email: 'customer@example.com', first_name: 'Sam', last_name: 'Customer',
    };
    setDbQueues({
      automation_enrollments: [chain({ first: enrollment }), chain({ first: enrollment }), enrollmentUpdate],
      automation_templates: [chain({ first: { key: 'service_renewal', name: 'Service Renewal Reminder', asm_group: 'service' } })],
      automation_steps: [chain({ result: [{ id: 'step-1', step_order: 0, subject: 'Your termite bond is coming up for renewal',
        html_body: '<p>Renew your bond.</p>', text_body: 'Renew your bond.',
        from_email: 'automations@wavespestcontrol.com', enabled: true }] })],
      automation_step_sends: [chain({ returning: [{ id: 'send-r' }] }), sendUpdate],
      email_suppressions: [chain({ result: [] })],
      customers: [chain({ first: bondRow })],
    });
    return { sendUpdate, enrollmentUpdate };
  }

  test('a queued service_renewal for a customer with no bond is cancelled, not sent', async () => {
    const { sendUpdate, enrollmentUpdate } = renewalQueues({ bondRow: { termite_renewal_date: null } });

    await expect(sendStep('enrollment-r')).resolves.toEqual({
      sent: false, blocked: true, reason: 'No termite bond on file',
    });
    expect(sendgrid.sendOne).not.toHaveBeenCalled();
    expect(sendUpdate.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'blocked', failure_reason: 'No termite bond on file',
    }));
    expect(enrollmentUpdate.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'cancelled', next_send_at: null,
    }));
  });

  test('a queued service_renewal for a bond customer still sends', async () => {
    renewalQueues({ bondRow: { termite_renewal_date: '2026-11-01' } });
    sendgrid.sendOne.mockResolvedValue({ messageId: 'sg-renewal' });

    await expect(sendStep('enrollment-r')).resolves.toMatchObject({ sent: true, done: true });
    expect(sendgrid.sendOne).toHaveBeenCalledTimes(1);
  });

  // OWNER RULING (2026-10-29, "fix estimate email"): the estimate_sent
  // follow-up stops once the customer accepts. Checked at delivery, so every
  // accept path counts.
  const ENROLLED_AT = new Date('2026-10-29T16:33:00Z');
  function estimateFollowUpQueues({ enrollment: overrides = {}, acceptedRow, sendUpdate = chain(), enrollmentUpdate = chain() } = {}) {
    const enrollment = {
      id: 'enrollment-e', template_key: 'estimate_sent', customer_id: 'cust-e', status: 'active',
      current_step: 0, email: 'customer@example.com', first_name: 'Sam', last_name: 'Customer',
      enrolled_at: ENROLLED_AT, metadata: { estimate_id: 'est-1' }, ...overrides,
    };
    const estimates = recordingQuery(acceptedRow);
    setDbQueues({
      // A customer-linked step re-reads its row under the prep-send lock.
      automation_enrollments: enrollment.customer_id
        ? [chain({ first: enrollment }), chain({ first: enrollment }), enrollmentUpdate]
        : [chain({ first: enrollment }), enrollmentUpdate],
      automation_templates: [chain({ first: { key: 'estimate_sent', name: 'Estimate Sent', asm_group: 'service' } })],
      automation_steps: [chain({ result: [{ id: 'step-1', step_order: 0, subject: 'A quick note on your Waves estimate, {{first_name}}',
        html_body: '<p>Any questions?</p>', text_body: 'Any questions?',
        from_email: 'automations@wavespestcontrol.com', enabled: true }] })],
      automation_step_sends: [chain({ returning: [{ id: 'send-e' }] }), sendUpdate],
      email_suppressions: [chain({ result: [] })],
      estimates: [estimates.q],
    });
    return { sendUpdate, enrollmentUpdate, clauses: estimates.calls };
  }

  test('an estimate_sent follow-up is cancelled, not sent, once the customer has accepted', async () => {
    const { sendUpdate, enrollmentUpdate, clauses } = estimateFollowUpQueues({ acceptedRow: { id: 'est-1' } });

    await expect(sendStep('enrollment-e')).resolves.toEqual({
      sent: false, blocked: true, reason: 'The customer accepted the estimate',
    });
    expect(sendgrid.sendOne).not.toHaveBeenCalled();
    expect(sendUpdate.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'blocked', failure_reason: 'The customer accepted the estimate',
    }));
    expect(enrollmentUpdate.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'cancelled',
      next_send_at: null,
      metadata: { sql: expect.stringContaining('{cancel_reason}'), bindings: [JSON.stringify('estimate_accepted')] },
    }));
    // The estimate whose send enrolled this episode (accepted at any time, so
    // mid-send too), or any estimate for this customer or address accepted
    // since the episode began.
    expect(clauses).toEqual([
      ['whereNotNull', 'accepted_at'],
      ['where', '('],
      ['orWhere', 'id', 'est-1'],
      ['orWhere', '('],
      ['where', 'accepted_at', '>=', ENROLLED_AT],
      ['where', '('],
      ['orWhere', 'customer_id', 'cust-e'],
      ['orWhereRaw', 'lower(trim(customer_email)) = ?', ['customer@example.com']],
      [')'],
      [')'],
      [')'],
    ]);
  });

  test('an estimate_sent follow-up with no accepted estimate still sends', async () => {
    estimateFollowUpQueues({ acceptedRow: undefined });
    sendgrid.sendOne.mockResolvedValue({ messageId: 'sg-estimate' });

    await expect(sendStep('enrollment-e')).resolves.toMatchObject({ sent: true, done: true });
    expect(sendgrid.sendOne).toHaveBeenCalledTimes(1);
  });

  test('an unstamped lead enrollment (queued before the stamp, or a manual trigger) matches its own address since it was queued', async () => {
    const { clauses } = estimateFollowUpQueues({
      enrollment: { customer_id: null, metadata: {} },
      acceptedRow: { id: 'est-2' },
    });

    await expect(sendStep('enrollment-e')).resolves.toMatchObject({
      blocked: true, reason: 'The customer accepted the estimate',
    });
    expect(sendgrid.sendOne).not.toHaveBeenCalled();
    expect(clauses).toEqual([
      ['whereNotNull', 'accepted_at'],
      ['where', '('],
      ['orWhere', '('],
      ['where', 'accepted_at', '>=', ENROLLED_AT],
      ['where', '('],
      ['orWhereRaw', 'lower(trim(customer_email)) = ?', ['customer@example.com']],
      [')'],
      [')'],
      [')'],
    ]);
  });
});

describe('referral_nudge at delivery (GATE_REFERRAL_STEP2)', () => {
  const engine = require('../services/referral-engine');
  const gates = require('../config/feature-gates').gates;
  let savedGate;
  beforeEach(() => {
    jest.clearAllMocks();
    db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
    db.fn = { now: jest.fn(() => 'NOW()') };
    savedGate = gates.referralStep2;
    gates.referralStep2 = true;
  });
  afterEach(() => { gates.referralStep2 = savedGate; jest.restoreAllMocks(); });

  function nudgeQueues({ sendUpdate = chain(), enrollmentUpdate = chain(), stepBodies = {}, enrollmentPatch = {}, sendInsert = chain({ returning: [{ id: 'send-n' }] }) } = {}) {
    const enrollment = {
      id: 'enrollment-n', template_key: 'referral_nudge', customer_id: 'cust-n', status: 'active',
      current_step: 0, email: 'member@example.com', first_name: 'Sam', last_name: 'Member',
      enrolled_at: new Date('2026-11-01T12:00:00Z'), metadata: {}, ...enrollmentPatch,
    };
    setDbQueues({
      // An enrollment with no customer is read once (no customer lock), so its queue has one read fewer.
      automation_enrollments: [chain({ first: enrollment }), ...(enrollment.customer_id ? [chain({ first: enrollment })] : []), enrollmentUpdate],
      automation_templates: [chain({ first: { key: 'referral_nudge', name: 'Referral Nudge', asm_group: 'service' } })],
      automation_steps: [chain({ result: [{ id: 'step-1', step_order: 0, subject: 'Share Waves, {{first_name}}',
        html_body: '<p>Share it.</p>', text_body: 'Share it.', from_email: 'automations@wavespestcontrol.com', enabled: true, ...stepBodies }] })],
      automation_step_sends: [sendInsert, sendUpdate],
      email_suppressions: [chain({ result: [] })],
    });
    return { sendUpdate, enrollmentUpdate, sendInsert };
  }

  test('a member who reached the yearly limit is cancelled, not sent', async () => {
    jest.spyOn(engine, 'referralOfferDecision').mockResolvedValue({ gateOn: true, skip: false, atLimit: true, reason: 'at the yearly limit' });
    const { sendUpdate, enrollmentUpdate } = nudgeQueues();
    await expect(sendStep('enrollment-n')).resolves.toEqual({ sent: false, blocked: true, reason: 'The member reached the yearly referral credit limit' });
    expect(sendgrid.sendOne).not.toHaveBeenCalled();
    expect(sendUpdate.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'blocked' }));
    expect(enrollmentUpdate.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'cancelled', metadata: { sql: expect.stringContaining('{cancel_reason}'), bindings: [JSON.stringify('referral_yearly_limit')] },
    }));
  });

  test('unreadable program settings, or a paused program, defer the send: the enrollment is never cancelled', async () => {
    for (const reason of ['settings unavailable', 'program paused']) {
      jest.spyOn(engine, 'referralOfferDecision').mockResolvedValue({ gateOn: true, skip: true, atLimit: false, reason });
      const { enrollmentUpdate } = nudgeQueues();
      await expect(sendStep('enrollment-n')).resolves.toMatchObject({ sent: false, deferred: true });
      expect(sendgrid.sendOne).not.toHaveBeenCalled();
      expect(enrollmentUpdate.update).toHaveBeenCalledWith(expect.objectContaining({ next_send_at: expect.any(Date) }));
      expect(enrollmentUpdate.update).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'cancelled' }));
    }
  });

  test('a member under the limit still gets it, and the gate off never checks', async () => {
    const spy = jest.spyOn(engine, 'referralOfferDecision').mockResolvedValue({ gateOn: true, skip: false, atLimit: false });
    nudgeQueues();
    sendgrid.sendOne.mockResolvedValue({ messageId: 'sg-nudge' });
    await expect(sendStep('enrollment-n')).resolves.toMatchObject({ sent: true });
    expect(spy).toHaveBeenCalledTimes(1);

    // Gate off: the real decision answers at once, reading nothing and promising nothing.
    spy.mockRestore();
    gates.referralStep2 = false;
    await expect(engine.referralOfferDecision(db, 'cust-n')).resolves.toEqual({ gateOn: false, skip: false, atLimit: false });
    nudgeQueues();
    sendgrid.sendOne.mockResolvedValue({ messageId: 'sg-nudge-2' });
    await expect(sendStep('enrollment-n')).resolves.toMatchObject({ sent: true });
  });

  describe('the words of a stored referral_nudge step (GATE_REFERRAL_STEP2)', () => {
    const SEED = (field) => require('../models/migrations/20260926120200_customer_copy_audit_automations')
      ._STEP_SWAPS.find((x) => x.key === 'referral_nudge' && x.field === field).after;
    const sentMail = () => sendgrid.sendOne.mock.calls[0][0];
    const decide = (decision) => jest.spyOn(engine, 'referralOfferDecision').mockResolvedValue(decision);
    const ON = { gateOn: true, skip: false, atLimit: false, memberCents: 2500, refereeCents: 5000 };

    test('gate on: the seeded sentence becomes the approved words in both bodies, from ONE decision read that also decides delivery', async () => {
      const spy = decide(ON);
      const { sendInsert } = nudgeQueues({ stepBodies: { html_body: SEED('html_body'), text_body: SEED('text_body') } });
      sendgrid.sendOne.mockResolvedValue({ messageId: 'sg-words' });
      await expect(sendStep('enrollment-n')).resolves.toMatchObject({ sent: true });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(db, 'cust-n');
      // The read stays at the delivery check: after the send row is written, never before it.
      expect(spy.mock.invocationCallOrder[0]).toBeGreaterThan(sendInsert.insert.mock.invocationCallOrder[0]);
      expect(sentMail().html).toContain('When a neighbor, friend or family member starts a recurring plan with your link, they get a <strong>$50 account credit</strong> after their first service. After we complete their first service, you get a <strong>$25 account credit</strong>.');
      expect(sentMail().text).toContain('Share your referral link from the Refer tab in your portal. When a neighbor, friend or family member starts a recurring plan with your link, they get a $50 account credit after their first service. After we complete their first service, you get a $25 account credit. Or reply with their name');
    });

    test('gate off: the stored bodies are sent exactly as stored and nothing is read for the words', async () => {
      gates.referralStep2 = false;
      const spy = jest.spyOn(engine, 'referralOfferDecision');
      nudgeQueues({ stepBodies: { html_body: SEED('html_body'), text_body: SEED('text_body') } });
      sendgrid.sendOne.mockResolvedValue({ messageId: 'sg-off' });
      await expect(sendStep('enrollment-n')).resolves.toMatchObject({ sent: true });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(sentMail().html).toContain('When a neighbor, friend, or family member signs up for a recurring plan with it and we complete their first service, you each get a <strong>$25 account credit</strong>.');
      expect(sentMail().text).toContain('Share your referral link from the Refer tab in your portal \u2014 when a neighbor signs up for a recurring plan with it and we complete their first service, you each get a $25 account credit. Or reply');
      expect(db).not.toHaveBeenCalledWith('referral_program_settings');
    });

    test('gate on, a step an admin rewrote: sent as stored', async () => {
      decide(ON);
      nudgeQueues({ stepBodies: { html_body: '<p>Know a neighbor? Send them your link.</p>', text_body: 'Know a neighbor? Send them your link.' } });
      sendgrid.sendOne.mockResolvedValue({ messageId: 'sg-edited' });
      await expect(sendStep('enrollment-n')).resolves.toMatchObject({ sent: true });
      expect(sentMail().text).toContain('Know a neighbor? Send them your link.');
      expect(sentMail().text).not.toMatch(/account credit/);
    });

    test('gate on, the friend credit is $0: the member\'s credit alone, never the seeded "$25 each"', async () => {
      decide({ ...ON, refereeCents: 0 });
      nudgeQueues({ stepBodies: { html_body: SEED('html_body'), text_body: SEED('text_body') } });
      sendgrid.sendOne.mockResolvedValue({ messageId: 'sg-zero' });
      await expect(sendStep('enrollment-n')).resolves.toMatchObject({ sent: true });
      expect(sentMail().text).toContain('starts a recurring plan with your link and we complete their first service, you get a $25 account credit.');
      expect(sentMail().text).not.toMatch(/you each get/);
      expect(sentMail().html).not.toMatch(/you each get/);
    });

    test('gate on, an enrollment with no customer (the record was deleted): cancelled, nothing sent and nothing read', async () => {
      const spy = jest.spyOn(engine, 'referralOfferDecision');
      const { sendUpdate, enrollmentUpdate } = nudgeQueues({
        enrollmentPatch: { customer_id: null },
        stepBodies: { html_body: SEED('html_body'), text_body: SEED('text_body') },
      });
      await expect(sendStep('enrollment-n')).resolves.toEqual({ sent: false, blocked: true, reason: 'No customer on file for the referral nudge' });
      expect(sendgrid.sendOne).not.toHaveBeenCalled();
      expect(spy).not.toHaveBeenCalled();
      expect(sendUpdate.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'blocked' }));
      expect(enrollmentUpdate.update).toHaveBeenCalledWith(expect.objectContaining({
        status: 'cancelled', metadata: { sql: expect.stringContaining('{cancel_reason}'), bindings: [JSON.stringify('referral_no_member')] },
      }));
    });

    test('gate off, an enrollment with no customer: sent as stored, as before', async () => {
      gates.referralStep2 = false;
      nudgeQueues({
        enrollmentPatch: { customer_id: null },
        stepBodies: { html_body: SEED('html_body'), text_body: SEED('text_body') },
      });
      sendgrid.sendOne.mockResolvedValue({ messageId: 'sg-nocust-off' });
      await expect(sendStep('enrollment-n')).resolves.toMatchObject({ sent: true });
      expect(sentMail().text).toContain('you each get a $25 account credit');
    });

    test('a test send while the program is paused or unreadable shows no reward (a real send is deferred)', async () => {
      decide({ gateOn: true, skip: true, atLimit: false, reason: 'program paused' });
      nudgeQueues({ stepBodies: { html_body: SEED('html_body'), text_body: SEED('text_body') } });
      sendgrid.sendOne.mockResolvedValue({ messageId: 'sg-test-paused' });
      await expect(sendStep('enrollment-n', { testRecipient: 'office@example.com' })).resolves.toMatchObject({ sent: true });
      expect(sentMail().text).toContain('Share your referral link from the Refer tab in your portal. Or reply with their name');
      expect(sentMail().text).not.toMatch(/account credit/);
      expect(sentMail().html).not.toMatch(/account credit/);
    });

    test('a test send has no member: it shows what a member under the limit gets (a null member id)', async () => {
      const spy = decide(ON);
      nudgeQueues({ stepBodies: { html_body: SEED('html_body'), text_body: SEED('text_body') } });
      sendgrid.sendOne.mockResolvedValue({ messageId: 'sg-test' });
      await expect(sendStep('enrollment-n', { testRecipient: 'office@example.com' })).resolves.toMatchObject({ sent: true });
      expect(spy).toHaveBeenCalledWith(db, null);
      expect(sentMail().text).toContain('you get a $25 account credit.');
    });
  });
});

describe('automation runner prep sequence delivery stamp', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
    db.fn = { now: jest.fn(() => 'NOW()') };
  });

  const ENROLLMENT = (templateKey) => ({
    id: 'enrollment-1',
    status: 'active',
    template_key: templateKey,
    customer_id: 'cust-1',
    current_step: 0,
    email: 'megan@example.com',
    first_name: 'Megan',
    last_name: 'Example',
  });

  function queuesForSend({ templateKey, stampChain, lockedRow }) {
    const queues = {
      automation_enrollments: [
        chain({ first: ENROLLMENT(templateKey) }), // the pre-lock read
        chain({ first: lockedRow === undefined ? ENROLLMENT(templateKey) : lockedRow }), // the re-read under the lock
        chain({}),
      ],
      automation_templates: [
        chain({ first: { key: templateKey, name: templateKey, asm_group: 'service' } }),
      ],
      automation_steps: [
        chain({
          result: [{
            id: 'step-1',
            step_order: 0,
            subject: 'Your prep guide',
            html_body: '<p>Prep steps for {{first_name}}</p>\n{{prep_button}}\n<p>Questions? Reply here.</p>',
            text_body: 'Prep steps\n\n{{prep_button}}\nQuestions? Reply here.',
            from_email: 'automations@wavespestcontrol.com',
            enabled: true,
          }],
        }),
      ],
      automation_step_sends: [
        chain({ returning: [{ id: 'send-1' }] }),
        chain({}),
      ],
      email_suppressions: [chain({ result: [] })],
    };
    if (stampChain) {
      queues.scheduled_services = [chain({ first: { prep_token: 'tok-1' } }), stampChain];
      queues.email_templates = [chain()];
    }
    return queues;
  }

  test('a delivered step-0 prep guide stamps the token-bearing visit rows', async () => {
    const stampChain = chain({});
    setDbQueues(queuesForSend({ templateKey: 'flea', stampChain }));
    sendgrid.sendOne.mockResolvedValue({ messageId: 'sg-1' });

    const result = await sendStep('enrollment-1');

    expect(result.sent).toBe(true);
    // The one prep email carries the visit's own guide page (owner 2026-12-26).
    const mail = sendgrid.sendOne.mock.calls.at(-1)[0];
    expect(mail.html).toMatch(/\/prep\/tok-1"[^>]*>Open the full guide</);
    expect(mail.text).toMatch(/Open the full guide: \S+\/prep\/tok-1\n\nQuestions/);
    expect(stampChain.where).toHaveBeenCalledWith({ customer_id: 'cust-1', prep_template_key: 'prep.flea' });
    expect(stampChain.update).toHaveBeenCalledWith({ prep_sent_at: 'NOW()' });
  });

  test('a customer-linked step runs under the customer\'s prep-send lock and re-reads the row inside it; a held lease skips this tick (pre-push Codex P1 on 2256101b7)', async () => {
    const { runExclusive } = require('../utils/cron-lock');
    setDbQueues(queuesForSend({ templateKey: 'flea', stampChain: chain({}) }));
    sendgrid.sendOne.mockResolvedValue({ messageId: 'sg-1' });
    expect((await sendStep('enrollment-1')).sent).toBe(true);
    expect(runExclusive).toHaveBeenCalledWith('prep-send:cust-1', expect.any(Function), { recordHealth: false, waitForSlot: false });
    // Both reads happened: the second is the one the send trusts.
    expect(db).toHaveBeenCalledWith('automation_enrollments');
    expect(db.mock.calls.filter(([t]) => t === 'automation_enrollments').length).toBeGreaterThanOrEqual(2);

    // Lease held (a manual / composer prep delivery is settling this
    // customer): nothing is sent, the row stays due for the next tick.
    runExclusive.mockResolvedValueOnce({ skipped: true, reason: 'lease_held' });
    sendgrid.sendOne.mockClear();
    setDbQueues(queuesForSend({ templateKey: 'flea' }));
    expect(await sendStep('enrollment-1')).toEqual({ sent: false, skipped: true, reason: 'lease_held' });
    expect(sendgrid.sendOne).not.toHaveBeenCalled();

    // The re-read finds the row already settled — advanced onto its
    // follow-up step with next_send_at days out: the follow-up is NOT sent
    // now (the tick picked the row when step 0 was due), and nothing is
    // written.
    sendgrid.sendOne.mockClear();
    const settled = { ...ENROLLMENT('flea'), current_step: 1, next_send_at: new Date(Date.now() + 72 * 3600 * 1000) };
    const q = queuesForSend({ templateKey: 'flea', lockedRow: settled });
    q.automation_steps = [chain({ result: [
      { id: 'step-1', step_order: 0, enabled: true, subject: 'Prep', html_body: '<p>a</p>', text_body: 'a', from_email: 'automations@wavespestcontrol.com' },
      { id: 'step-2', step_order: 1, delay_hours: 72, enabled: true, subject: 'Follow-up', html_body: '<p>b</p>', text_body: 'b', from_email: 'automations@wavespestcontrol.com' },
    ] })];
    const [, , enrollmentWrite] = q.automation_enrollments;
    const [sendInsert] = q.automation_step_sends;
    setDbQueues(q);
    expect(await sendStep('enrollment-1')).toEqual({ sent: false, skipped: true, reason: 'not_due' });
    expect(sendgrid.sendOne).not.toHaveBeenCalled();
    expect(enrollmentWrite.update).not.toHaveBeenCalled();
    expect(sendInsert.insert).not.toHaveBeenCalled();

    // A test send keeps ignoring the schedule.
    setDbQueues(queuesForSend({ templateKey: 'flea', lockedRow: { ...ENROLLMENT('flea'), next_send_at: new Date(Date.now() + 72 * 3600 * 1000) } }));
    sendgrid.sendOne.mockResolvedValue({ messageId: 'sg-t' });
    expect((await sendStep('enrollment-1', { testRecipient: 'qa@wavespestcontrol.com' })).sent).toBe(true);
  });

  test('a failed send marks the enrolment failed only on the step this attempt was for', async () => {
    setDbQueues(queuesForSend({ templateKey: 'cold_lead' }));
    sendgrid.sendOne.mockRejectedValue(new Error('provider down'));
    const out = await sendStep('enrollment-1');
    expect(out.sent).toBe(false);
    const failWrite = db.mock.results.map((r) => r.value).find((v) => v && v.update && v.update.mock.calls.some(([p]) => p && p.status === 'failed' && p.next_send_at === null));
    expect(failWrite.where).toHaveBeenCalledWith({ id: 'enrollment-1', current_step: 0 });
  });

  test('non-prep sequences never touch the visit rows', async () => {
    // No scheduled_services queue: a stamp attempt would throw
    // "Unexpected db table" and fail this test.
    setDbQueues(queuesForSend({ templateKey: 'cold_lead' }));
    sendgrid.sendOne.mockResolvedValue({ messageId: 'sg-1' });

    const result = await sendStep('enrollment-1');

    expect(result.sent).toBe(true);
  });
});

describe('automation runner enrollment reactivation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  });

  test('reactivating a prior enrollment refreshes the denormalized contact fields', async () => {
    const { enrollCustomer } = require('../services/automation-runner');
    const reactivateUpdate = chain({
      returning: [{ id: 'enr-1', status: 'active' }],
    });
    reactivateUpdate.update = jest.fn(() => reactivateUpdate);
    setDbQueues({
      automation_templates: [chain({ first: { key: 'flea', name: 'Flea Treatment', enabled: true } })],
      automation_steps: [chain({ result: [{ id: 'step-1', step_order: 0, delay_hours: 0, enabled: true }] })],
      // Post-lock revalidation re-read (r22): the row carries the same
      // address the caller passed, so the enrollment proceeds.
      customers: [chain({ first: { id: 'cust-1', email: 'new@example.com', deleted_at: null } })],
      automation_enrollments: [
        // Prior COMPLETED enrollment carrying the customer's OLD email.
        chain({ first: { id: 'enr-1', status: 'completed', email: 'old@example.com' } }),
        reactivateUpdate,
      ],
    });

    const result = await enrollCustomer({
      templateKey: 'flea',
      customer: { id: 'cust-1', email: 'NEW@Example.com', first_name: 'Megan', last_name: 'Example' },
    });

    expect(result).toEqual({ enrolled: true, enrollmentId: 'enr-1' });
    // The scheduler sends to the ROW's email — the manual re-send must go to
    // the customer's current address, not the stale denormalized one.
    expect(reactivateUpdate.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'active',
      current_step: 0,
      email: 'new@example.com',
      first_name: 'Megan',
      last_name: 'Example',
    }));
  });

  test('refuses an enrollment whose address NOW belongs to another live customer (stale pre-undo snapshot, r22)', async () => {
    // The caller read the winner carrying the merged-in email, then blocked
    // on the comms lock while an undo cleared it and restored the loser at
    // that address. The post-lock revalidation must refuse — never enroll
    // the winner's sequence into the restored loser's mailbox. Deliberately
    // different-by-design addresses (a requester's, a tenant's) are not
    // customer rows and still enroll.
    const { enrollCustomer } = require('../services/automation-runner');
    setDbQueues({
      automation_templates: [chain({ first: { key: 'flea', name: 'Flea Treatment', enabled: true } })],
      automation_steps: [chain({ result: [{ id: 'step-1', step_order: 0, delay_hours: 0, enabled: true }] })],
      customers: [
        // Post-lock re-read: the undo cleared the winner's inherited email.
        chain({ first: { id: 'cust-1', email: null, deleted_at: null } }),
      ],
      // Joined undone-holder existence query (r31): a live holder who IS
      // the restored loser of an undone merge with this winner.
      'customers as c': [chain({ first: { id: 'cust-loser' } })],
    });
    const result = await enrollCustomer({
      templateKey: 'flea',
      customer: { id: 'cust-1', email: 'inherited@example.com', first_name: 'Megan' },
    });
    expect(result).toEqual({ enrolled: false, reason: 'address was restored to the merged-away customer by an undo (stale pre-undo address)' });
  });

  test('a SUPPORTED shared/different-by-design address still enrolls — another holder with NO undone-merge link is not staleness (r30)', async () => {
    const { enrollCustomer } = require('../services/automation-runner');
    const reactivateUpdate = chain();
    reactivateUpdate.update = jest.fn(() => reactivateUpdate);
    reactivateUpdate.returning = jest.fn(async () => [{ id: 'enr-2' }]);
    setDbQueues({
      automation_templates: [chain({ first: { key: 'flea', name: 'Flea Treatment', enabled: true } })],
      automation_steps: [chain({ result: [{ id: 'step-1', step_order: 0, delay_hours: 0, enabled: true }] })],
      customers: [
        // Row's own email differs (tenant-under-landlord shape)...
        chain({ first: { id: 'cust-1', email: 'landlord@example.com', deleted_at: null } }),
      ],
      // The tenant has their own live record but NO undone-merge link to
      // cust-1 — the joined existence query finds nothing: supported.
      'customers as c': [chain({ first: undefined })],
      automation_enrollments: [
        chain({ first: { id: 'enr-2', status: 'completed', email: 'old@example.com' } }),
        reactivateUpdate,
      ],
    });
    const result = await enrollCustomer({
      templateKey: 'flea',
      customer: { id: 'cust-1', email: 'tenant@example.com', first_name: 'Tessa' },
    });
    expect(result).toEqual({ enrolled: true, enrollmentId: 'enr-2' });
  });
});

// Owner ruling (2026-07-13, renewal-reminder.js): "renewal" language is
// reserved for termite bonds. The Automations-tab service_renewal template
// (Codex #4874 r2 P1) now renders a termite-bond renewal ask, so every
// enrollment path (manual trigger, segment send, executeAutomation) must
// refuse it for a customer with no termite_renewal_date on file.
describe('enrollCustomer — service_renewal is restricted to termite-bond customers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  });

  test('a termite-bond customer enrolls', async () => {
    // Customer-linked inserts are an ON CONFLICT upsert (see the
    // customer-only new_lead describe block below for the same shape).
    const insertChain = chain();
    insertChain.returning = jest.fn(() => insertChain);
    insertChain.onConflict = jest.fn(() => insertChain);
    insertChain.merge = jest.fn(async () => [{ id: 'enr-bond' }]);
    setDbQueues({
      automation_templates: [chain({ first: { key: 'service_renewal', name: 'Termite Bond Renewal', enabled: true } })],
      automation_steps: [chain({ result: [{ id: 'step-1', step_order: 0, delay_hours: 0, enabled: true }] })],
      // Post-lock re-read carries the column — a bond customer has it set.
      customers: [chain({ first: { id: 'cust-bond', email: 'bond@example.com', first_name: 'Robin', last_name: null, deleted_at: null, termite_renewal_date: '2026-11-01' } })],
      automation_enrollments: [
        chain({ first: undefined }),
        insertChain,
      ],
    });

    const result = await enrollCustomer({
      templateKey: 'service_renewal',
      customer: { id: 'cust-bond', email: 'bond@example.com', first_name: 'Robin' },
    });

    expect(result).toEqual({ enrolled: true, enrollmentId: 'enr-bond' });
  });

  test('a non-bond customer is refused with reason not_termite_bond', async () => {
    setDbQueues({
      automation_templates: [chain({ first: { key: 'service_renewal', name: 'Termite Bond Renewal', enabled: true } })],
      automation_steps: [chain({ result: [{ id: 'step-1', step_order: 0, delay_hours: 0, enabled: true }] })],
      // No termite_renewal_date on the post-lock row — refused before any
      // automation_enrollments query runs.
      customers: [chain({ first: { id: 'cust-nobond', email: 'nobond@example.com', first_name: 'Jamie', last_name: null, deleted_at: null, termite_renewal_date: null } })],
    });

    const result = await enrollCustomer({
      templateKey: 'service_renewal',
      customer: { id: 'cust-nobond', email: 'nobond@example.com', first_name: 'Jamie' },
    });

    expect(result).toEqual({ enrolled: false, reason: 'not_termite_bond' });
  });

  test('a lead-email-only enrollment (no customer row) is refused too', async () => {
    setDbQueues({
      automation_templates: [chain({ first: { key: 'service_renewal', name: 'Termite Bond Renewal', enabled: true } })],
    });

    const result = await enrollCustomer({
      templateKey: 'service_renewal',
      customer: { email: 'lead@example.com', first_name: 'Sam' },
    });

    expect(result).toEqual({ enrolled: false, reason: 'not_termite_bond' });
  });

  test('a different template is unaffected by the restriction', async () => {
    const insertChain = chain();
    insertChain.returning = jest.fn(() => insertChain);
    insertChain.onConflict = jest.fn(() => insertChain);
    insertChain.merge = jest.fn(async () => [{ id: 'enr-other' }]);
    setDbQueues({
      automation_templates: [chain({ first: { key: 'new_lead', name: 'New Lead', enabled: true } })],
      automation_steps: [chain({ result: [{ id: 'step-1', step_order: 0, delay_hours: 0, enabled: true }] })],
      customers: [chain({ first: { id: 'cust-other', email: 'noterm@example.com', first_name: 'Dee', last_name: null, deleted_at: null, termite_renewal_date: null } })],
      automation_enrollments: [
        chain({ first: undefined }),
        insertChain,
      ],
    });

    const result = await enrollCustomer({
      templateKey: 'new_lead',
      customer: { id: 'cust-other', email: 'noterm@example.com', first_name: 'Dee' },
    });

    expect(result).toEqual({ enrolled: true, enrollmentId: 'enr-other' });
  });
});

describe('automation runner scheduler tick', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  });

  test('processDueSteps only picks enrollments on ENABLED templates (tab toggle = in-flight hold)', async () => {
    const { processDueSteps } = require('../services/automation-runner');
    sendgrid.isConfigured.mockReturnValue(true);
    const dueChain = chain({ result: [] });
    dueChain.join = jest.fn(() => dueChain);
    dueChain.select = jest.fn(() => Promise.resolve([]));
    setDbQueues({ 'automation_enrollments as e': [dueChain] });

    const result = await processDueSteps();

    expect(result).toEqual({ processed: 0 });
    // Disabled templates are excluded at pick time, so toggling an automation
    // off in the Automations tab immediately holds its in-flight enrollments.
    expect(dueChain.join).toHaveBeenCalledWith('automation_templates as t', 't.key', 'e.template_key');
    expect(dueChain.where).toHaveBeenCalledWith('t.enabled', true);
  });
});

describe('a step that throws before it sends (sweep #7765 B10)', () => {
  const { processDueSteps } = require('../services/automation-runner');
  const MINUTE = 60 * 1000;
  const badStep = { id: 'step-1', step_order: 0, delay_hours: 0, enabled: true, html_body: '<p>Hi</p>', from_email: 'stranger@example.com' };

  // The tick's reads for one due enrollment whose step cannot be prepared (a from address outside the allowlist).
  function oneBrokenEnrollment(deferral) {
    const due = chain({ result: [{ id: 'enr-1', template_key: 'welcome' }] });
    due.select = jest.fn(() => due);
    setDbQueues({
      'automation_enrollments as e': [due],
      automation_enrollments: [
        chain({ first: { id: 'enr-1', status: 'active', template_key: 'welcome', email: 'pat@example.com', current_step: 0 } }),
        deferral,
      ],
      automation_templates: [chain({ first: { key: 'welcome', name: 'Welcome', asm_group: 'service' } })],
      automation_steps: [chain({ result: [badStep] })],
    });
  }

  beforeEach(() => {
    jest.clearAllMocks();
    sendgrid.isConfigured.mockReturnValue(true);
  });

  test('waits 15 minutes, so it stops holding a place in every tick, and engineering is told once a day', async () => {
    const deferral = chain({ updateResult: 1 });
    oneBrokenEnrollment(deferral);
    const before = Date.now();

    expect(await processDueSteps()).toEqual({ processed: 0 });

    // Only a row that is still active and due is moved.
    expect(deferral.where).toHaveBeenCalledWith({ id: 'enr-1', status: 'active' });
    expect(deferral.where).toHaveBeenCalledWith('next_send_at', '<=', expect.any(Date));
    const wait = deferral.update.mock.calls[0][0].next_send_at.getTime() - before;
    expect(wait).toBeGreaterThanOrEqual(15 * MINUTE);
    expect(wait).toBeLessThan(16 * MINUTE);
    expect(sendgrid.sendOne).not.toHaveBeenCalled();
    expect(deliverOpsDigest).toHaveBeenCalledTimes(1);
    const digest = deliverOpsDigest.mock.calls[0][0];
    expect(digest).toMatchObject({ audience: 'engineering', headline: 'System — fix an automation email that cannot send' });
    expect(digest.dedupeKey).toMatch(/^automation-step-failing:welcome:\d{4}-\d{2}-\d{2}$/);
    // The feed row names the automation, never the customer.
    expect(JSON.stringify(digest)).not.toContain('pat@example.com');
  });

  test('an enrollment another writer already finished or moved is not reported', async () => {
    oneBrokenEnrollment(chain({ updateResult: 0 }));
    await processDueSteps();
    expect(deliverOpsDigest).not.toHaveBeenCalled();
  });

  test('a failed deferral does not stop the tick', async () => {
    const deferral = chain();
    deferral.update = jest.fn(async () => { throw new Error('database away'); });
    oneBrokenEnrollment(deferral);
    await expect(processDueSteps()).resolves.toEqual({ processed: 0 });
  });
});

describe('advanceEnrollment', () => {
  beforeEach(() => { jest.clearAllMocks(); });

  test('loads the enabled steps when the caller has none, schedules the next step from its delay, and fences the write on the step it saw', async () => {
    const { advanceEnrollment } = require('../services/automation-runner');
    const update = chain();
    setDbQueues({
      automation_steps: [chain({ result: [
        { id: 'step-1', step_order: 0, delay_hours: 0, enabled: true },
        { id: 'step-2', step_order: 1, delay_hours: 72, enabled: true },
      ] })],
      automation_enrollments: [update],
    });
    const before = Date.now();
    const out = await advanceEnrollment({ id: 'enr-1', template_key: 'flea', current_step: 0 });
    expect(out).toMatchObject({ sent: true, done: false });
    // A concurrent settler of the same step (the tick vs a manual /
    // composer prep delivery) cannot advance it twice.
    expect(update.where).toHaveBeenCalledWith({ id: 'enr-1', current_step: 0 });
    const patch = update.update.mock.calls[0][0];
    expect(patch.current_step).toBe(1);
    expect(patch.next_send_at.getTime()).toBeGreaterThanOrEqual(before + 72 * 3600 * 1000);
  });

  test('completes the enrolment when no enabled step remains', async () => {
    const { advanceEnrollment } = require('../services/automation-runner');
    const update = chain();
    setDbQueues({ automation_enrollments: [update] });
    const out = await advanceEnrollment({ id: 'enr-1', template_key: 'flea', current_step: 0 }, [{ id: 'step-1', step_order: 0 }]);
    expect(out).toMatchObject({ sent: true, done: true });
    expect(update.where).toHaveBeenCalledWith({ id: 'enr-1', current_step: 0 });
    expect(update.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed', next_send_at: null, current_step: 1 }));
  });

  // Weekly sweep #4616 B1, option A (owner 2026-10-31): a customer partway through a sequence
  // continues after the last step they passed, whatever was turned off, back on, moved or deleted.
  const S = (id, step_order, extra = {}) => ({ id, step_order, delay_hours: 24, html_body: `<p>${id}</p>`, ...extra });
  const passedB = { passed_step_order: 1, passed_step_id: 'B', passed_step_ids: ['A', 'B'] };

  test('a step turned off after a customer passed it does not make them skip the next one', () => {
    const { nextSequenceStep } = require('../services/automation-runner');
    // A, B sent; B is now off. The count of enabled steps (2) would have pointed at D.
    const steps = [S('A', 0), S('C', 2), S('D', 3)];
    expect(nextSequenceStep({ current_step: 2, metadata: passedB }, steps).id).toBe('C');
  });

  test('an old step turned back on before the customer\'s place is not sent to them, and nothing repeats', () => {
    const { nextSequenceStep } = require('../services/automation-runner');
    // X sits between A and B and was off when the customer passed that point.
    const steps = [S('A', 0), S('X', 0.5), S('B', 1), S('C', 2)];
    expect(nextSequenceStep({ current_step: 2, metadata: passedB }, steps).id).toBe('C');
  });

  test('a passed step moved later in the list is never sent again', () => {
    const { nextSequenceStep } = require('../services/automation-runner');
    const steps = [S('B', 1), S('C', 2), S('A', 5)];
    expect(nextSequenceStep({ current_step: 2, metadata: passedB }, steps).id).toBe('C');
    const passedC = { passed_step_order: 2, passed_step_id: 'C', passed_step_ids: ['A', 'B', 'C'] };
    expect(nextSequenceStep({ current_step: 2, metadata: passedC }, steps)).toBeNull();
  });

  test('an enrolment advanced before the cursor existed picks the same step as the old index', () => {
    const { nextSequenceStep } = require('../services/automation-runner');
    const steps = [S('A', 0), S('B', 1), S('C', 2)];
    expect(nextSequenceStep({ current_step: 0, metadata: {} }, steps).id).toBe('A');
    expect(nextSequenceStep({ current_step: 2, metadata: { lead_id: 'lead-1' } }, steps).id).toBe('C');
    expect(nextSequenceStep({ current_step: 3, metadata: null }, steps)).toBeNull();
  });

  test('an enrolment advanced before the cursor existed records every earlier step as passed when it next advances', async () => {
    const { advanceEnrollment, nextSequenceStep } = require('../services/automation-runner');
    db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
    const update = chain();
    setDbQueues({ automation_enrollments: [update] });
    const steps = [S('A', 0), S('B', 1), S('C', 2), S('D', 3)];
    // Sent A and B under the old index (current_step 2), now passes C.
    await advanceEnrollment({ id: 'enr-1', template_key: 'flea', current_step: 2, metadata: {} }, steps, steps[2]);
    const cursor = JSON.parse(update.update.mock.calls[0][0].metadata.bindings[1]);
    expect(cursor).toEqual({ passed_step_order: 2, passed_step_id: 'C', passed_step_ids: ['A', 'B', 'C'] });
    // Moving A after D later never sends A again.
    const moved = [S('B', 1), S('C', 2), S('D', 3), S('A', 9)];
    expect(nextSequenceStep({ current_step: 3, metadata: cursor }, moved).id).toBe('D');
    const afterD = { passed_step_order: 3, passed_step_id: 'D', passed_step_ids: [...cursor.passed_step_ids, 'D'] };
    expect(nextSequenceStep({ current_step: 3, metadata: afterD }, moved)).toBeNull();
  });

  test('passing a step records the cursor in metadata, points current_step at the next step, and fences on the last passed step', async () => {
    const { advanceEnrollment } = require('../services/automation-runner');
    db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
    const update = chain();
    setDbQueues({ automation_enrollments: [update] });
    const steps = [S('A', 0), S('C', 2), S('D', 3)];
    const out = await advanceEnrollment({ id: 'enr-1', template_key: 'flea', current_step: 1, metadata: { ...passedB } }, steps, steps[1]);
    expect(out).toMatchObject({ sent: true, done: false });
    expect(update.where).toHaveBeenCalledWith({ id: 'enr-1', current_step: 1 });
    expect(update.whereRaw).toHaveBeenCalledWith("COALESCE(metadata->>'passed_step_id', '') = ?", ['B']);
    const patch = update.update.mock.calls[0][0];
    expect(patch.current_step).toBe(2); // D, the next step, is index 2 of the enabled list
    // The cursor write also ends a call-spelling retry episode that re-queued THIS step (marker bound first), nothing else.
    expect(patch.metadata.sql).toContain("COALESCE(metadata, '{}'::jsonb) || ?::jsonb");
    expect(patch.metadata.sql).toContain("- 'spelling_retry_step'");
    expect(patch.metadata.bindings[0]).toBe('C');
    expect(JSON.parse(patch.metadata.bindings[1])).toEqual({ passed_step_order: 2, passed_step_id: 'C', passed_step_ids: ['A', 'B', 'C'] });
  });

  test('a manual prep settle (no step named) passes the step the enrolment was due to send', async () => {
    const { advanceEnrollment } = require('../services/automation-runner');
    db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
    const update = chain();
    setDbQueues({ automation_enrollments: [update] });
    const steps = [S('A', 0), S('B', 1)];
    await advanceEnrollment({ id: 'enr-1', template_key: 'flea', current_step: 0, metadata: {} }, steps);
    expect(update.whereRaw).toHaveBeenCalledWith("COALESCE(metadata->>'passed_step_id', '') = ?", ['']);
    const patch = update.update.mock.calls[0][0];
    expect(patch.current_step).toBe(1);
    expect(JSON.parse(patch.metadata.bindings[1])).toEqual({ passed_step_order: 0, passed_step_id: 'A', passed_step_ids: ['A'] });
  });
});

describe('renderAutomationStepContent — consultation-booking placeholders', () => {
  test('splices consultationHtml/consultationText into their placeholders', () => {
    const rendered = renderAutomationStepContent({
      template: { asm_group: 'service' },
      htmlBody: '<h2>Hi {{first_name}}</h2>{{consultation_booking}}<h2>What\'s next</h2>',
      textBody: 'Hi {{first_name}}. {{consultation_booking_text}} Reply with your address.',
      customer: { first_name: 'Sam', email: 'sam@example.com' },
      consultationHtml: '<p>3 open slots</p>',
      consultationText: 'Pick a time: https://example.com/x',
    });
    expect(rendered.html).toContain('<p>3 open slots</p>');
    expect(rendered.text).toContain('Pick a time: https://example.com/x');
  });

  test('defaults both placeholders to empty when omitted (existing callers, e.g. testSequence)', () => {
    const rendered = renderAutomationStepContent({
      template: { asm_group: 'service' },
      htmlBody: '<h2>Hi</h2>{{consultation_booking}}<p>after</p>',
      textBody: '{{consultation_booking_text}} after',
      customer: { email: 'sam@example.com' },
    });
    expect(rendered.html).toContain('<h2>Hi</h2><p>after</p>');
    expect(rendered.text.trim()).toBe('after');
  });
});

describe('enrollCustomer — context.leadId persists on automation_enrollments.metadata', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  });

  test('a fresh enrollment stamps metadata.lead_id as a plain JSON insert', async () => {
    const insertChain = chain({ returning: [{ id: 'enr-new' }] });
    setDbQueues({
      automation_templates: [chain({ first: { key: 'new_lead', name: 'New Lead', enabled: true } })],
      automation_steps: [chain({ result: [{ id: 'step-1', step_order: 0, delay_hours: 0, enabled: true }] })],
      automation_enrollments: [
        chain({ first: undefined }), // no prior enrollment
        insertChain,
      ],
    });

    const result = await enrollCustomer({
      templateKey: 'new_lead',
      customer: { email: 'lead@example.com', first_name: 'Sam' },
      context: { leadId: 'lead-123' },
    });

    expect(result).toEqual({ enrolled: true, enrollmentId: 'enr-new' });
    const inserted = insertChain.insert.mock.calls[0][0];
    expect(inserted.metadata).toBe(JSON.stringify({ lead_id: 'lead-123' }));
  });

  test('reactivating a prior enrollment MERGES lead_id into the row\'s metadata — never overwrites the whole object', async () => {
    const reactivateUpdate = chain();
    reactivateUpdate.update = jest.fn(() => reactivateUpdate);
    reactivateUpdate.returning = jest.fn(async () => [{ id: 'enr-1' }]);
    setDbQueues({
      automation_templates: [chain({ first: { key: 'new_lead', name: 'New Lead', enabled: true } })],
      automation_steps: [chain({ result: [{ id: 'step-1', step_order: 0, delay_hours: 0, enabled: true }] })],
      automation_enrollments: [
        chain({ first: { id: 'enr-1', status: 'cancelled', email: 'lead@example.com' } }),
        reactivateUpdate,
      ],
    });

    await enrollCustomer({
      templateKey: 'new_lead',
      customer: { email: 'lead@example.com', first_name: 'Sam' },
      context: { leadId: 'lead-456' },
    });

    const patch = reactivateUpdate.update.mock.calls[0][0];
    expect(patch.metadata).toEqual({ sql: expect.stringContaining("|| ?::jsonb"), bindings: [JSON.stringify({ lead_id: 'lead-456' })] });
    // Table-qualified: the same payload is the ON CONFLICT merge, where a
    // bare `metadata` is ambiguous with EXCLUDED (Codex #4813 r4 P1).
    expect(patch.metadata.sql).toContain('automation_enrollments.metadata');
    expect(patch.metadata.sql).not.toMatch(/\(metadata,/);
  });

  test('a context-free reactivation DROPS a prior episode\'s lead_id, keeping unrelated metadata (Codex #4813 r1 P2)', async () => {
    const reactivateUpdate = chain();
    reactivateUpdate.update = jest.fn(() => reactivateUpdate);
    reactivateUpdate.returning = jest.fn(async () => [{ id: 'enr-1' }]);
    setDbQueues({
      automation_templates: [chain({ first: { key: 'new_lead', name: 'New Lead', enabled: true } })],
      automation_steps: [chain({ result: [{ id: 'step-1', step_order: 0, delay_hours: 0, enabled: true }] })],
      automation_enrollments: [
        chain({ first: { id: 'enr-1', status: 'completed', email: 'lead@example.com', metadata: { lead_id: 'lead-A', cancel_reason: 'x' } } }),
        reactivateUpdate,
      ],
    });

    await enrollCustomer({ templateKey: 'new_lead', customer: { email: 'lead@example.com' } });

    const patch = reactivateUpdate.update.mock.calls[0][0];
    expect(patch.metadata).toEqual({ sql: expect.stringContaining("- 'lead_id'"), bindings: [JSON.stringify({})] });
    expect(patch.metadata.sql).toContain('automation_enrollments.metadata');
    expect(patch.metadata.sql).not.toContain('jsonb_set');
    // A new episode starts at the first step: the sequence cursor is dropped with the episode stamps.
    for (const key of ['passed_step_order', 'passed_step_id', 'passed_step_ids']) expect(patch.metadata.sql).toContain(`- '${key}'`);
  });

  test('context.recipientRole stamps metadata.recipient_role for an on-location contact\'s address only — the dispatch-time contact recheck reads it back (codex #6363 r10 P1)', async () => {
    const insertChain = chain({ returning: [{ id: 'enr-new' }] });
    const queues = () => ({
      automation_templates: [chain({ first: { key: 'bed_bug', name: 'Bed bug', enabled: true } })],
      automation_steps: [chain({ result: [{ id: 'step-1', step_order: 0, delay_hours: 0, enabled: true }] })],
      automation_enrollments: [chain({ first: undefined }), insertChain],
    });
    setDbQueues(queues());
    await enrollCustomer({ templateKey: 'bed_bug', customer: { email: 'onsite@example.com' }, context: { recipientRole: 'service_contact' } });
    expect(insertChain.insert.mock.calls[0][0].metadata).toBe(JSON.stringify({ recipient_role: 'service_contact' }));
    // The holder's (primary) address carries no stamp; a reactivation drops a stale one.
    const insertChain2 = chain({ returning: [{ id: 'enr-2' }] });
    setDbQueues({ ...queues(), automation_enrollments: [chain({ first: undefined }), insertChain2] });
    await enrollCustomer({ templateKey: 'bed_bug', customer: { email: 'pat@example.com' }, context: { recipientRole: 'primary' } });
    expect(insertChain2.insert.mock.calls[0][0].metadata).toBeUndefined();
    const reactivateUpdate = chain();
    reactivateUpdate.update = jest.fn(() => reactivateUpdate);
    reactivateUpdate.returning = jest.fn(async () => [{ id: 'enr-1' }]);
    setDbQueues({ ...queues(), automation_enrollments: [chain({ first: { id: 'enr-1', status: 'completed', email: 'pat@example.com', metadata: { recipient_role: 'service_contact' } } }), reactivateUpdate] });
    await enrollCustomer({ templateKey: 'bed_bug', customer: { email: 'pat@example.com' } });
    expect(reactivateUpdate.update.mock.calls[0][0].metadata).toEqual({ sql: expect.stringContaining("- 'recipient_role'"), bindings: [JSON.stringify({})] });
  });

  test('context.estimateId stamps metadata.estimate_id for the estimate_sent delivery check; a context-free reactivation drops a prior episode\'s', async () => {
    const queues = () => ({
      automation_templates: [chain({ first: { key: 'estimate_sent', name: 'Estimate Sent', enabled: true } })],
      automation_steps: [chain({ result: [{ id: 'step-1', step_order: 0, delay_hours: 2, enabled: true }] })],
    });
    const insertChain = chain({ returning: [{ id: 'enr-new' }] });
    setDbQueues({ ...queues(), automation_enrollments: [chain({ first: undefined }), insertChain] });
    await enrollCustomer({ templateKey: 'estimate_sent', customer: { email: 'lead@example.com', first_name: 'Sam' }, context: { estimateId: 'est-1' } });
    expect(insertChain.insert.mock.calls[0][0].metadata).toBe(JSON.stringify({ estimate_id: 'est-1' }));

    const reactivateUpdate = chain();
    reactivateUpdate.update = jest.fn(() => reactivateUpdate);
    reactivateUpdate.returning = jest.fn(async () => [{ id: 'enr-1' }]);
    setDbQueues({ ...queues(), automation_enrollments: [
      chain({ first: { id: 'enr-1', status: 'cancelled', email: 'lead@example.com', metadata: { estimate_id: 'est-old' } } }),
      reactivateUpdate,
    ] });
    await enrollCustomer({ templateKey: 'estimate_sent', customer: { email: 'lead@example.com' } });
    expect(reactivateUpdate.update.mock.calls[0][0].metadata).toEqual({ sql: expect.stringContaining("- 'estimate_id'"), bindings: [JSON.stringify({})] });
  });

  test('no context.leadId leaves metadata untouched (byte-identical to every pre-existing enroll site)', async () => {
    const insertChain = chain({ returning: [{ id: 'enr-new' }] });
    setDbQueues({
      automation_templates: [chain({ first: { key: 'cold_lead', name: 'Cold Lead', enabled: true } })],
      automation_steps: [chain({ result: [{ id: 'step-1', step_order: 0, delay_hours: 0, enabled: true }] })],
      automation_enrollments: [
        chain({ first: undefined }),
        insertChain,
      ],
    });

    await enrollCustomer({
      templateKey: 'cold_lead',
      customer: { email: 'lead@example.com' },
    });

    const inserted = insertChain.insert.mock.calls[0][0];
    expect(inserted.metadata).toBeUndefined();
  });
});

describe('enrollCustomer — customer-only new_lead enrolls resolve the lead id', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  });

  const CUSTOMER = { id: 'cust-1', email: 'Lead@Example.com', first_name: 'Sam' };

  function customerLinkedQueues({ templateKey = 'new_lead', leads } = {}) {
    // Customer-linked inserts are an ON CONFLICT upsert.
    const insertChain = chain();
    insertChain.returning = jest.fn(() => insertChain);
    insertChain.onConflict = jest.fn(() => insertChain);
    insertChain.merge = jest.fn(async () => [{ id: 'enr-new' }]);
    const queues = {
      automation_templates: [chain({ first: { key: templateKey, name: 'T', enabled: true } })],
      automation_steps: [chain({ result: [{ id: 'step-1', step_order: 0, delay_hours: 0, enabled: true }] })],
      customers: [chain({ first: { id: 'cust-1', email: 'lead@example.com', first_name: 'Sam', last_name: null, deleted_at: null } })],
      automation_enrollments: [chain({ first: undefined }), insertChain],
    };
    if (leads) queues.leads = leads;
    setDbQueues(queues);
    return insertChain;
  }

  test('an admin/dispatcher enroll (no leadId key) stamps the customer\'s newest open lead for the recipient', async () => {
    const leadsChain = chain({ first: { id: 'lead-open' } });
    const insertChain = customerLinkedQueues({ leads: [leadsChain] });

    const result = await enrollCustomer({ templateKey: 'new_lead', customer: CUSTOMER });

    expect(result).toEqual({ enrolled: true, enrollmentId: 'enr-new' });
    expect(leadsChain.where).toHaveBeenCalledWith({ customer_id: 'cust-1' });
    expect(leadsChain.whereNull).toHaveBeenCalledWith('deleted_at');
    expect(leadsChain.whereRaw).toHaveBeenCalledWith('lower(email) = ?', ['lead@example.com']);
    expect(leadsChain.whereIn).toHaveBeenCalledWith('status', expect.arrayContaining(['new', 'contacted']));
    expect(leadsChain.whereNull).toHaveBeenCalledWith('converted_at');
    expect(leadsChain.orderBy).toHaveBeenCalledWith('created_at', 'desc');
    expect(insertChain.insert.mock.calls[0][0].metadata).toBe(JSON.stringify({ lead_id: 'lead-open' }));
  });

  test('no open lead for the recipient enrolls without a lead id', async () => {
    const insertChain = customerLinkedQueues({ leads: [chain({ first: undefined })] });

    await enrollCustomer({ templateKey: 'new_lead', customer: CUSTOMER });

    expect(insertChain.insert.mock.calls[0][0].metadata).toBeUndefined();
  });

  test('a failed lead lookup fails soft — the enrollment still lands, without a lead id', async () => {
    const broken = chain();
    broken.first = jest.fn(async () => { throw new Error('boom'); });
    const insertChain = customerLinkedQueues({ leads: [broken] });

    const result = await enrollCustomer({ templateKey: 'new_lead', customer: CUSTOMER });

    expect(result).toEqual({ enrolled: true, enrollmentId: 'enr-new' });
    expect(insertChain.insert.mock.calls[0][0].metadata).toBeUndefined();
  });

  test('a lead-aware caller passing leadId: null keeps its decision — no lookup', async () => {
    // No `leads` queue: any lookup would throw "Unexpected db table leads".
    const insertChain = customerLinkedQueues();

    await enrollCustomer({ templateKey: 'new_lead', customer: CUSTOMER, context: { leadId: null } });

    expect(insertChain.insert.mock.calls[0][0].metadata).toBeUndefined();
  });

  test('other templates never look a lead up', async () => {
    const insertChain = customerLinkedQueues({ templateKey: 'cold_lead' });

    await enrollCustomer({ templateKey: 'cold_lead', customer: CUSTOMER });

    expect(insertChain.insert.mock.calls[0][0].metadata).toBeUndefined();
  });
});

describe('sendStepLocked (via sendStep) — consultation-booking block wiring', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
    sendgrid.isConfigured = jest.fn(() => true);
  });

  const ENROLLMENT_WITH_LEAD = {
    id: 'enrollment-lead-1',
    status: 'active',
    template_key: 'new_lead',
    customer_id: null,
    current_step: 0,
    email: 'lead@example.com',
    first_name: 'Sam',
    last_name: 'Lead',
    metadata: { lead_id: 'lead-789' },
  };

  function queuesForNewLeadSend(step) {
    return {
      automation_enrollments: [
        chain({ first: ENROLLMENT_WITH_LEAD }), // sendStep's `pre` read (no customer_id -> no lock)
        chain({}), // advanceEnrollment's completion update
      ],
      automation_templates: [chain({ first: { key: 'new_lead', name: 'New Lead', asm_group: 'service' } })],
      automation_steps: [chain({ result: [step] })],
      automation_step_sends: [chain({ returning: [{ id: 'send-1' }] }), chain({})],
      email_suppressions: [chain({ result: [] })],
    };
  }

  test('a step body carrying the placeholder builds the block from metadata.lead_id and splices it in', async () => {
    buildConsultationEmailBlock.mockResolvedValue({ html: '<p>3 slots</p>', text: 'Pick a time: https://x' });
    setDbQueues(queuesForNewLeadSend({
      id: 'step-1', step_order: 0, subject: 'Hi {{first_name}}',
      html_body: '<h2>Hi {{first_name}}</h2>{{consultation_booking}}',
      text_body: 'Hi {{first_name}}. {{consultation_booking_text}}',
      from_email: 'automations@wavespestcontrol.com', enabled: true,
    }));
    sendgrid.sendOne.mockResolvedValue({ messageId: 'sg-1' });

    const result = await sendStep('enrollment-lead-1');

    expect(result.sent).toBe(true);
    expect(buildConsultationEmailBlock).toHaveBeenCalledWith({ leadId: 'lead-789', recipientEmail: 'lead@example.com' });
    const sentArgs = sendgrid.sendOne.mock.calls[0][0];
    expect(sentArgs.html).toContain('<p>3 slots</p>');
    expect(sentArgs.text).toContain('Pick a time: https://x');
  });

  test('a testRecipient send checks the block against the ACTUAL recipient, not the enrollment address', async () => {
    buildConsultationEmailBlock.mockResolvedValue({ html: '', text: '' });
    setDbQueues(queuesForNewLeadSend({
      id: 'step-1', step_order: 0, subject: 'Hi {{first_name}}',
      html_body: '<h2>Hi {{first_name}}</h2>{{consultation_booking}}',
      text_body: 'Hi {{first_name}}. {{consultation_booking_text}}',
      from_email: 'automations@wavespestcontrol.com', enabled: true,
    }));
    sendgrid.sendOne.mockResolvedValue({ messageId: 'sg-t' });

    await sendStep('enrollment-lead-1', { testRecipient: 'operator@wavespestcontrol.com' });

    expect(buildConsultationEmailBlock).toHaveBeenCalledWith({ leadId: 'lead-789', recipientEmail: 'operator@wavespestcontrol.com' });
    expect(sendgrid.sendOne.mock.calls[0][0].to).toBe('operator@wavespestcontrol.com');
  });

  test('the spaced form {{ consultation_booking }} still builds the block (Codex #4813 r4 P2)', async () => {
    buildConsultationEmailBlock.mockResolvedValue({ html: '<p>3 slots</p>', text: 'Pick a time: https://x' });
    setDbQueues(queuesForNewLeadSend({
      id: 'step-1', step_order: 0, subject: 'Hi {{first_name}}',
      html_body: '<h2>Hi {{first_name}}</h2>{{ consultation_booking }}',
      text_body: 'Hi {{first_name}}. {{ consultation_booking_text }}',
      from_email: 'automations@wavespestcontrol.com', enabled: true,
    }));
    sendgrid.sendOne.mockResolvedValue({ messageId: 'sg-sp' });

    await sendStep('enrollment-lead-1');

    expect(buildConsultationEmailBlock).toHaveBeenCalledTimes(1);
    const sentArgs = sendgrid.sendOne.mock.calls[0][0];
    expect(sentArgs.html).toContain('<p>3 slots</p>');
    expect(sentArgs.text).toContain('Pick a time: https://x');
  });

  test('a hidden block leaves the body byte-identical to the pre-placeholder original (separator consumed)', async () => {
    buildConsultationEmailBlock.mockResolvedValue({ html: '', text: '' });
    setDbQueues(queuesForNewLeadSend({
      id: 'step-1', step_order: 0, subject: 'Hi',
      html_body: "<h2>Hi</h2>\n{{consultation_booking}}\n<h2>What's next</h2>",
      text_body: 'Hi. {{consultation_booking_text}}\nReply with your address.',
      from_email: 'automations@wavespestcontrol.com', enabled: true,
    }));
    sendgrid.sendOne.mockResolvedValue({ messageId: 'sg-h' });
    await sendStep('enrollment-lead-1');
    const sentArgs = sendgrid.sendOne.mock.calls[0][0];
    expect(sentArgs.html).toContain("<h2>Hi</h2>\n<h2>What's next</h2>");
    expect(sentArgs.text).toContain('Hi. Reply with your address.');
  });

  test('a shown block keeps exactly one separator before the anchor', async () => {
    buildConsultationEmailBlock.mockResolvedValue({ html: '<p>3 slots</p>', text: 'Pick a time: https://x' });
    setDbQueues(queuesForNewLeadSend({
      id: 'step-1', step_order: 0, subject: 'Hi',
      html_body: "<h2>Hi</h2>\n{{consultation_booking}}\n<h2>What's next</h2>",
      text_body: 'Hi. {{consultation_booking_text}}\nReply with your address.',
      from_email: 'automations@wavespestcontrol.com', enabled: true,
    }));
    sendgrid.sendOne.mockResolvedValue({ messageId: 'sg-s' });
    await sendStep('enrollment-lead-1');
    const sentArgs = sendgrid.sendOne.mock.calls[0][0];
    expect(sentArgs.html).toContain("<p>3 slots</p>\n<h2>What's next</h2>");
    expect(sentArgs.text).toContain('Hi. Pick a time: https://x\nReply with your address.');
  });

  test('a step body with NO placeholder never calls buildConsultationEmailBlock', async () => {
    setDbQueues(queuesForNewLeadSend({
      id: 'step-1', step_order: 0, subject: 'Hi {{first_name}}',
      html_body: '<h2>Hi {{first_name}}</h2><p>no block here</p>',
      text_body: 'Hi {{first_name}}. Plain text.',
      from_email: 'automations@wavespestcontrol.com', enabled: true,
    }));
    sendgrid.sendOne.mockResolvedValue({ messageId: 'sg-2' });

    const result = await sendStep('enrollment-lead-1');

    expect(result.sent).toBe(true);
    expect(buildConsultationEmailBlock).not.toHaveBeenCalled();
  });

  test('a placeholder present but no metadata.lead_id renders empty without calling the block builder', async () => {
    setDbQueues({
      automation_enrollments: [
        chain({ first: { ...ENROLLMENT_WITH_LEAD, metadata: {} } }),
        chain({}),
      ],
      automation_templates: [chain({ first: { key: 'new_lead', name: 'New Lead', asm_group: 'service' } })],
      automation_steps: [chain({ result: [{
        id: 'step-1', step_order: 0, subject: 'Hi',
        html_body: '<h2>Hi</h2>{{consultation_booking}}',
        text_body: 'Hi. {{consultation_booking_text}}',
        from_email: 'automations@wavespestcontrol.com', enabled: true,
      }] })],
      automation_step_sends: [chain({ returning: [{ id: 'send-3' }] }), chain({})],
      email_suppressions: [chain({ result: [] })],
    });
    sendgrid.sendOne.mockResolvedValue({ messageId: 'sg-3' });

    const result = await sendStep('enrollment-lead-1');

    expect(result.sent).toBe(true);
    expect(buildConsultationEmailBlock).not.toHaveBeenCalled();
    const sentArgs = sendgrid.sendOne.mock.calls[0][0];
    expect(sentArgs.html).not.toContain('{{consultation_booking}}');
  });
});

// A step addressed to an on-location contact re-runs the contact recheck at
// SendGrid's provider boundary (codex #6363 r30 P2): the early recheck ran
// before the render, and a contact who turned email off, or whom the holder
// removed, during the delivery checks and the provider's request preparation
// would otherwise still be mailed.
describe('sendStepLocked — the contact recheck runs again at the provider boundary', () => {
  const CONTACT_ENROLLMENT = {
    id: 'enr-contact', status: 'active', template_key: 'bed_bug', customer_id: 'cust-1', current_step: 0, next_send_at: null,
    email: 'sam@example.com', first_name: 'Sam', last_name: 'Spouse', metadata: { recipient_role: 'service_contact' },
  };
  const STEP = {
    id: 'step-1', step_order: 0, subject: 'Hi {{first_name}}', html_body: '<p>Hi {{first_name}}</p>', text_body: 'Hi {{first_name}}',
    from_email: 'automations@wavespestcontrol.com', enabled: true,
  };
  function queues(sendRowChain = chain({})) {
    return {
      // sendStep's pre read, the locked re-read, advanceEnrollment's update.
      automation_enrollments: [chain({ first: CONTACT_ENROLLMENT }), chain({ first: CONTACT_ENROLLMENT }), chain({})],
      automation_templates: [chain({ first: { key: 'bed_bug', name: 'Bed bug', asm_group: 'service' } })],
      automation_steps: [chain({ result: [STEP] })],
      automation_step_sends: [chain({ returning: [{ id: 'send-1' }] }), sendRowChain],
      email_suppressions: [chain({ result: [] })],
    };
  }

  beforeEach(() => {
    jest.clearAllMocks();
    db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
    db.fn = { now: jest.fn(() => 'NOW()') };
    sendgrid.isConfigured = jest.fn(() => true);
    ContactPrefs.rerouteForContactEmailOptOut.mockImplementation(async (_customerId, email) => ({ email, rerouted: false }));
  });

  test('a contact whose address or email choice changed between the early recheck and the handoff: nothing sent, the queued row dropped, the step left due; the check asks with the enrollment\'s recipient stamp', async () => {
    const sendRowChain = chain({});
    setDbQueues(queues(sendRowChain));
    ContactPrefs.rerouteForContactEmailOptOut
      .mockResolvedValueOnce({ email: 'sam@example.com', rerouted: false })
      .mockResolvedValueOnce({ email: 'pat@example.com', rerouted: true });
    sendgrid.sendOne.mockImplementation(async (opts) => { await opts.providerBoundaryCheck({}); return { messageId: 'sg-never' }; });

    const result = await sendStep('enr-contact');

    expect(result).toMatchObject({ sent: false, deferred: true });
    expect(ContactPrefs.rerouteForContactEmailOptOut).toHaveBeenCalledTimes(2);
    expect(ContactPrefs.rerouteForContactEmailOptOut).toHaveBeenLastCalledWith('cust-1', 'sam@example.com', { recipientRole: 'service_contact' });
    expect(sendRowChain.del).toHaveBeenCalled();
    expect(sendRowChain.update).not.toHaveBeenCalled();
  });

  test('an unchanged answer at the boundary sends as before; a test send installs no check', async () => {
    setDbQueues(queues());
    sendgrid.sendOne.mockImplementation(async (opts) => { await opts.providerBoundaryCheck({}); return { messageId: 'sg-1' }; });
    expect((await sendStep('enr-contact')).sent).toBe(true);
    expect(ContactPrefs.rerouteForContactEmailOptOut).toHaveBeenCalledTimes(2);

    setDbQueues(queues());
    sendgrid.sendOne.mockResolvedValue({ messageId: 'sg-t' });
    const out = await sendStep('enr-contact', { testRecipient: 'operator@wavespestcontrol.com' });
    expect(out.test).toBe(true);
    expect(sendgrid.sendOne.mock.calls[1][0].providerBoundaryCheck).toBeUndefined();
  });
});
