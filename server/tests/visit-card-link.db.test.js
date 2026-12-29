// Real migrated PostgreSQL, synthetic records. The card screen (owner 2026-12-29): which page the code opens, what a
// save-only link may and may not do, and who gets the text. Stripe and the text provider are stand-ins.
const { randomUUID } = require('node:crypto');

const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.setTimeout(60000);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
process.env.GATE_IN_PERSON_CARD = 'true';
process.env.APPOINTMENT_CARD_REQUEST = 'true';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockIntents = new Map();
const mockStripe = {
  createSetupIntent: jest.fn(async (customerId, tender, { metadata, idempotencyKey }) => {
    if (!mockIntents.has(idempotencyKey)) {
      mockIntents.set(idempotencyKey, { id: `seti_${mockIntents.size + 1}_${customerId.slice(0, 8)}`, client_secret: 'cs', status: 'requires_payment_method', metadata, payment_method_types: [tender], payment_method: null });
    }
    return { setupIntentId: mockIntents.get(idempotencyKey).id, clientSecret: 'cs', status: 'requires_payment_method', paymentMethodTypes: [tender] };
  }),
  retrieveSetupIntent: jest.fn(async (id) => [...mockIntents.values()].find((i) => i.id === id)),
  retrievePaymentMethod: jest.fn(async (id) => ({ id, type: 'card' })),
  savePaymentMethod: jest.fn(async (customerId, pm, opts) => {
    const [row] = await require('../models/db')('payment_methods').insert({
      customer_id: customerId, processor: 'stripe', stripe_payment_method_id: pm, method_type: 'card', card_brand: 'visa', last_four: '4242',
      exp_month: '12', exp_year: '2099', is_default: opts.makeDefault, autopay_enabled: opts.enableAutopay,
    }).returning('*');
    return row;
  }),
};
jest.mock('../services/stripe', () => mockStripe);
const mockSend = jest.fn(async () => ({ sent: true }));
jest.mock('../services/messaging/send-customer-message', () => ({ ...jest.requireActual('../services/messaging/send-customer-message'), sendCustomerMessage: (...a) => mockSend(...a) }));

