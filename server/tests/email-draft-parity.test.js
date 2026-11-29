'use strict';

/**
 * Unified Email Draft Parity Facts + Label-Sentence Verifier Contract.
 * Proves:
 *  - Applied-product LABEL FACTS call readLastVisitLabelFacts with its options object
 *    ({ customerId, conn, inbound }) and pass through labelFactsForInbound
 *  - Booked-visit PREP GUIDE passes the named service family to loadPrepGuideFacts
 *    (and withholds when two conflicting families are named)
 *  - Read-only OPEN APPOINTMENT TIMES use resolveTextOfferPin (respecting booking
 *    eligibility & address holds), resolve serviceKey (explicit or single upcoming
 *    funnel visit, withholding when unclear/specialty), call availabilityForPin with
 *    paidLookups:false + verifiedOnly:true, and format canonical 2-hour arrival windows
 *  - Customer-safe local knowledge attaches cleanly in USER-CHANNEL data
 *  - Outages / slow loaders fail soft without throwing or stalling
 */

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/sms-label-facts', () => ({
  ...jest.requireActual('../services/sms-label-facts'),
  readLastVisitLabelFacts: jest.fn(),
}));
jest.mock('../services/sms-staff-facts', () => ({
  loadPrepGuideFacts: jest.fn(),
}));
jest.mock('../services/customer-knowledge-bridge', () => ({
  searchCustomerSafeKnowledge: jest.fn(),
}));
jest.mock('../services/scheduling/text-offer-times', () => ({
  resolveTextOfferPin: jest.fn(),
}));
jest.mock('../config/feature-gates', () => ({
  ...jest.requireActual('../config/feature-gates'),
  isEnabled: jest.fn(() => true),
}));
jest.mock('../routes/booking', () => ({
  _internals: {
    availabilityForPin: jest.fn(),
  },
}));

const smsLabelFacts = require('../services/sms-label-facts');
const smsStaffFacts = require('../services/sms-staff-facts');
const knowledgeBridge = require('../services/customer-knowledge-bridge');
const textOfferTimes = require('../services/scheduling/text-offer-times');
const booking = require('../routes/booking')._internals;
const { loadEmailDraftParity } = require('../services/email/email-draft-parity');
const { verifyEmailReplyClaims } = require('../services/email/email-reply-claims-verifier');

const { etDateString, addETDays } = require('../utils/datetime-et');

function makeScheduledDb(upcomingRows = []) {
  const chain = {
    where: jest.fn(() => chain),
    whereNotIn: jest.fn(() => chain),
    select: jest.fn(() => Promise.resolve(upcomingRows)),
  };
  return jest.fn(() => chain);
}

