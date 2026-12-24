jest.mock('../services/customer-visit-history', () => ({ isFirstServiceVisit: jest.fn(async () => false) }));
jest.mock('../models/db', () => {
  const mock = jest.fn();
  // loadServiceRecord selects db.raw(...) stamped-address expressions —
  // mirror knex's raw so building the select can't throw.
  mock.raw = (sql) => ({ toString: () => sql });
  // The re-entry send seal (codex P1 PR #3180 r3) wraps its revision check
  // and seal stamp in an advisory-locked transaction — delegate to the
  // table mock so the fence reads the same scripted rows.
  mock.transaction = async (fn) => {
    const trx = (table) => mock(table);
    trx.raw = mock.raw;
    return fn(trx);
  };
  return mock;
});
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));
jest.mock('../services/sendgrid-mail', () => ({
  isConfigured: jest.fn(() => true),
  serviceGroupId: jest.fn(() => 123),
  sendOne: jest.fn(),
}));
jest.mock('../services/email-template-library', () => ({
  sendTemplate: jest.fn(),
  activeSuppressionFor: jest.fn(() => null),
}));
jest.mock('../services/service-report/pdf-queue', () => ({
  enqueuePdfRenderRetry: jest.fn(),
  getOrRenderServiceReportPdf: jest.fn(() => Promise.resolve({ pdf: Buffer.from('pdf') })),
}));
jest.mock('../services/service-report/delivery', () => ({
  shouldSendServiceReportV1Delivery: jest.fn(() => true),
}));
jest.mock('../services/service-report/report-data', () => ({
  buildReportV1Data: jest.fn(() => Promise.resolve({
    customerName: 'Tenant Contact',
    serviceDate: '2026-05-18',
    serviceType: 'Residential Pest Control',
    serviceDisplayName: 'Residential Pest Control',
    technicianName: 'Waves Tech',
    cityState: 'Sarasota, FL',
    findings: [],
    applications: [],
    advisory: {},
    metrics: [],
  })),
}));
jest.mock('../services/service-report/dynamic-context', () => ({
  buildServiceReportDynamicContext: jest.fn(() => Promise.resolve({})),
}));

const db = require('../models/db');
const EmailTemplateLibrary = require('../services/email-template-library');
const sendgrid = require('../services/sendgrid-mail');

function query(result) {
  const chain = {
    where: jest.fn(() => chain),
    leftJoin: jest.fn(() => chain),
    select: jest.fn(() => chain),
    first: jest.fn(() => Promise.resolve(result)),
    // The send seal stamps/clears structured_notes on service_records — a
    // real Promise so both `await` and `.catch` (the best-effort clear) work.
    update: jest.fn(() => Promise.resolve(1)),
    catch: jest.fn((handler) => Promise.resolve(result).catch(handler)),
  };
  return chain;
}