postgres('the card screen, against migrated PostgreSQL', () => {
  let db;
  let screen;
  let page;
  const customers = [];
  const visits = [];
  const TODAY = new Date().toISOString().slice(0, 10);
  const TOMORROW = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10);

  beforeAll(async () => {
    if (!['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('Use a disposable local or CI database');
    db = require('../models/db');
    screen = require('../services/visit-card-link');
    page = require('../services/appointment-card-request');
    const { gates } = require('../config/feature-gates');
    gates.completionAutopayCharge = true;
    gates.acceptAchCapture = false;
    gates.estimateAcceptanceTerms = true;
  });
  beforeEach(() => { mockSend.mockClear(); mockStripe.savePaymentMethod.mockClear(); delete process.env.GATE_TECH_QUICK_LINK_TEXTS; });
  afterEach(async () => {
    const ids = customers.splice(0);
    await db('audit_log').where({ action: 'customer.payment_method.saved_card_only' }).whereIn('actor_id', ids).del();
    await db('payment_method_consents').whereIn('customer_id', ids).del();
    await db('appointment_card_requests').whereIn('customer_id', ids).del();
    await db('payment_methods').whereIn('customer_id', ids).del();
    await db('scheduled_services').whereIn('id', visits.splice(0)).del();
    await db('estimate_acceptances').whereIn('customer_id', ids).del();
    await db('audit_log').where({ action: 'estimate.acceptance_terms.card_page' }).whereIn('actor_id', ids).del();
    await db('estimates').whereIn('customer_id', ids).del();
    await db('customers').whereIn('id', ids).del();
  });
  afterAll(() => db.destroy());

  async function visitFor(customerFields = {}, visitFields = {}) {
    const id = randomUUID();
    customers.push(id);
    await db('customers').insert({
      id, first_name: 'Synthetic', last_name: 'Cardless', phone: '+19415550188', email: `${id}@example.invalid`, city: 'Bradenton', zip: '34205', ...customerFields,
    });
    const [visit] = await db('scheduled_services').insert({
      customer_id: id, service_type: 'Pest Control', scheduled_date: TOMORROW, status: 'confirmed', estimated_price: 100, ...visitFields,
    }).returning('*');
    visits.push(visit.id);
    return visit;
  }
  const tokenOf = (link) => link.secureUrl.split('/').pop();
  const { CONSENT_VERSION, SAVE_ONLY_CONSENT_VERSION } = require('../services/payment-method-consent-text');
  const open = (link, version = SAVE_ONLY_CONSENT_VERSION) => page.loadSecureCardPageData(tokenOf(link), { consentTextVersion: CONSENT_VERSION, saveOnlyConsentTextVersion: version });
  const enterCard = (data) => {
    const intent = [...mockIntents.values()].find((i) => i.id === data.setupIntentId);
    Object.assign(intent, { status: 'succeeded', payment_method: `pm_${randomUUID()}` });
    return intent;
  };
  const rowOf = (link) => db('appointment_card_requests').where({ id: link.requestId }).first();

  test.each([
    ['annual prepay', { billing_mode: 'annual_prepay' }],
    ['monthly', { billing_mode: 'monthly_membership', monthly_rate: 60 }],
    ['one-time', { billing_mode: 'one_time' }],
  ])('%s: the card is only saved, before the visit and on site', async (_name, fields) => {
    const booked = await screen.cardLinkForVisit(await visitFor(fields));
    expect(booked).toMatchObject({ action: 'link_created', saveOnly: true, page: 'customer', canText: true });
    const onSite = await screen.cardLinkForVisit(await visitFor(fields, { status: 'on_site', scheduled_date: TODAY }));
    expect(onSite).toMatchObject({ action: 'link_created', saveOnly: true });
    expect(await rowOf(onSite)).toMatchObject({ save_only: true, kind: 'customer', status: 'pending' });
  });

  test('pays per visit: the visit page while it is booked, the Auto Pay page once the tech is there or it has no price', async () => {
    const booked = await screen.cardLinkForVisit(await visitFor({ billing_mode: 'per_application' }));
    expect(booked).toMatchObject({ action: 'link_created', saveOnly: false, page: 'visit' });
    for (const fields of [{ status: 'on_site', scheduled_date: TODAY }, { estimated_price: null }]) {
      const link = await screen.cardLinkForVisit(await visitFor({ billing_mode: 'per_application' }, fields));
      expect(link).toMatchObject({ action: 'link_created', saveOnly: false, page: 'customer' });
      expect((await rowOf(link)).save_only).toBe(false);
    }
  });

  test('a customer with past visits is offered the page too', async () => {
    const visit = await visitFor({ billing_mode: 'per_application' });
    const [past] = await db('scheduled_services').insert({ customer_id: visit.customer_id, service_type: 'Pest Control', scheduled_date: '2026-01-05', status: 'completed' }).returning('id');
    visits.push(past.id);
    expect(await screen.cardLinkForVisit(visit)).toMatchObject({ action: 'link_created', page: 'visit' });
  });

  test('saving on a save-only link keeps the card, never turns on Auto Pay and writes no consent to charge', async () => {
    const visit = await visitFor({ billing_mode: 'annual_prepay' });
    const link = await screen.cardLinkForVisit(visit);
    const data = await open(link);
    expect(data).toMatchObject({ state: 'ready', saveOnly: true, paymentMethodTypes: ['card'], firstName: 'Synthetic' });
    expect((await open(link)).setupIntentId).toBe(data.setupIntentId);
    expect(await screen.cardLinkSaved(visit, link.requestId)).toBe(false);
    const intent = enterCard(data);
    const complete = () => page.completeSecureCardCapture({ token: tokenOf(link), setupIntentId: intent.id, ip: '203.0.113.9', userAgent: 'test' });
    expect(await complete()).toEqual({ ok: true });
    expect(await complete()).toEqual({ ok: true, alreadyCompleted: true });
    expect(mockStripe.savePaymentMethod).toHaveBeenCalledTimes(1);

    const id = visit.customer_id;
    const [method] = await db('payment_methods').where({ customer_id: id });
    expect(method).toMatchObject({ stripe_payment_method_id: intent.payment_method, autopay_enabled: false, is_default: true });
    expect(await db('payment_method_consents').where({ customer_id: id })).toHaveLength(0);
    expect((await db('customers').where({ id }).first()).autopay_enabled).not.toBe(true);
    expect(await require('../services/payment-method-consents').findConsentedChargeableCard(id)).toBeNull();
    const [seen] = await db('audit_log').where({ action: 'customer.payment_method.saved_card_only', actor_id: id });
    expect(seen.metadata).toMatchObject({ via: 'save_card_link', consentTextVersion: SAVE_ONLY_CONSENT_VERSION });
    expect(await screen.cardLinkSaved(visit, link.requestId)).toBe(true);
    expect(await open(link)).toMatchObject({ state: 'secured', saveOnly: true });
    await db('payment_methods').where({ id: method.id }).del();
    expect((await open(link)).state).toBe('closed');
  });

  test('the Stripe webhook alone finishes it the same way', async () => {
    const visit = await visitFor({ billing_mode: 'one_time' });
    const link = await screen.cardLinkForVisit(visit);
    const intent = enterCard(await open(link));
    const { completeAutopaySetupCaptureFromWebhook } = require('../services/autopay-setup-link');
    expect(await completeAutopaySetupCaptureFromWebhook(intent)).toEqual({ ok: true });
    expect(await db('payment_method_consents').where({ customer_id: visit.customer_id })).toHaveLength(0);
    expect((await rowOf(link)).status).toBe('completed');
  });

  test('a page that shows another consent text gets no form', async () => {
    const link = await screen.cardLinkForVisit(await visitFor({ billing_mode: 'one_time' }));
    const data = await open(link, 'old');
    expect(data.state).toBe('consent_version_stale');
    expect(data).not.toHaveProperty('clientSecret');
  });

  test('a customer who moves to another way of paying gets the other page, and the old link closes', async () => {
    const visit = await visitFor({ billing_mode: 'one_time' }, { status: 'on_site', scheduled_date: TODAY });
    const saveOnly = await screen.cardLinkForVisit(visit);
    await db('customers').where({ id: visit.customer_id }).update({ billing_mode: 'per_application' });
    const autopay = await screen.cardLinkForVisit(visit);
    expect(autopay.saveOnly).toBe(false);
    expect((await open(saveOnly)).state).toBe('closed');
    expect((await rowOf(autopay)).status).toBe('pending');
  });

  test('nobody is asked when someone else pays, and a link already out closes', async () => {
    const visit = await visitFor({ billing_mode: 'one_time' });
    const link = await screen.cardLinkForVisit(visit);
    const intent = enterCard(await open(link));
    const [payer] = await db('payers').insert({ display_name: `Synthetic Payer ${randomUUID()}`, active: true }).returning('id');
    await db('customers').where({ id: visit.customer_id }).update({ payer_id: payer.id });
    try {
      expect(await screen.cardLinkForVisit(visit)).toEqual({ action: 'skipped', reason: 'payer_billed' });
      expect(await screen.textCardLinkForVisit(visit)).toEqual({ action: 'skipped', reason: 'payer_billed' });
      expect((await open(link)).state).toBe('closed');
      // The card was typed before the payer was set: it is not saved.
      expect(await page.completeSecureCardCapture({ token: tokenOf(link), setupIntentId: intent.id })).toMatchObject({ ok: false, code: 'no_longer_needed' });
      expect(mockStripe.savePaymentMethod).not.toHaveBeenCalled();
      expect(mockSend).not.toHaveBeenCalled();
    } finally {
      await db('customers').where({ id: visit.customer_id }).update({ payer_id: null });
      await db('payers').where({ id: payer.id }).del();
    }
  });

  test.each([
    ['one-time', 'one_time', true],
    ['pays per visit', 'per_application', false],
  ])('%s, an account someone else pays, on a visit the customer pays, on site: the code opens a page that saves the card', async (_name, billingMode, saveOnly) => {
    const [payer] = await db('payers').insert({ display_name: `Synthetic Payer ${randomUUID()}`, active: true }).returning('id');
    const visit = await visitFor({ billing_mode: billingMode, payer_id: payer.id }, { self_pay_override: true, status: 'on_site', scheduled_date: TODAY });
    try {
      const link = await screen.cardLinkForVisit(visit);
      expect(link).toMatchObject({ action: 'link_created', page: 'customer', saveOnly });
      const data = await open(link);
      expect(data.state).toBe('ready');
      const intent = enterCard(data);
      expect(await page.completeSecureCardCapture({ token: tokenOf(link), setupIntentId: intent.id })).toMatchObject({ ok: true });
      expect((await db('customers').where({ id: visit.customer_id }).first()).autopay_enabled === true).toBe(!saveOnly);
    } finally {
      await db('customers').where({ id: visit.customer_id }).update({ payer_id: null });
      await db('payers').where({ id: payer.id }).del();
    }
  });

  test('the link follows the visit it was last opened from, and asks about the account when the office sends it', async () => {
    const visit = await visitFor({ billing_mode: 'per_application' }, { status: 'on_site', scheduled_date: TODAY });
    const link = await screen.cardLinkForVisit(visit);
    expect((await rowOf(link)).opened_visit_id).toBe(visit.id);
    await require('../services/autopay-setup-link').mintOrReuseRequest({ customerId: visit.customer_id, trigger: 'admin' });
    expect((await rowOf(link)).opened_visit_id).toBeNull();
  });

  test('the text goes to the visit customer with the link on the screen, one a minute', async () => {
    const visit = await visitFor({ billing_mode: 'annual_prepay' }, { status: 'on_site', scheduled_date: TODAY });
    const link = await screen.cardLinkForVisit(visit);
    const taps = await Promise.all([screen.textCardLinkForVisit(visit), screen.textCardLinkForVisit(visit)]);
    expect(taps.map((t) => t.reason).sort()).toEqual(['link_already_sent', 'sent']);
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0][0]).toMatchObject({ to: '+19415550188', customerId: visit.customer_id, purpose: 'card_request', operatorInitiated: true });
    expect(mockSend.mock.calls[0][0].body).toContain(tokenOf(link));
    await db('appointment_card_requests').where({ id: link.requestId }).update({ sent_at: new Date(Date.now() - 120000) });
    expect(await screen.textCardLinkForVisit(visit)).toEqual({ action: 'sent', reason: 'sent' });
  });

  test('a text that did not go out can be tried again at once', async () => {
    const visit = await visitFor({ billing_mode: 'one_time' });
    mockSend.mockResolvedValueOnce({ sent: false, blocked: true, deliveryOutcome: 'not_sent', reason: 'opted_out' });
    expect(await screen.textCardLinkForVisit(visit)).toEqual({ action: 'skipped', reason: 'opted_out' });
    expect(await screen.textCardLinkForVisit(visit)).toEqual({ action: 'sent', reason: 'sent' });
  });

  test('a technician texts only when technician texts are on, and never turns on Auto Pay from a saved card', async () => {
    const visit = await visitFor({ billing_mode: 'per_application' });
    const technician = { technician: true };
    expect((await screen.cardLinkForVisit(visit, technician)).canText).toBe(false);
    expect(await screen.textCardLinkForVisit(visit, technician)).toEqual({ action: 'skipped', reason: 'technician_texts_off' });
    expect(mockSend).not.toHaveBeenCalled();
    process.env.GATE_TECH_QUICK_LINK_TEXTS = 'true';
    expect((await screen.cardLinkForVisit(visit, technician)).canText).toBe(true);

    const pm = `pm_${randomUUID()}`;
    const [method] = await db('payment_methods').insert({ customer_id: visit.customer_id, processor: 'stripe', stripe_payment_method_id: pm, method_type: 'card', exp_month: '12', exp_year: '2099' }).returning('*');
    await require('../services/payment-method-consents').recordConsent({ customerId: visit.customer_id, paymentMethodId: method.id, stripePaymentMethodId: pm, source: 'portal_add_card', methodType: 'card' });
    expect(await screen.cardLinkForVisit(visit, technician)).toEqual({ action: 'skipped', reason: 'saved_card_on_file' });
    expect((await db('customers').where({ id: visit.customer_id }).first()).autopay_enabled).not.toBe(true);
  });

  test.each([
    ['pays per visit', { billing_mode: 'per_application' }, false],
    ['one-time', { billing_mode: 'one_time' }, true],
  ])('%s, on site with the estimate terms still open: the page shows them and saves no card until they are accepted', async (_name, fields, saveOnly) => {
    const visit = await visitFor(fields, { status: 'on_site', scheduled_date: TODAY });
    const [estimate] = await db('estimates').insert({
      customer_id: visit.customer_id, status: 'accepted', token: randomUUID(), customer_name: 'Synthetic Cardless',
      estimate_data: JSON.stringify({ result: { recurring: { services: [{ name: 'Pest Control', service: 'pest_control', mo: 40 }] } } }),
    }).returning('*');
    await db('scheduled_services').where({ id: visit.id }).update({ source_estimate_id: estimate.id });
    const link = await screen.cardLinkForVisit(visit);
    expect(link).toMatchObject({ action: 'link_created', page: 'customer', saveOnly });

    const { buildTermsPayload, recordCardPageTerms } = require('../services/in-person-handoff');
    const data = await open(link);
    const { terms, consumerNotice } = await buildTermsPayload({ token: tokenOf(link), data });
    expect(terms.lines.length).toBeGreaterThan(0);
    const intent = enterCard(data);
    const complete = () => page.completeSecureCardCapture({ token: tokenOf(link), setupIntentId: intent.id });
    expect(await complete()).toEqual({ ok: false, code: 'terms_required' });
    expect(await require('../services/autopay-setup-link').completeAutopaySetupCaptureFromWebhook(intent)).toEqual({ ok: false, code: 'terms_required' });
    expect(mockStripe.savePaymentMethod).not.toHaveBeenCalled();

    expect(await recordCardPageTerms({
      request: await rowOf(link), termsVersion: terms.version, termsScope: terms.scope, consumerNoticeShown: Boolean(consumerNotice),
    })).toEqual({ ok: true, recorded: true });
    expect(await buildTermsPayload({ token: tokenOf(link), data })).toBeNull();
    expect((await db('estimates').where({ id: estimate.id }).first()).terms_version).toBe(terms.version);
    expect(await complete()).toMatchObject({ ok: true });
    expect(mockStripe.savePaymentMethod).toHaveBeenCalledTimes(1);
  });

  test('staff marking the terms while a card save is starting: the save does not go through', async () => {
    const visit = await visitFor({ billing_mode: 'one_time' });
    const link = await screen.cardLinkForVisit(visit);
    const before = await rowOf(link);
    expect(await require('../services/in-person-handoff').markCustomerLinkTerms(tokenOf(link), visit.id)).toBe(true);
    const claim = await require('../services/autopay-setup-link').claimCompletion(before, 'seti_x');
    expect(claim.final).toEqual({ ok: false, code: 'completion_in_progress' });
    expect((await rowOf(link)).status).toBe('pending');
  });

  test("one customer's screen never reads another customer's link", async () => {
    const mine = await visitFor({ billing_mode: 'one_time' });
    const other = await visitFor({ billing_mode: 'one_time' });
    const link = await screen.cardLinkForVisit(other);
    await db('appointment_card_requests').where({ id: link.requestId }).update({ status: 'completed' });
    expect(await screen.cardLinkSaved(other, link.requestId)).toBe(true);
    expect(await screen.cardLinkSaved(mine, link.requestId)).toBe(false);
    expect(await screen.cardLinkSaved(mine, 'not-an-id')).toBe(false);
  });
});