describe('loadEmailDraftParity', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    smsLabelFacts.readLastVisitLabelFacts.mockResolvedValue(null);
    smsStaffFacts.loadPrepGuideFacts.mockResolvedValue({ sections: [] });
    knowledgeBridge.searchCustomerSafeKnowledge.mockResolvedValue({ items: [], block: '' });
    textOfferTimes.resolveTextOfferPin.mockResolvedValue({ lat: 27.4989, lng: -82.5748, source: 'customer' });
    booking.availabilityForPin.mockResolvedValue({
      days: [
        {
          date: '2026-12-01',
          slots: [
            { startTime24: '09:00', start_label: '9:00 AM', end_label: '10:00 AM' },
            { startTime24: '09:30', start_label: '9:30 AM', end_label: '10:30 AM' },
            { startTime24: '13:00', start_label: '1:00 PM', end_label: '2:00 PM' },
          ],
        },
        {
          date: '2026-12-02',
          slots: [
            { startTime24: '08:00', start_label: '8:00 AM', end_label: '9:00 AM' },
          ],
        },
      ],
    });
  });

  test('loads applied-product label facts for a matching post-visit rain/pet email and refuses mismatched visit dates', async () => {
    const yesterday = etDateString(addETDays(new Date(), -1));
    smsLabelFacts.readLastVisitLabelFacts.mockResolvedValue({
      serviceDate: yesterday,
      unverifiedCount: 0,
      products: [{ displayName: 'Bifenthrin', family: 'pest', reiHours: 2, rainfastMinutes: 60 }],
    });
    const dbConn = makeScheduledDb([]);

    const out = await loadEmailDraftParity({
      email: {
        subject: 'Quick question about the spray',
        body_text: 'Will the rain wash off the spray and when can our dogs go back outside?',
      },
      customer: { id: 'cust-1', city: 'Bradenton' },
      db: dbConn,
    });

    expect(smsLabelFacts.readLastVisitLabelFacts).toHaveBeenCalledWith(expect.objectContaining({
      customerId: 'cust-1',
      conn: dbConn,
      inbound: expect.stringContaining('wash off the spray'),
    }));
    expect(out.block).toContain(`LABEL FACTS (from the labels of products applied at the last visit on ${yesterday}):`);
    expect(out.labelFactsSection).toContain(`LABEL FACTS (from the labels of products applied at the last visit on ${yesterday}):`);

    // A mismatched visit date ("last month") is refused by labelFactsForInbound
    const outOther = await loadEmailDraftParity({
      email: {
        subject: 'Spray from last month',
        body_text: 'From our visit last month, will rain wash off the spray for our dogs?',
      },
      customer: { id: 'cust-1', city: 'Bradenton' },
      db: dbConn,
    });
    expect(outOther.labelFactsSection).toBe('');
    expect(outOther.block).not.toContain('LABEL FACTS');
  });

  test('loads family-scoped prep guide, 2-hour arrival open times, and local knowledge for matching intents', async () => {
    smsStaffFacts.loadPrepGuideFacts.mockResolvedValue({
      key: 'prep.interior_pest',
      label: 'Interior Pest Treatment',
      sections: [{ heading: 'Before we arrive', sentences: ['Unlock side gates before our arrival window.'] }],
    });
    knowledgeBridge.searchCustomerSafeKnowledge.mockResolvedValue({
      items: [{ source: 'species', sourceId: 'ghost-ant', title: 'Ghost Ant', text: 'Tiny indoor foraging ants.' }],
      block: 'CUSTOMER-SAFE LOCAL KNOWLEDGE:\n- [species] Ghost Ant: Tiny indoor foraging ants.',
    });

    const dbConn = makeScheduledDb([{ service_type: 'Pest Control' }]);
    const out = await loadEmailDraftParity({
      email: {
        subject: 'Prep and rescheduling our pest control visit for ghost ants',
        body_text: 'Can we reschedule our pest control visit? Also what prep do we need before the tech comes?',
      },
      customer: { id: 'cust-1', city: 'Bradenton', latitude: 27.4989, longitude: -82.5748 },
      db: dbConn,
    });

    // Verifies named service family is passed to loadPrepGuideFacts
    expect(smsStaffFacts.loadPrepGuideFacts).toHaveBeenCalledWith('cust-1', null, {
      db: dbConn,
      family: 'interior_pest',
    });
    // Verifies eligibility-checked pin + serviceKey + verifiedOnly + zero paid lookups
    expect(textOfferTimes.resolveTextOfferPin).toHaveBeenCalledWith({ customerId: 'cust-1' });
    expect(booking.availabilityForPin).toHaveBeenCalledWith({
      lat: 27.4989,
      lng: -82.5748,
      serviceKey: 'pest_control',
      paidLookups: false,
      verifiedOnly: true,
    });

    expect(out.block).toContain('PREP GUIDE (Interior Pest Treatment');
    expect(out.block).toContain('Unlock side gates before our arrival window.');
    expect(out.block).toContain('OPEN APPOINTMENT TIMES');
    // Canonical 2-hour arrival windows (09:00 -> 9:00 AM - 11:00 AM, skipping overlapping 09:30)
    expect(out.block).toContain('Tuesday, Dec 1 (9:00 AM - 11:00 AM arrival window)');
    expect(out.block).toContain('Tuesday, Dec 1 (1:00 PM - 3:00 PM arrival window)');
    expect(out.block).toContain('Wednesday, Dec 2 (8:00 AM - 10:00 AM arrival window)');
    expect(out.block).not.toContain('9:00 AM - 10:00 AM');
    expect(out.block).not.toContain('9:30 AM');
    expect(out.block).toContain('Ghost Ant: Tiny indoor foraging ants.');
  });

  test('resolves open times from the customer single upcoming funnel visit when email does not name the service', async () => {
    const dbConn = makeScheduledDb([{ service_type: 'Lawn Care' }]);
    const out = await loadEmailDraftParity({
      email: { subject: 'Reschedule', body_text: 'Can we move our appointment to next week?' },
      customer: { id: 'cust-2', latitude: null, longitude: null },
      db: dbConn,
    });
    expect(booking.availabilityForPin).toHaveBeenCalledWith(expect.objectContaining({ serviceKey: 'lawn_care' }));
    expect(out.block).toContain('OPEN APPOINTMENT TIMES');
  });

  test('withholds open times when service is unclear, multi-service, specialty, or customer pin is ineligible/held', async () => {
    // 1. Ambiguous (no named service + no upcoming visits)
    const outUnclear = await loadEmailDraftParity({
      email: { subject: 'Availability', body_text: 'What open times do you have next week?' },
      customer: { id: 'cust-3' },
      db: makeScheduledDb([]),
    });
    expect(booking.availabilityForPin).not.toHaveBeenCalled();
    expect(outUnclear.block).toBe('');

    // 2. Specialty non-funnel service (bed bug heat treatment)
    const outSpecialty = await loadEmailDraftParity({
      email: { subject: 'Schedule', body_text: 'When can you schedule our bed bug heat treatment?' },
      customer: { id: 'cust-3' },
      db: makeScheduledDb([]),
    });
    expect(booking.availabilityForPin).not.toHaveBeenCalled();
    expect(outSpecialty.block).toBe('');

    // 3. Property hold / unbookable customer (resolveTextOfferPin returns null)
    textOfferTimes.resolveTextOfferPin.mockResolvedValueOnce(null);
    const outHeld = await loadEmailDraftParity({
      email: { subject: 'Reschedule pest control', body_text: 'Can we move our pest control visit?' },
      customer: { id: 'cust-held', latitude: null, longitude: null, city: 'Bradenton' },
      db: makeScheduledDb([]),
    });
    expect(booking.availabilityForPin).not.toHaveBeenCalled();
    expect(outHeld.block).toBe('');
  });

  test('withholds prep guide when email names two conflicting service families', async () => {
    const out = await loadEmailDraftParity({
      email: { subject: 'Prep question', body_text: 'How do we prepare for our lawn treatment and pest control visit?' },
      customer: { id: 'cust-4' },
      db: makeScheduledDb([]),
    });
    expect(smsStaffFacts.loadPrepGuideFacts).not.toHaveBeenCalled();
    expect(out.block).toBe('');
  });

  test('skips label, prep, and open-times loaders for plain billing emails (zero unnecessary DB work)', async () => {
    const out = await loadEmailDraftParity({
      email: { subject: 'Invoice question', body_text: 'Can you resend my receipt for October?' },
      customer: { id: 'cust-1', latitude: 27.5, longitude: -82.5 },
      db: makeScheduledDb([]),
    });
    expect(smsLabelFacts.readLastVisitLabelFacts).not.toHaveBeenCalled();
    expect(smsStaffFacts.loadPrepGuideFacts).not.toHaveBeenCalled();
    expect(booking.availabilityForPin).not.toHaveBeenCalled();
    expect(out).toEqual({ block: '', labelFactsSection: '' });
  });

  test('fails soft to empty when downstream loaders reject', async () => {
    smsLabelFacts.readLastVisitLabelFacts.mockRejectedValue(new Error('db timeout'));
    smsStaffFacts.loadPrepGuideFacts.mockRejectedValue(new Error('db timeout'));
    booking.availabilityForPin.mockRejectedValue(new Error('occupancy down'));
    knowledgeBridge.searchCustomerSafeKnowledge.mockRejectedValue(new Error('fts down'));

    const out = await loadEmailDraftParity({
      email: { subject: 'Rain and reschedule prep', body_text: 'When can you reschedule our pest control visit, what prep is needed, and is it safe in rain?' },
      customer: { id: 'cust-1', latitude: 27.5, longitude: -82.5 },
      db: makeScheduledDb([]),
    });
    expect(out).toEqual({ block: '', labelFactsSection: '' });
  });
});