describe('service report email recipient delivery', () => {
  let emailMessageRows;

  beforeEach(() => {
    jest.clearAllMocks();
    emailMessageRows = [];
    require('../services/customer-visit-history').isFirstServiceVisit.mockResolvedValue(false);

    db.mockImplementation((table) => {
      if (table === 'service_records') {
        return query({
          id: 'record-1',
          customer_id: 'customer-1',
          status: 'completed',
          service_date: '2030-01-02',
          service_type: 'Residential Pest Control',
          report_view_token: 'token-1',
          first_name: 'Owner',
          last_name: 'Customer',
          customer_email: 'owner@example.com',
          customer_phone: '9415550100',
          service_contact_name: 'Tenant Contact',
          service_contact_email: 'tenant@example.com',
          service_contact_phone: '9415550101',
          city: 'Sarasota',
          state: 'FL',
          technician_name: 'Waves Tech',
        });
      }
      if (table === 'notification_prefs') {
        return query({
          customer_id: 'customer-1',
          service_report_notify_primary: true,
        });
      }
      if (table === 'email_messages') {
        const chain = {
          criteria: null,
          where(criteria) {
            chain.criteria = criteria || {};
            return chain;
          },
          first() {
            return Promise.resolve(emailMessageRows.find((row) => Object.entries(chain.criteria || {})
              .every(([key, value]) => row[key] === value)) || null);
          },
          insert(payload) {
            return {
              returning: async () => {
                const row = { id: `email-${emailMessageRows.length + 1}`, ...payload };
                emailMessageRows.push(row);
                return [row];
              },
            };
          },
          update(payload) {
            const apply = () => {
              const row = emailMessageRows.find((candidate) => Object.entries(chain.criteria || {})
                .every(([key, value]) => candidate[key] === value));
              if (row) Object.assign(row, payload);
              return row;
            };
            return {
              returning: async () => {
                const row = apply();
                return row ? [row] : [];
              },
              catch: (handler) => Promise.resolve().then(() => {
                apply();
                return 1;
              }).catch(handler),
              then: (resolve, reject) => Promise.resolve().then(() => {
                apply();
                return 1;
              }).then(resolve, reject),
            };
          },
        };
        return chain;
      }
      return query(null);
    });
  });

  test.each([true, false])('delivers every recipient with optional first-report guidance: %s', async first => {
    const { isFirstServiceVisit } = require('../services/customer-visit-history');
    const { sendServiceReportV1Email } = require('../services/service-report/email-delivery');
    isFirstServiceVisit.mockResolvedValue(first);
    EmailTemplateLibrary.sendTemplate.mockResolvedValue({ sent: true, message: { provider_message_id: 'fixture-message' } });
    const result = await sendServiceReportV1Email('record-1', { token: 'token-1' });
    expect(result.ok).toBe(true);
    expect(isFirstServiceVisit).toHaveBeenCalledWith('customer-1', '2030-01-02');
    expect(EmailTemplateLibrary.sendTemplate).toHaveBeenCalledTimes(2);
    for (const [args] of EmailTemplateLibrary.sendTemplate.mock.calls) {
      expect(args.payload.first_report_note).toEqual(first ? expect.stringContaining('This is your first Waves report') : '');
      expect(args.payload.first_report_guide_url).toEqual(first ? expect.stringContaining('#read-your-service-report') : '');
    }
    expect(result.attachedPdf).toBe(true);
  });

  // GATE_LINKED_JOBS_ONE_INVOICE: the account holder gets one email that lists every report of the day.
  test("a linked job's report goes to the home's own contact only", async () => {
    const { sendServiceReportV1Email } = require('../services/service-report/email-delivery');
    EmailTemplateLibrary.sendTemplate.mockResolvedValue({ sent: true, message: { provider_message_id: 'fixture-message' } });
    await sendServiceReportV1Email('record-1', { token: 'token-1', contactsOnly: true });
    expect(EmailTemplateLibrary.sendTemplate.mock.calls.map(([args]) => args.to)).toEqual(['tenant@example.com']);
  });

  test("the linked day's one email goes to the account holder only; a billing contact keeps each home's own report", async () => {
    const { reportEmailRecipients } = require('../services/contact-notification-prefs');
    const customer = { id: 'c1', first_name: 'Pat', email: 'pat@example.com', service_contact_name: 'Lee', service_contact_email: 'lee@example.com' };
    const prefs = { service_report_notify_billing: true, billing_email: 'books@example.com' };
    const emails = async (only) => (await reportEmailRecipients(customer, prefs, only)).map((r) => r.email);
    expect(await emails('holder')).toEqual(['pat@example.com']);
    expect((await emails('contacts')).filter((email) => email !== 'lee@example.com')).toEqual(['books@example.com']);
    expect(await emails(null)).toEqual(expect.arrayContaining(['pat@example.com', 'books@example.com']));
  });

  test('every recipient gets the one follow line', async () => {
    const { sendServiceReportV1Email } = require('../services/service-report/email-delivery');
    EmailTemplateLibrary.sendTemplate.mockResolvedValue({ sent: true, message: { provider_message_id: 'fixture-message' } });
    await sendServiceReportV1Email('record-1', { token: 'token-1' });
    expect(EmailTemplateLibrary.sendTemplate).toHaveBeenCalledTimes(2);
    for (const [args] of EmailTemplateLibrary.sendTemplate.mock.calls) {
      expect(args.bodyAppend.html).toContain('Follow Waves on social:');
      expect(args.bodyAppend.text).toContain('https://tiktok.com/@wavespestcontrol');
    }
  });

  // GATE_DOC_CROSS_SELL_EMAIL (owner 2026-11-21): the add-a-service /
  // referral pointer rides the ACCOUNT HOLDER's copy only — the tenant on
  // the same send is never invited to start the homeowner's plan.
  test('the offer line goes to the account holder only, ahead of the follow line', async () => {
    const gates = require('../config/feature-gates');
    const gateSpy = jest.spyOn(gates, 'isEnabled')
      .mockImplementation((key) => ['docCrossSellEmail', 'reportCrossSell'].includes(key));
    const offerSpy = jest.spyOn(require('../services/service-report/cross-sell'), 'buildReportCrossSell')
      .mockResolvedValue({ serviceKey: 'lawn_care', label: 'Lawn Care', mode: 'priced', option: { perVisit: 62 } });
    const referralSpy = jest.spyOn(require('../services/referral-share'), 'composeReferralCard')
      .mockResolvedValue({ headline: 'Know someone?', cta: 'Send My Referral Link' });
    const consentSpy = jest.spyOn(require('../services/email-division/eligibility'), 'embeddedLineConsent').mockResolvedValue({ pitch: true, referralAsk: true });
    try {
      const { sendServiceReportV1Email } = require('../services/service-report/email-delivery');
      EmailTemplateLibrary.sendTemplate.mockResolvedValue({ sent: true, message: { provider_message_id: 'fixture-message' } });
      await sendServiceReportV1Email('record-1', { token: 'token-1' });
      const byEmail = Object.fromEntries(EmailTemplateLibrary.sendTemplate.mock.calls.map(([args]) => [args.to, args.bodyAppend]));
      // The report's card asks for an estimate in every mode ("Request an
      // Estimate"), so the line asks for a quote for a priced offer too.
      expect(byEmail['owner@example.com'].text).toMatch(/^Get a quote for lawn care or refer a friend from your report: /);
      expect(byEmail['owner@example.com'].text).not.toMatch(/Add lawn care|Start lawn care/);
      // The offer is the report route's own composer, on this sender's row.
      expect(offerSpy).toHaveBeenCalledWith(expect.objectContaining({ id: 'record-1', customer_id: 'customer-1' }), db);
      expect(byEmail['owner@example.com'].text).toContain('Follow Waves on social:');
      expect(byEmail['tenant@example.com'].text).not.toMatch(/lawn care|refer a friend/i);
      expect(byEmail['tenant@example.com'].text).toContain('Follow Waves on social:');
      for (const append of Object.values(byEmail)) expect(append.text).not.toContain('$');
      // The line is a pitch: it asks the account holder's marketing email
      // choice once, for the holder's own address.
      expect(consentSpy).toHaveBeenCalledTimes(1);
      expect(consentSpy).toHaveBeenCalledWith({ customerId: 'customer-1', email: 'owner@example.com' });
      // The customer's own referral card (GATE_REFERRAL_STEP2 offer line).
      expect(referralSpy).toHaveBeenCalledWith({ customerId: 'customer-1' });
    } finally {
      gateSpy.mockRestore();
      offerSpy.mockRestore();
      referralSpy.mockRestore();
      consentSpy.mockRestore();
    }
  });

  // The report's offer is quote-only: the line asks for a quote, as it does
  // for a priced offer (the report's card asks for an estimate in every mode).
  test('a quote-only offer on the report: the line asks for a quote', async () => {
    const gates = require('../config/feature-gates');
    const gateSpy = jest.spyOn(gates, 'isEnabled')
      .mockImplementation((key) => ['docCrossSellEmail', 'reportCrossSell'].includes(key));
    const offerSpy = jest.spyOn(require('../services/service-report/cross-sell'), 'buildReportCrossSell')
      .mockResolvedValue({ serviceKey: 'lawn_care', label: 'Lawn Care', mode: 'quote_cta', relationship: 'add', option: null });
    const referralSpy = jest.spyOn(require('../services/referral-share'), 'composeReferralCard').mockResolvedValue(null);
    const consentSpy = jest.spyOn(require('../services/email-division/eligibility'), 'embeddedLineConsent').mockResolvedValue({ pitch: true, referralAsk: true });
    try {
      const { sendServiceReportV1Email } = require('../services/service-report/email-delivery');
      EmailTemplateLibrary.sendTemplate.mockResolvedValue({ sent: true, message: { provider_message_id: 'fixture-message' } });
      await sendServiceReportV1Email('record-1', { token: 'token-1' });
      const byEmail = Object.fromEntries(EmailTemplateLibrary.sendTemplate.mock.calls.map(([args]) => [args.to, args.bodyAppend]));
      expect(byEmail['owner@example.com'].text).toMatch(/^Get a quote for lawn care from your report: /);
      expect(byEmail['owner@example.com'].text).not.toMatch(/Add lawn care|Start lawn care/);
    } finally {
      gateSpy.mockRestore();
      offerSpy.mockRestore();
      referralSpy.mockRestore();
      consentSpy.mockRestore();
    }
  });

  // The live report composes its card from the report's FROZEN identity (the
  // address the visit was at). The line must read the same premises: for a
  // customer who moved since, the current home could give another offer, or
  // one where the report shows none (pre-push audit P1 2026-11-22).
  test('the offer is composed from the report\'s frozen premises, not the customer\'s current home', async () => {
    const baseImpl = db.getMockImplementation();
    db.mockImplementation((table) => {
      if (table !== 'service_records') return baseImpl(table);
      return query({
        id: 'record-1', customer_id: 'customer-1', status: 'completed', service_date: '2030-01-02',
        service_type: 'Residential Pest Control', report_view_token: 'token-1',
        first_name: 'Owner', last_name: 'Customer', customer_email: 'owner@example.com', customer_phone: '9415550100',
        // The join's current address: the home the customer lives in now.
        address_line1: '99 New Home Rd', city: 'Sarasota', state: 'FL', zip: '34236',
        service_data: { reportIdentitySnapshot: { version: 1, address: { line1: '12 Frozen St', line2: null, city: 'Venice', state: 'FL', zip: '34285' } } },
        technician_name: 'Waves Tech',
      });
    });
    const gateSpy = jest.spyOn(require('../config/feature-gates'), 'isEnabled')
      .mockImplementation((key) => ['docCrossSellEmail', 'reportCrossSell'].includes(key));
    const offerSpy = jest.spyOn(require('../services/service-report/cross-sell'), 'buildReportCrossSell').mockResolvedValue(null);
    const referralSpy = jest.spyOn(require('../services/referral-share'), 'composeReferralCard').mockResolvedValue(null);
    const consentSpy = jest.spyOn(require('../services/email-division/eligibility'), 'embeddedLineConsent').mockResolvedValue({ pitch: true, referralAsk: true });
    try {
      const { sendServiceReportV1Email } = require('../services/service-report/email-delivery');
      EmailTemplateLibrary.sendTemplate.mockResolvedValue({ sent: true, message: { provider_message_id: 'fixture-message' } });
      await sendServiceReportV1Email('record-1', { token: 'token-1' });
      expect(offerSpy).toHaveBeenCalledTimes(1);
      const [row, database] = offerSpy.mock.calls[0];
      expect(row).toMatchObject({ id: 'record-1', customer_id: 'customer-1', address_line1: '12 Frozen St', city: 'Venice', zip: '34285' });
      expect(database).toBe(db);
      // No offer on the report, no referral card: no line at all.
      const byEmail = Object.fromEntries(EmailTemplateLibrary.sendTemplate.mock.calls.map(([args]) => [args.to, args.bodyAppend]));
      expect(byEmail['owner@example.com'].text).not.toMatch(/quote|lawn care|refer a friend/i);
    } finally {
      gateSpy.mockRestore();
      offerSpy.mockRestore();
      referralSpy.mockRestore();
      consentSpy.mockRestore();
    }
  });

  // A complaint-driven visit's report carries no card (owner 2026-08-30),
  // so its email names none and the composer is never asked.
  test('a callback visit with the re-service gate on: no offer is composed and no line rides', async () => {
    const baseImpl = db.getMockImplementation();
    db.mockImplementation((table) => {
      if (table !== 'service_records') return baseImpl(table);
      return query({
        id: 'record-1', customer_id: 'customer-1', status: 'completed', service_date: '2030-01-02',
        service_type: 'Residential Pest Control', report_view_token: 'token-1', is_callback: true,
        first_name: 'Owner', last_name: 'Customer', customer_email: 'owner@example.com', customer_phone: '9415550100',
        city: 'Sarasota', state: 'FL', technician_name: 'Waves Tech',
      });
    });
    process.env.GATE_RESERVICE_REPORT_COPY = 'true';
    const gateSpy = jest.spyOn(require('../config/feature-gates'), 'isEnabled')
      .mockImplementation((key) => ['docCrossSellEmail', 'reportCrossSell'].includes(key));
    const offerSpy = jest.spyOn(require('../services/service-report/cross-sell'), 'buildReportCrossSell')
      .mockResolvedValue({ serviceKey: 'lawn_care', label: 'Lawn Care', mode: 'priced', option: { perVisit: 62 } });
    const referralSpy = jest.spyOn(require('../services/referral-share'), 'composeReferralCard')
      .mockResolvedValue({ headline: 'Know someone?', cta: 'Send My Referral Link' });
    const consentSpy = jest.spyOn(require('../services/email-division/eligibility'), 'embeddedLineConsent').mockResolvedValue({ pitch: true, referralAsk: true });
    try {
      const { sendServiceReportV1Email } = require('../services/service-report/email-delivery');
      EmailTemplateLibrary.sendTemplate.mockResolvedValue({ sent: true, message: { provider_message_id: 'fixture-message' } });
      await sendServiceReportV1Email('record-1', { token: 'token-1' });
      expect(offerSpy).not.toHaveBeenCalled();
      expect(referralSpy).not.toHaveBeenCalled();
      const byEmail = Object.fromEntries(EmailTemplateLibrary.sendTemplate.mock.calls.map(([args]) => [args.to, args.bodyAppend]));
      expect(byEmail['owner@example.com'].text).not.toMatch(/quote|lawn care|refer a friend/i);
    } finally {
      delete process.env.GATE_RESERVICE_REPORT_COPY;
      gateSpy.mockRestore();
      offerSpy.mockRestore();
      referralSpy.mockRestore();
      consentSpy.mockRestore();
    }
  });

  // The referral part is a referral ask by email (pre-push audit P1
  // 2026-11-22): a customer who turned referral nudges off, or takes them by
  // text only, gets the service offer without it.
  test('the referral email choice says no: the line keeps the offer and drops the referral part', async () => {
    const gates = require('../config/feature-gates');
    const gateSpy = jest.spyOn(gates, 'isEnabled')
      .mockImplementation((key) => ['docCrossSellEmail', 'reportCrossSell'].includes(key));
    const offerSpy = jest.spyOn(require('../services/service-report/cross-sell'), 'buildReportCrossSell')
      .mockResolvedValue({ serviceKey: 'lawn_care', label: 'Lawn Care', mode: 'priced', option: { perVisit: 62 } });
    const referralSpy = jest.spyOn(require('../services/referral-share'), 'composeReferralCard')
      .mockResolvedValue({ headline: 'Know someone?', cta: 'Send My Referral Link' });
    const consentSpy = jest.spyOn(require('../services/email-division/eligibility'), 'embeddedLineConsent').mockResolvedValue({ pitch: true, referralAsk: false });
    try {
      const { sendServiceReportV1Email } = require('../services/service-report/email-delivery');
      EmailTemplateLibrary.sendTemplate.mockResolvedValue({ sent: true, message: { provider_message_id: 'fixture-message' } });
      await sendServiceReportV1Email('record-1', { token: 'token-1' });
      const byEmail = Object.fromEntries(EmailTemplateLibrary.sendTemplate.mock.calls.map(([args]) => [args.to, args.bodyAppend]));
      expect(byEmail['owner@example.com'].text).toMatch(/^Get a quote for lawn care from your report: /);
      expect(byEmail['owner@example.com'].text).not.toMatch(/refer a friend|referral/i);
    } finally {
      gateSpy.mockRestore();
      offerSpy.mockRestore();
      referralSpy.mockRestore();
      consentSpy.mockRestore();
    }
  });

  // The referral card is composed before the choice is read, for every
  // customer. A card that cannot be read is no card: it must not take an
  // allowed service offer off the line (pre-push audit P1 2026-11-22).
  test.each([
    ['who takes referral asks by email', { pitch: true, referralAsk: true }],
    ['who turned referral asks off', { pitch: true, referralAsk: false }],
  ])('the referral card cannot be read, for a customer %s: the line keeps the offer', async (_label, consent) => {
    const gateSpy = jest.spyOn(require('../config/feature-gates'), 'isEnabled')
      .mockImplementation((key) => ['docCrossSellEmail', 'reportCrossSell'].includes(key));
    const offerSpy = jest.spyOn(require('../services/service-report/cross-sell'), 'buildReportCrossSell')
      .mockResolvedValue({ serviceKey: 'lawn_care', label: 'Lawn Care', mode: 'priced', option: { perVisit: 62 } });
    const referralSpy = jest.spyOn(require('../services/referral-share'), 'composeReferralCard')
      .mockRejectedValue(new Error('db blip'));
    const consentSpy = jest.spyOn(require('../services/email-division/eligibility'), 'embeddedLineConsent').mockResolvedValue(consent);
    try {
      const { sendServiceReportV1Email } = require('../services/service-report/email-delivery');
      EmailTemplateLibrary.sendTemplate.mockResolvedValue({ sent: true, message: { provider_message_id: 'fixture-message' } });
      const result = await sendServiceReportV1Email('record-1', { token: 'token-1' });
      expect(result.ok).toBe(true);
      const byEmail = Object.fromEntries(EmailTemplateLibrary.sendTemplate.mock.calls.map(([args]) => [args.to, args.bodyAppend]));
      expect(byEmail['owner@example.com'].text).toMatch(/^Get a quote for lawn care from your report: /);
      expect(byEmail['owner@example.com'].text).not.toMatch(/refer a friend|referral/i);
      expect(consentSpy).toHaveBeenCalledTimes(1);
    } finally {
      gateSpy.mockRestore();
      offerSpy.mockRestore();
      referralSpy.mockRestore();
      consentSpy.mockRestore();
    }
  });

  // The customer's choices are read ONCE, AFTER the cards are composed
  // (pre-push audit P1 2026-11-22): a customer who turns offers off, or
  // unsubscribes, WHILE the offer is priced gets the report email without
  // the line. Nothing decided before the cards were built is kept.
  test('the customer opts out while the offer is composed: the report still sends, with no offer line', async () => {
    const gateSpy = jest.spyOn(require('../config/feature-gates'), 'isEnabled')
      .mockImplementation((key) => ['docCrossSellEmail', 'reportCrossSell'].includes(key));
    const consentSpy = jest.spyOn(require('../services/email-division/eligibility'), 'embeddedLineConsent')
      .mockResolvedValue({ pitch: true, referralAsk: true });
    const offerSpy = jest.spyOn(require('../services/service-report/cross-sell'), 'buildReportCrossSell')
      .mockImplementation(async () => {
        consentSpy.mockResolvedValue({ pitch: false, referralAsk: false });
        return { serviceKey: 'lawn_care', label: 'Lawn Care', mode: 'priced', option: { perVisit: 62 } };
      });
    const referralSpy = jest.spyOn(require('../services/referral-share'), 'composeReferralCard')
      .mockResolvedValue({ headline: 'Know someone?', cta: 'Send My Referral Link' });
    try {
      const { sendServiceReportV1Email } = require('../services/service-report/email-delivery');
      EmailTemplateLibrary.sendTemplate.mockResolvedValue({ sent: true, message: { provider_message_id: 'fixture-message' } });
      const result = await sendServiceReportV1Email('record-1', { token: 'token-1' });
      expect(result.ok).toBe(true);
      for (const [args] of EmailTemplateLibrary.sendTemplate.mock.calls) {
        expect(args.bodyAppend.text).not.toMatch(/lawn care|quote|refer a friend/i);
      }
      expect(consentSpy).toHaveBeenCalledTimes(1);
    } finally {
      gateSpy.mockRestore();
      offerSpy.mockRestore();
      referralSpy.mockRestore();
      consentSpy.mockRestore();
    }
  });

  // A customer who turned offers off, takes marketing by text only, or
  // unsubscribed from marketing email still gets the report email, without
  // the add-a-service line.
  test.each([
    ['says no', (spy) => spy.mockResolvedValue({ pitch: false, referralAsk: false })],
    ['cannot be read', (spy) => spy.mockRejectedValue(new Error('db blip'))],
  ])('the marketing email choice %s: the report still sends, with no offer line', async (_label, arrange) => {
    const gates = require('../config/feature-gates');
    const gateSpy = jest.spyOn(gates, 'isEnabled')
      .mockImplementation((key) => ['docCrossSellEmail', 'reportCrossSell'].includes(key));
    const offerSpy = jest.spyOn(require('../services/service-report/cross-sell'), 'buildReportCrossSell')
      .mockResolvedValue({ serviceKey: 'lawn_care', label: 'Lawn Care', mode: 'priced', option: { perVisit: 62 } });
    const referralSpy = jest.spyOn(require('../services/referral-share'), 'composeReferralCard')
      .mockResolvedValue({ headline: 'Know someone?', cta: 'Send My Referral Link' });
    const consentSpy = jest.spyOn(require('../services/email-division/eligibility'), 'embeddedLineConsent');
    arrange(consentSpy);
    try {
      const { sendServiceReportV1Email } = require('../services/service-report/email-delivery');
      EmailTemplateLibrary.sendTemplate.mockResolvedValue({ sent: true, message: { provider_message_id: 'fixture-message' } });
      const result = await sendServiceReportV1Email('record-1', { token: 'token-1' });
      expect(result.ok).toBe(true);
      expect(EmailTemplateLibrary.sendTemplate).toHaveBeenCalledTimes(2);
      for (const [args] of EmailTemplateLibrary.sendTemplate.mock.calls) {
        expect(args.bodyAppend.text).not.toMatch(/lawn care|refer a friend/i);
        expect(args.bodyAppend.text).toContain('Follow Waves on social:');
      }
      // The choice is read after the cards are composed, once.
      expect(offerSpy).toHaveBeenCalledTimes(1);
      expect(consentSpy).toHaveBeenCalledTimes(1);
    } finally {
      gateSpy.mockRestore();
      offerSpy.mockRestore();
      referralSpy.mockRestore();
      consentSpy.mockRestore();
    }
  });

  // Wraps the default table mocks: the record row gets `overrides`, and the
  // customers table (the account primary read) answers with `primaryRow`.
  function withRecord(overrides, primaryRow) {
    const base = db.getMockImplementation();
    db.mockImplementation((table) => {
      if (table === 'service_records') {
        const chain = base(table);
        chain.first = jest.fn(() => base(table).first().then((row) => ({ ...row, ...overrides })));
        return chain;
      }
      if (table === 'customers') {
        const chain = query(null);
        chain.whereNull = jest.fn(() => chain);
        chain.first = jest.fn(() => (primaryRow instanceof Error ? Promise.reject(primaryRow) : Promise.resolve(primaryRow)));
        return chain;
      }
      return base(table);
    });
  }

  test('an occupant on a property-manager account gets no report email; the manager does', async () => {
    const { sendServiceReportV1Email } = require('../services/service-report/email-delivery');
    EmailTemplateLibrary.sendTemplate.mockResolvedValue({ sent: true, message: { provider_message_id: 'fixture-message' } });
    withRecord({ contact_role: 'property_manager' });
    const result = await sendServiceReportV1Email('record-1', { token: 'token-1' });
    expect(result).toMatchObject({ ok: true, recipientCount: 1 });
    expect(EmailTemplateLibrary.sendTemplate.mock.calls.map(([args]) => args.to)).toEqual(['owner@example.com']);
  });

  test('a property profile of a manager account takes the role from the account primary', async () => {
    const { sendServiceReportV1Email } = require('../services/service-report/email-delivery');
    EmailTemplateLibrary.sendTemplate.mockResolvedValue({ sent: true, message: { provider_message_id: 'fixture-message' } });
    withRecord({ contact_role: null, account_id: 'account-1', is_primary_profile: false },
      { id: 'primary-1', contact_role: 'property_manager' });
    const result = await sendServiceReportV1Email('record-1', { token: 'token-1' });
    expect(result).toMatchObject({ ok: true, recipientCount: 1 });
    expect(EmailTemplateLibrary.sendTemplate.mock.calls.map(([args]) => args.to)).toEqual(['owner@example.com']);
  });

  test('a property row with no email of its own: the report goes to the account primary, never the occupant', async () => {
    const { sendServiceReportV1Email } = require('../services/service-report/email-delivery');
    EmailTemplateLibrary.sendTemplate.mockResolvedValue({ sent: true, message: { provider_message_id: 'fixture-message' } });
    withRecord({ customer_email: null, contact_role: null, account_id: 'account-1', is_primary_profile: false },
      { id: 'primary-1', first_name: 'Morgan', email: 'manager@example.com', contact_role: 'property_manager' });
    const result = await sendServiceReportV1Email('record-1', { token: 'token-1' });
    expect(result).toMatchObject({ ok: true, recipientCount: 1 });
    expect(EmailTemplateLibrary.sendTemplate.mock.calls.map(([args]) => args.to)).toEqual(['manager@example.com']);
  });

  test('an unreadable account primary retries the report, never sends it', async () => {
    const { sendServiceReportV1Email } = require('../services/service-report/email-delivery');
    withRecord({ contact_role: null, account_id: 'account-1', is_primary_profile: false }, new Error('fixture read failed'));
    const result = await sendServiceReportV1Email('record-1', { token: 'token-1' });
    expect(result).toMatchObject({ ok: false, transient: true, reason: 'account_role_unavailable' });
    expect(EmailTemplateLibrary.sendTemplate).not.toHaveBeenCalled();
  });

  test('an explicit opt-out is skipped as an opt-out even when the account primary is unreadable', async () => {
    const { sendServiceReportV1Email } = require('../services/service-report/email-delivery');
    withRecord({ contact_role: null, account_id: 'account-1', is_primary_profile: false }, new Error('fixture read failed'));
    const base = db.getMockImplementation();
    db.mockImplementation((table) => (table === 'notification_prefs'
      ? query({ customer_id: 'customer-1', service_completed: false })
      : base(table)));
    const result = await sendServiceReportV1Email('record-1', { token: 'token-1' });
    expect(result).toMatchObject({ ok: false, skipped: true });
    expect(result.error).toMatch(/^Suppressed/);
    expect(EmailTemplateLibrary.sendTemplate).not.toHaveBeenCalled();
  });

  test('a failed history read still delivers the report PDF without introduction', async () => {
    const { isFirstServiceVisit } = require('../services/customer-visit-history');
    const realHistory = jest.requireActual('../services/customer-visit-history');
    const { sendServiceReportV1Email } = require('../services/service-report/email-delivery');
    isFirstServiceVisit.mockImplementationOnce((id, date) => realHistory.isFirstServiceVisit(id, date, () => { throw new Error('fixture database unavailable'); }));
    EmailTemplateLibrary.sendTemplate.mockResolvedValue({ sent: true, message: { provider_message_id: 'fixture-message' } });
    const result = await sendServiceReportV1Email('record-1', { token: 'token-1' });
    expect(result).toMatchObject({ ok: true, attachedPdf: true, recipientCount: 2 });
    expect(EmailTemplateLibrary.sendTemplate.mock.calls.every(([args]) => args.payload.first_report_note === '')).toBe(true);
  });

  test('forwards the PDF history identity to the final fence and defers without dispatch when refused', async () => {
    const { getOrRenderServiceReportPdf } = require('../services/service-report/pdf-queue');
    const { sendServiceReportV1Email } = require('../services/service-report/email-delivery');
    getOrRenderServiceReportPdf.mockResolvedValueOnce({ pdf: Buffer.from('pdf'), pinnedLawnHistoryIdentity: 'fixture-pdf-history' });
    const verifyBeforeSend = jest.fn().mockResolvedValue(false);
    const result = await sendServiceReportV1Email('record-1', {
      token: 'token-1', pinnedLawnAssessmentId: 'none', propertyHistoryEnabled: true, verifyBeforeSend,
    });
    expect(verifyBeforeSend).toHaveBeenCalledWith({ renderedAssessmentId: null, renderedLawnHistoryIdentity: 'fixture-pdf-history' });
    expect(result).toMatchObject({ ok: false, retryable: true });
    expect(EmailTemplateLibrary.sendTemplate).not.toHaveBeenCalled();
    expect(sendgrid.sendOne).not.toHaveBeenCalled();
  });

  describe('service.report_ready payload copy', () => {
    const { buildReportV1Data } = require('../services/service-report/report-data');
    const { buildServiceReportDynamicContext } = require('../services/service-report/dynamic-context');
    const fixture = {
      customerName: 'Tenant Contact',
      serviceDate: '2026-05-18',
      serviceType: 'Residential Pest Control',
      serviceDisplayName: 'Residential Pest Control',
      technicianName: 'Waves Tech',
      cityState: 'Sarasota, FL',
      serviceAddress: '123 Example Way, Sarasota, FL 34236',
      findings: [],
      applications: [],
      advisory: { exterior_reentry_min: 60, interior_reentry_min: 150 },
      metrics: [],
    };
    const reentry = {
      displayTimezone: 'America/New_York',
      customerSummary: 'Exterior ready at 2:27 PM. Interior ready at 3:57 PM.',
      targets: [
        { key: 'exterior', label: 'Exterior', readyAt: '2026-05-18T18:27:00.000Z' },
        { key: 'interior', label: 'Interior', readyAt: '2026-05-18T19:57:00.000Z' },
      ],
    };

    async function sentPayload({ dynamicContext, ...data }) {
      const { sendServiceReportV1Email } = require('../services/service-report/email-delivery');
      buildReportV1Data.mockImplementation(() => Promise.resolve({ ...data }));
      buildServiceReportDynamicContext.mockImplementation(() => Promise.resolve(dynamicContext));
      EmailTemplateLibrary.sendTemplate.mockResolvedValue({ sent: true, message: { provider_message_id: 'fixture-message' } });
      await sendServiceReportV1Email('record-1', { token: 'token-1' });
      return EmailTemplateLibrary.sendTemplate.mock.calls[0][0].payload;
    }

    async function sentPrimaryPayload(args) {
      await sentPayload(args);
      return EmailTemplateLibrary.sendTemplate.mock.calls.map(([c]) => c).find((c) => c.to === 'owner@example.com').payload;
    }

    afterEach(() => {
      buildServiceReportDynamicContext.mockImplementation(() => Promise.resolve({}));
      buildReportV1Data.mockImplementation(() => Promise.resolve({ ...fixture, serviceAddress: undefined, advisory: {} }));
    });

    test('re-entry summary states exterior and interior each once', async () => {
      const payload = await sentPayload({ ...fixture, dynamicContext: { reentry } });
      expect(payload.reentry_summary).toBe('Exterior ready at 2:27 PM. Interior ready at 3:57 PM.');
    });

    test('without a customer summary the per-target lines are the fallback', async () => {
      const payload = await sentPayload({ ...fixture, dynamicContext: { reentry: { ...reentry, customerSummary: '' } } });
      expect(payload.reentry_summary).toBe('Exterior ready at 2:27 PM Interior ready at 3:57 PM');
    });

    test('without any ready time the advisory minutes are the fallback', async () => {
      const payload = await sentPayload({ ...fixture, dynamicContext: {} });
      expect(payload.reentry_summary).toBe('Exterior re-entry: 60 min Interior re-entry: 150 min');
    });

    test('property_address is the full service address, cityState only as a fallback', async () => {
      const full = await sentPayload({ ...fixture, dynamicContext: {} });
      expect(full.property_address).toBe('123 Example Way, Sarasota, FL 34236');
      EmailTemplateLibrary.sendTemplate.mockClear();
      const fallback = await sentPayload({ ...fixture, serviceAddress: '', dynamicContext: {} });
      expect(fallback.property_address).toBe('Sarasota, FL');
    });

    test('the record load selects the stamped-or-customer street and ZIP, not just city/state', async () => {
      await sentPayload({ ...fixture, dynamicContext: {} });
      const chain = db.mock.results.find((result, index) => db.mock.calls[index][0] === 'service_records').value;
      const selected = chain.select.mock.calls[0].map((arg) => String(arg && arg.toString ? arg.toString() : arg)).join('\n');
      expect(selected).toMatch(/address_line1/);
      expect(selected).toMatch(/as zip/);
    });

    test('lawn report email includes personalized people-and-pets keep-off and drops "your technician confirms timing"', async () => {
      const lawnReentry = {
        targets: [],
        condition: {
          rule: 'dry',
          text: 'Ready to walk on once the application has dried — your technician confirms timing.',
          pets: 'Keep people and pets off the lawn until then.',
          statusLabel: 'Once dry',
        },
        petAdvisory: 'Keep people and pets off the lawn until then.',
        customerSummary: 'Ready to walk on once the application has dried — your technician confirms timing.',
      };
      const prevImpl = db.getMockImplementation();

      // 1. Named pets on file (3 named dogs)
      db.mockImplementation((table) => {
        if (table === 'property_preferences') {
          return query({
            pet_count: 3,
            pets_structured: [
              { name: 'Biscuit', type: 'Dog', indoor: 'Both' },
              { name: 'Mochi', type: 'Dog', indoor: 'Both' },
              { name: 'Clover', type: 'Dog', indoor: 'Both' },
            ],
          });
        }
        return prevImpl(table);
      });
      const named = await sentPrimaryPayload({ ...fixture, serviceLine: 'lawn', dynamicContext: { reentry: lawnReentry } });
      expect(named.reentry_summary).toBe('Ready to walk on once the application has dried. Keep people, Biscuit, Mochi, and Clover off the lawn until then.');
      expect(named.reentry_summary).not.toMatch(/technician confirms timing/i);

      // 2. Unnamed 3 dogs -> "your 3 dogs"
      EmailTemplateLibrary.sendTemplate.mockClear();
      db.mockImplementation((table) => {
        if (table === 'property_preferences') {
          return query({
            pet_count: 3,
            pets_structured: [
              { name: '', type: 'Dog', indoor: 'Both' },
              { name: '', type: 'Dog', indoor: 'Both' },
              { name: '', type: 'Dog', indoor: 'Both' },
            ],
          });
        }
        return prevImpl(table);
      });
      const counted = await sentPrimaryPayload({ ...fixture, serviceLine: 'lawn', dynamicContext: { reentry: lawnReentry } });
      expect(counted.reentry_summary).toBe('Ready to walk on once the application has dried. Keep people and your 3 dogs off the lawn until then.');

      // 3. No pets on file -> generic "Keep people and pets off the lawn until then."
      EmailTemplateLibrary.sendTemplate.mockClear();
      db.mockImplementation(prevImpl);
      const generic = await sentPrimaryPayload({ ...fixture, serviceLine: 'lawn', dynamicContext: { reentry: lawnReentry } });
      expect(generic.reentry_summary).toBe('Ready to walk on once the application has dried. Keep people and pets off the lawn until then.');
    });

    test('stamped visit at a different address never personalizes report email with primary home pets', async () => {
      const lawnReentry = {
        targets: [],
        condition: {
          rule: 'watered_in_and_dry',
          text: 'Ready to walk on once today’s treatment has dried and, after you water it in, the grass is dry again — your technician confirms timing.',
          pets: 'Keep people and pets off the lawn until then.',
        },
        petAdvisory: 'Keep people and pets off the lawn until then.',
        customerSummary: 'Ready to walk on once today’s treatment has dried and, after you water it in, the grass is dry again — your technician confirms timing.',
      };
      const prevImpl = db.getMockImplementation();
      db.mockImplementation((table) => {
        if (table === 'service_records') {
          return query({
            id: 'record-1',
            customer_id: 'customer-1',
            status: 'completed',
            service_date: '2030-01-02',
            service_type: 'Every 6 Weeks Lawn Care Service',
            report_view_token: 'token-1',
            first_name: 'Owner',
            last_name: 'Customer',
            customer_email: 'owner@example.com',
            customer_phone: '9415550100',
            service_address_line1: '99 Rental Rd',
            service_address_city: 'Sarasota',
            service_address_zip: '34236',
            home_address_line1: '1 Home St',
            home_city: 'Bradenton',
            home_zip: '34205',
            city: 'Sarasota',
            state: 'FL',
            technician_name: 'Waves Tech',
          });
        }
        if (table === 'property_preferences') {
          return query({ pet_count: 1, pets_structured: [{ name: 'Biscuit', type: 'Dog', indoor: 'Both' }] });
        }
        return prevImpl(table);
      });
      const rental = await sentPayload({ ...fixture, serviceLine: 'lawn', dynamicContext: { reentry: lawnReentry } });
      expect(rental.reentry_summary).toBe('Ready to walk on once today’s treatment has dried and, after you water it in, the grass is dry again. Keep people and pets off the lawn until then.');
      expect(rental.reentry_summary).not.toContain('Biscuit');

      // Unitless primary home (home_address_line2: null) + visit stamped Unit 2 (COALESCE'd into address_line2): must fail closed.
      EmailTemplateLibrary.sendTemplate.mockClear();
      db.mockImplementation((table) => {
        if (table === 'service_records') {
          return query({
            id: 'record-1',
            customer_id: 'customer-1',
            status: 'completed',
            service_date: '2030-01-02',
            service_type: 'Every 6 Weeks Lawn Care Service',
            report_view_token: 'token-1',
            first_name: 'Owner',
            last_name: 'Customer',
            customer_email: 'owner@example.com',
            customer_phone: '9415550100',
            service_address_line1: '1 Home St',
            service_address_line2: 'Unit 2',
            service_address_city: 'Bradenton',
            service_address_zip: '34205',
            home_address_line1: '1 Home St',
            home_address_line2: null,
            home_city: 'Bradenton',
            home_zip: '34205',
            address_line1: '1 Home St',
            address_line2: 'Unit 2',
            city: 'Bradenton',
            state: 'FL',
            technician_name: 'Waves Tech',
          });
        }
        if (table === 'property_preferences') {
          return query({ pet_count: 1, pets_structured: [{ name: 'Biscuit', type: 'Dog', indoor: 'Both' }] });
        }
        return prevImpl(table);
      });
      const stampedUnit = await sentPayload({ ...fixture, serviceLine: 'lawn', dynamicContext: { reentry: lawnReentry } });
      expect(stampedUnit.reentry_summary).toBe('Ready to walk on once today’s treatment has dried and, after you water it in, the grass is dry again. Keep people and pets off the lawn until then.');
      expect(stampedUnit.reentry_summary).not.toContain('Biscuit');
    });

    test('primary homeowner gets personalized pets while separate service contacts get generic keep-off', async () => {
      const lawnReentry = {
        targets: [],
        condition: {
          rule: 'dry',
          text: 'Ready to walk on once the application has dried — your technician confirms timing.',
          pets: 'Keep people and pets off the lawn until then.',
        },
        petAdvisory: 'Keep people and pets off the lawn until then.',
        customerSummary: 'Ready to walk on once the application has dried — your technician confirms timing.',
      };
      const prevImpl = db.getMockImplementation();
      db.mockImplementation((table) => {
        if (table === 'notification_prefs') {
          return query({
            customer_id: 'customer-1',
            service_report_notify_primary: true,
            service_report_notify_service_contact: true,
          });
        }
        if (table === 'property_preferences') {
          return query({
            pet_count: 2,
            pets_structured: [
              { name: 'Luna', type: 'Dog', indoor: 'Both' },
              { name: 'Milo', type: 'Dog', indoor: 'Both' },
            ],
          });
        }
        return prevImpl(table);
      });
      const { sendServiceReportV1Email } = require('../services/service-report/email-delivery');
      buildReportV1Data.mockImplementation(() => Promise.resolve({ ...fixture, serviceLine: 'lawn' }));
      buildServiceReportDynamicContext.mockImplementation(() => Promise.resolve({ reentry: lawnReentry }));
      EmailTemplateLibrary.sendTemplate.mockResolvedValue({ sent: true, message: { provider_message_id: 'fixture-message' } });
      await sendServiceReportV1Email('record-1', { token: 'token-1' });
      const calls = EmailTemplateLibrary.sendTemplate.mock.calls.map(([arg]) => arg);
      const primaryCall = calls.find((c) => c.to === 'owner@example.com');
      const contactCall = calls.find((c) => c.to === 'tenant@example.com');
      expect(primaryCall.payload.reentry_summary).toBe('Ready to walk on once the application has dried. Keep people, Luna, and Milo off the lawn until then.');
      expect(contactCall.payload.reentry_summary).toBe('Ready to walk on once the application has dried. Keep people and pets off the lawn until then.');
      expect(contactCall.payload.reentry_summary).not.toContain('Luna');
    });

    test('pest report email appends personalized petAdvisory while preserving ready-at times even when customerSummary is blank', async () => {
      const prevImpl = db.getMockImplementation();
      db.mockImplementation((table) => {
        if (table === 'property_preferences') {
          return query({ pet_count: 1, pets_structured: [{ name: 'Milo', type: 'Dog', indoor: 'Indoor' }] });
        }
        return prevImpl(table);
      });
      const withPets = await sentPrimaryPayload({
        ...fixture,
        dynamicContext: {
          reentry: {
            ...reentry,
            customerSummary: '',
            petAdvisory: 'Keep people and pets off treated areas until sprays have dried.',
          },
        },
      });
      expect(withPets.reentry_summary).toBe('Exterior ready at 2:27 PM Interior ready at 3:57 PM Keep people and Milo off treated areas until sprays have dried.');

      // Delayed email where clock-based re-entry targets are already ready: never append a contradictory "until dry" pet keep-off line.
      EmailTemplateLibrary.sendTemplate.mockClear();
      const alreadyReady = await sentPrimaryPayload({
        ...fixture,
        dynamicContext: {
          reentry: {
            displayTimezone: 'America/New_York',
            customerSummary: 'Treated areas are ready for normal use.',
            petAdvisory: 'Keep people and pets off treated areas until sprays have dried.',
            targets: [
              { key: 'exterior', label: 'Exterior', statusAtGeneratedAt: 'ready', readyAt: '2026-05-18T18:27:00.000Z' },
            ],
          },
        },
      });
      expect(alreadyReady.reentry_summary).toBe('Treated areas are ready for normal use.');
    });
  });

  test('checks rendered copy, takes the re-entry seal, rechecks the send seal, then dispatches', async () => {
    const { sendServiceReportV1Email } = require('../services/service-report/email-delivery');
    const order = [];
    const originalTransaction = db.transaction;
    db.transaction = async (work) => {
      const result = await originalTransaction(work);
      order.push('reentry-sealed');
      return result;
    };
    const verifyBeforeSend = jest.fn(async () => {
      order.push('copy-verified');
      return true;
    });
    const verifySendSealHeld = jest.fn(async () => {
      order.push('send-seal-held');
      return true;
    });
    EmailTemplateLibrary.sendTemplate.mockImplementation(async () => {
      order.push('provider-dispatch');
      return { sent: true, message: { provider_message_id: 'fixture-message' } };
    });

    try {
      const result = await sendServiceReportV1Email('record-1', {
        token: 'token-1', verifyBeforeSend, verifySendSealHeld,
      });
      expect(result).toMatchObject({ ok: true, recipientCount: 2 });
    } finally {
      db.transaction = originalTransaction;
    }

    expect(order.slice(0, 4)).toEqual([
      'copy-verified', 'reentry-sealed', 'send-seal-held', 'provider-dispatch',
    ]);
    expect(verifyBeforeSend).toHaveBeenCalledTimes(1);
    expect(verifySendSealHeld).toHaveBeenCalledTimes(1);
    expect(EmailTemplateLibrary.sendTemplate).toHaveBeenCalledTimes(2);
  });

  // The add-a-service line reads the offer, the referral decision and the
  // customer's choices. Those
  // reads must finish BEFORE the copy check and the re-entry send seal: run
  // inside the seal's window, a slow read could outlive the seal and let a
  // correction land before dispatch (pre-push audit P1 2026-11-22).
  test('the offer line is composed before the copy check and the send seal', async () => {
    const { sendServiceReportV1Email } = require('../services/service-report/email-delivery');
    const order = [];
    const gateSpy = jest.spyOn(require('../config/feature-gates'), 'isEnabled')
      .mockImplementation((key) => ['docCrossSellEmail', 'reportCrossSell'].includes(key));
    const consentSpy = jest.spyOn(require('../services/email-division/eligibility'), 'embeddedLineConsent')
      .mockImplementation(async () => { order.push('choice'); return { pitch: true, referralAsk: true }; });
    const offerSpy = jest.spyOn(require('../services/service-report/cross-sell'), 'buildReportCrossSell')
      .mockImplementation(async () => { order.push('offer'); return { serviceKey: 'lawn_care', label: 'Lawn Care', mode: 'priced', option: { perVisit: 62 } }; });
    const referralSpy = jest.spyOn(require('../services/referral-share'), 'composeReferralCard')
      .mockImplementation(async () => { order.push('referral-card'); return { headline: 'Know someone?', cta: 'Send My Referral Link' }; });
    const originalTransaction = db.transaction;
    db.transaction = async (work) => {
      const result = await originalTransaction(work);
      order.push('reentry-sealed');
      return result;
    };
    EmailTemplateLibrary.sendTemplate.mockImplementation(async () => {
      order.push('provider-dispatch');
      return { sent: true, message: { provider_message_id: 'fixture-message' } };
    });
    try {
      const result = await sendServiceReportV1Email('record-1', {
        token: 'token-1',
        verifyBeforeSend: jest.fn(async () => { order.push('copy-verified'); return true; }),
        verifySendSealHeld: jest.fn(async () => { order.push('send-seal-held'); return true; }),
      });
      expect(result).toMatchObject({ ok: true, recipientCount: 2 });
    } finally {
      db.transaction = originalTransaction;
      gateSpy.mockRestore();
      consentSpy.mockRestore();
      offerSpy.mockRestore();
      referralSpy.mockRestore();
    }
    // The cards first, then the customer's choice (one read), then the
    // fences: the choice that decides the line is read after the pricing.
    expect(order.slice(0, 7)).toEqual([
      'offer', 'referral-card', 'choice',
      'copy-verified', 'reentry-sealed', 'send-seal-held', 'provider-dispatch',
    ]);
  });

  test('a lost send seal after the re-entry transaction defers before provider dispatch', async () => {
    const { sendServiceReportV1Email } = require('../services/service-report/email-delivery');
    const verifySendSealHeld = jest.fn().mockResolvedValue(false);
    EmailTemplateLibrary.sendTemplate.mockResolvedValue({ sent: true, message: { provider_message_id: 'fixture-message' } });

    const result = await sendServiceReportV1Email('record-1', {
      token: 'token-1',
      verifyBeforeSend: jest.fn().mockResolvedValue(true),
      verifySendSealHeld,
    });

    expect(result).toMatchObject({ ok: false, retryable: true });
    expect(verifySendSealHeld).toHaveBeenCalledTimes(1);
    expect(EmailTemplateLibrary.sendTemplate).not.toHaveBeenCalled();
    expect(sendgrid.sendOne).not.toHaveBeenCalled();
  });

  test('keeps queue retryable when one service-report recipient fails', async () => {
    const { sendServiceReportV1Email } = require('../services/service-report/email-delivery');

    EmailTemplateLibrary.sendTemplate.mockImplementation(({ to }) => {
      if (to === 'tenant@example.com') {
        return Promise.reject(new Error('SendGrid 500'));
      }
      return Promise.resolve({
        sent: true,
        message: { provider_message_id: 'msg-owner' },
      });
    });

    const result = await sendServiceReportV1Email('record-1', {
      token: 'token-1',
      reportUrl: 'https://portal.wavespestcontrol.com/report/token-1',
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe('SendGrid 500');
    expect(result.recipientCount).toBe(1);
    expect(result.failedCount).toBe(1);
    expect(result.messageIds).toEqual(['msg-owner']);

    expect(EmailTemplateLibrary.sendTemplate).toHaveBeenCalledTimes(2);
    expect(EmailTemplateLibrary.sendTemplate.mock.calls.map(([args]) => args.idempotencyKey).sort()).toEqual([
      'service_report_ready:record-1:primary',
      'service_report_ready:record-1:service_contact',
    ]);
    expect(EmailTemplateLibrary.sendTemplate).toHaveBeenCalledWith(expect.objectContaining({
      templateKey: 'service.report_ready',
      payload: expect.objectContaining({
        property_address: 'Sarasota, FL',
        finding_summary: '',
        application_summary: '0 applications',
        pdf_note: 'Your PDF service report is attached.',
      }),
    }));
  });

  test('legacy fallback uses the same recipient idempotency keys as templates', async () => {
    const { sendServiceReportV1Email } = require('../services/service-report/email-delivery');

    EmailTemplateLibrary.sendTemplate.mockRejectedValue(new Error('active template not found'));
    sendgrid.sendOne.mockImplementation(({ to }) => {
      if (to === 'tenant@example.com') {
        return Promise.reject(new Error('SendGrid 500'));
      }
      return Promise.resolve({ messageId: 'legacy-owner' });
    });

    const result = await sendServiceReportV1Email('record-1', {
      token: 'token-1',
      reportUrl: 'https://portal.wavespestcontrol.com/report/token-1',
    });

    expect(result.ok).toBe(false);
    expect(result.messageIds).toEqual(['legacy-owner']);
    expect(emailMessageRows.map((row) => row.idempotency_key).sort()).toEqual([
      'service_report_ready:record-1:primary',
      'service_report_ready:record-1:service_contact',
    ]);
  });

  test('does not fall back to legacy service report rendering in production', async () => {
    const originalEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const { sendServiceReportV1Email } = require('../services/service-report/email-delivery');

    EmailTemplateLibrary.sendTemplate.mockRejectedValue(new Error('active template not found'));

    try {
      const result = await sendServiceReportV1Email('record-1', {
        token: 'token-1',
        reportUrl: 'https://portal.wavespestcontrol.com/report/token-1',
      });

      expect(result).toEqual(expect.objectContaining({
        ok: false,
        error: 'Email send unavailable: service.report_ready template path failed and legacy fallback is disabled in production',
        failedCount: 2,
        blockedCount: 0,
        attachedPdf: true,
      }));
      expect(sendgrid.sendOne).not.toHaveBeenCalled();
      expect(emailMessageRows).toEqual([]);
    } finally {
      if (originalEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = originalEnv;
      }
    }
  });

  test('legacy fallback skips recipients already blocked by the template send', async () => {
    const { sendServiceReportV1Email } = require('../services/service-report/email-delivery');

    EmailTemplateLibrary.sendTemplate.mockImplementation(({ to }) => {
      if (to === 'owner@example.com') {
        return Promise.resolve({ sent: false, reason: 'Email already sent' });
      }
      return Promise.reject(new Error('active template not found'));
    });
    sendgrid.sendOne.mockResolvedValue({ messageId: 'legacy-tenant' });

    const result = await sendServiceReportV1Email('record-1', {
      token: 'token-1',
      reportUrl: 'https://portal.wavespestcontrol.com/report/token-1',
    });

    expect(result.ok).toBe(true);
    expect(result.messageIds).toEqual(['legacy-tenant']);
    expect(result.recipientCount).toBe(1);
    expect(result.blockedCount).toBe(1);
    expect(sendgrid.sendOne).toHaveBeenCalledTimes(1);
    expect(sendgrid.sendOne).toHaveBeenCalledWith(expect.objectContaining({
      to: 'tenant@example.com',
    }));
    expect(emailMessageRows.map((row) => row.idempotency_key)).toEqual([
      'service_report_ready:record-1:service_contact',
    ]);
  });

  // Codex #6363 r24/r25 P2: the contact's slot and own report-email choice are
  // re-read at the provider handoff (reportEmailRecipientStillAllowed) — a
  // decline or a removal landing after the recipient filter (during the data
  // build, credit read or PDF render) still holds that recipient, on the
  // template path and on the legacy fallback.
  describe('contact slots + choices re-read at the provider handoff', () => {
    const ContactPrefs = require('../services/contact-notification-prefs');
    let filter;
    let stillAllowed;
    beforeEach(() => {
      filter = jest.spyOn(ContactPrefs, 'filterReportEmailRecipientsByContactPrefs').mockImplementation(async (recipients) => recipients);
      stillAllowed = jest.spyOn(ContactPrefs, 'reportEmailRecipientStillAllowed')
        .mockImplementation(async (_customer, recipient) => recipient.email !== 'tenant@example.com');
    });
    afterEach(() => { filter.mockRestore(); stillAllowed.mockRestore(); });

    test('template path: the onQueued hook holds the contact, the holder\'s report still goes out', async () => {
      const { sendServiceReportV1Email } = require('../services/service-report/email-delivery');
      const hookVerdicts = {};
      EmailTemplateLibrary.sendTemplate.mockImplementation(async ({ to, onQueued }) => {
        hookVerdicts[to] = await onQueued({ id: `queued-${to}` });
        return hookVerdicts[to] === false
          ? { sent: false, aborted: true, reason: 'aborted_by_caller_before_dispatch' }
          : { sent: true, message: { provider_message_id: `msg-${to}` } };
      });
      const result = await sendServiceReportV1Email('record-1', { token: 'token-1' });
      expect(hookVerdicts).toEqual({ 'owner@example.com': true, 'tenant@example.com': false });
      expect(result).toMatchObject({ ok: true, recipientCount: 1, blockedCount: 1, messageIds: ['msg-owner@example.com'] });
      // The handoff asks about each recipient against the customer the recipients were resolved from.
      expect(stillAllowed.mock.calls.map(([customer, recipient]) => [customer.id, recipient.email]).sort()).toEqual([
        ['customer-1', 'owner@example.com'], ['customer-1', 'tenant@example.com'],
      ]);
    });

    test('legacy fallback: re-read before its own provider call — the contact\'s queued row fails unsent', async () => {
      const { sendServiceReportV1Email } = require('../services/service-report/email-delivery');
      EmailTemplateLibrary.sendTemplate.mockRejectedValue(new Error('active template not found'));
      sendgrid.sendOne.mockResolvedValue({ messageId: 'legacy-owner' });
      const result = await sendServiceReportV1Email('record-1', { token: 'token-1' });
      expect(result).toMatchObject({ ok: true, recipientCount: 1, blockedCount: 1, messageIds: ['legacy-owner'] });
      expect(sendgrid.sendOne).toHaveBeenCalledTimes(1);
      expect(sendgrid.sendOne).toHaveBeenCalledWith(expect.objectContaining({ to: 'owner@example.com' }));
      const tenantRow = emailMessageRows.find((row) => row.recipient_email_snapshot === 'tenant@example.com');
      expect(tenantRow).toMatchObject({ status: 'failed', error_message: 'Suppressed: contact declined service report email' });
    });
  });

  test('legacy fallback blocks a suppressed recipient before sending', async () => {
    const { sendServiceReportV1Email } = require('../services/service-report/email-delivery');

    // Both recipients fall through to the legacy path; the suppressed one must
    // never reach SendGrid and must be recorded as a blocked ledger row.
    EmailTemplateLibrary.sendTemplate.mockRejectedValue(new Error('active template not found'));
    EmailTemplateLibrary.activeSuppressionFor.mockImplementation((_template, email) =>
      Promise.resolve(email === 'owner@example.com'
        ? { suppression_type: 'bounce', group_key: null }
        : null));
    sendgrid.sendOne.mockResolvedValue({ messageId: 'legacy-tenant' });

    const result = await sendServiceReportV1Email('record-1', {
      token: 'token-1',
      reportUrl: 'https://portal.wavespestcontrol.com/report/token-1',
    });

    expect(result.ok).toBe(true);
    expect(result.recipientCount).toBe(1);
    expect(result.blockedCount).toBe(1);
    expect(result.messageIds).toEqual(['legacy-tenant']);

    expect(sendgrid.sendOne).toHaveBeenCalledTimes(1);
    expect(sendgrid.sendOne).toHaveBeenCalledWith(expect.objectContaining({ to: 'tenant@example.com' }));

    const ownerRow = emailMessageRows.find((row) => row.recipient_email_snapshot === 'owner@example.com');
    expect(ownerRow?.status).toBe('blocked');
    expect(ownerRow?.error_message).toMatch(/^Suppressed: bounce/);
  });
});