describe('verifyEmailReplyClaims with authorized applied-product LABEL FACTS', () => {
  const LABEL_SECTION = [
    'LABEL FACTS (from the labels of products applied at the last visit on 2026-11-27):',
    '- For the products applied at your Nov 27 visit, the label says to keep people and pets off treated areas for 2 hours.',
    "- For the products applied at your Nov 27 visit, the label says rain won't wash it off after 1 hour.",
  ].join('\n');

  test('accepts an exact verbatim authorized applied-product label sentence', () => {
    const res = verifyEmailReplyClaims({
      text: 'Hi Elena, thanks for checking in. For the products applied at your Nov 27 visit, the label says to keep people and pets off treated areas for 2 hours.',
      labelFactsSection: LABEL_SECTION,
    });
    expect(res.ok).toBe(true);
  });

  test('hard-refuses paraphrased or invented re-entry timing even when labelFactsSection is present', () => {
    const res = verifyEmailReplyClaims({
      text: 'Hi Elena, your dog can safely go outside after 30 minutes once it dries.',
      labelFactsSection: LABEL_SECTION,
    });
    expect(res.ok).toBe(false);
    expect(res.violations).toContain('customer_copy_compliance');
  });

  test('keeps default refusal unchanged when labelFactsSection is absent', () => {
    const res = verifyEmailReplyClaims({
      text: 'Hi Elena, For the products applied at your Nov 27 visit, the label says to keep people and pets off treated areas for 2 hours.',
    });
    expect(res.ok).toBe(false);
    expect(res.violations).toContain('customer_copy_compliance');
  });
});
