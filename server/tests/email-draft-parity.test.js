'use strict';

/**
 * Unified Email Draft Parity Facts + Label-Sentence Verifier Contract.
 * Proves:
 *  - Applied-product LABEL FACTS call readLastVisitLabelFacts with its options object
 *    ({ customerId, conn, inbound }) and scope against dated thread messages via
 *    labelFactsForInbound (withholding when a prior thread message discusses another visit)
 *  - Quoted history is stripped via stripQuotedAndSignature and HTML-only emails are
 *    decoded via emailPlainText before intent matching
 *  - Booked/last-visit PREP GUIDE passes latest completed service day records AND named
 *    service family to loadPrepGuideFacts (withholding when two conflicting families are named)
 *  - Read-only OPEN APPOINTMENT TIMES use bookableOfferCustomer + stored/staff-reviewed
 *    pin ONLY (zero paid Google geocoding), fall back to upcoming visits ONLY for
 *    existing-visit reschedule requests (never new unmapped requests like mosquito fogging),
 *    call availabilityForPin with paidLookups:false + verifiedOnly:true, and format
 *    canonical 2-hour arrival windows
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
jest.mock('../services/customer-geocode-review', () => ({
  reviewedServiceLocation: jest.fn(),
}));
jest.mock('../config/feature-gates', () => ({
  ...jest.requireActual('../config/feature-gates'),
  isEnabled: jest.fn(() => true),
}));
jest.mock('../routes/booking', () => ({
  _internals: {
    bookableOfferCustomer: jest.fn(),
    storedBookingPin: jest.fn((c) => {
      const pair = [c?.latitude, c?.longitude];
      if (pair.some((v) => v == null || String(v).trim() === '' || !Number.isFinite(Number(v)) || Number(v) === 0)) return null;
      return { lat: Number(pair[0]), lng: Number(pair[1]) };
    }),
    availabilityForPin: jest.fn(),
  },
}));

const smsLabelFacts = require('../services/sms-label-facts');
const smsStaffFacts = require('../services/sms-staff-facts');
const knowledgeBridge = require('../services/customer-knowledge-bridge');
const geocodeReview = require('../services/customer-geocode-review');
const booking = require('../routes/booking')._internals;
const { loadEmailDraftParity } = require('../services/email/email-draft-parity');
const { verifyEmailReplyClaims } = require('../services/email/email-reply-claims-verifier');
const { etDateString, addETDays } = require('../utils/datetime-et');

function makeParityDb({ upcomingRows = [], completedRows = [] } = {}) {
  const makeChain = (rows) => {
    const chain = {
      where: jest.fn(() => chain),
      whereNotIn: jest.fn(() => chain),
      whereRaw: jest.fn(() => chain),
      orderBy: jest.fn(() => chain),
      limit: jest.fn(() => chain),
      select: jest.fn(() => Promise.resolve(rows)),
    };
    return chain;
  };
  return jest.fn((table) => {
    if (table === 'service_records') return makeChain(completedRows);
    return makeChain(upcomingRows);
  });
}

describe('loadEmailDraftParity', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    smsLabelFacts.readLastVisitLabelFacts.mockResolvedValue(null);
    smsStaffFacts.loadPrepGuideFacts.mockResolvedValue({ sections: [] });
    knowledgeBridge.searchCustomerSafeKnowledge.mockResolvedValue({ items: [], block: '' });
    geocodeReview.reviewedServiceLocation.mockResolvedValue(null);
    booking.bookableOfferCustomer.mockResolvedValue({
      id: 'cust-1',
      latitude: 27.4989,
      longitude: -82.5748,
      city: 'Bradenton',
    });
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

  test('loads applied-product label facts and withholds when prior thread discusses an earlier visit', async () => {
    const yesterday = etDateString(addETDays(new Date(), -1));
    smsLabelFacts.readLastVisitLabelFacts.mockResolvedValue({
      serviceDate: yesterday,
      unverifiedCount: 0,
      products: [{ displayName: 'Bifenthrin', family: 'pest', reiHours: 2, rainfastMinutes: 60 }],
    });
    const dbConn = makeParityDb();

    const out = await loadEmailDraftParity({
      email: {
        subject: 'Quick question about the spray',
        body_text: 'Will the rain wash off the spray and when can our dogs go back outside?',
        received_at: new Date().toISOString(),
      },
      customer: { id: 'cust-1', city: 'Bradenton' },
      db: dbConn,
    });

    expect(smsLabelFacts.readLastVisitLabelFacts).toHaveBeenCalledWith(expect.objectContaining({
      customerId: 'cust-1',
      conn: dbConn,
      inbound: [expect.stringContaining('wash off the spray')],
    }));
    expect(out.block).toContain(`LABEL FACTS (from the labels of products applied at the last visit on ${yesterday}):`);
    expect(out.labelFactsSection).toContain(`LABEL FACTS (from the labels of products applied at the last visit on ${yesterday}):`);

    // Short follow-up in a thread discussing an earlier treatment (e.g. Oct 10) -> withheld!
    const outThreadOtherVisit = await loadEmailDraftParity({
      email: {
        subject: 'Re: Oct 10 treatment',
        body_text: 'Can my dog go outside?',
        received_at: new Date().toISOString(),
      },
      customer: { id: 'cust-1', city: 'Bradenton' },
      threadMessages: [
        {
          direction: 'inbound',
          at: '2026-10-11T14:00:00Z',
          subject: 'Oct 10 treatment',
          text: 'Thanks for the Oct 10 lawn treatment!',
          currentInbound: false,
        },
      ],
      db: dbConn,
    });
    expect(outThreadOtherVisit.labelFactsSection).toBe('');
    expect(outThreadOtherVisit.block).not.toContain('LABEL FACTS');

    // Relative word ("today's spray") anchored to email.received_at (2 days ago) refuses yesterday's visit!
    const twoDaysAgo = addETDays(new Date(), -2);
    const outStaleRelative = await loadEmailDraftParity({
      email: {
        subject: "Question about today's spray",
        body_text: "Will rain wash off today's spray for our dogs?",
        received_at: twoDaysAgo.toISOString(),
      },
      customer: { id: 'cust-1', city: 'Bradenton' },
      db: dbConn,
    });
    expect(outStaleRelative.labelFactsSection).toBe('');
    expect(outStaleRelative.block).not.toContain('LABEL FACTS');
  });

  test('distinguishes past-visit prep guide (source: last) from a confirmed upcoming booking', async () => {
    smsStaffFacts.loadPrepGuideFacts.mockResolvedValueOnce({
      source: 'last',
      key: 'prep.interior_pest',
      label: 'Interior Pest Treatment',
      sections: [{ heading: 'Before we arrive', sentences: ['Unlock side gates before our arrival window.'] }],
    });
    const out = await loadEmailDraftParity({
      email: { subject: 'Prep instructions', body_text: 'What prep is normally needed before a pest control visit?' },
      customer: { id: 'cust-1' },
      db: makeParityDb({ completedRows: [{ id: 'sr-1', scheduled_service_id: 'ss-1', service_type: 'Pest Control', service_date: '2026-11-20' }] }),
    });
    expect(out.block).toContain('NOT a confirmed upcoming booking');
    expect(out.block).not.toContain('for this booked visit');
  });

  test('an account with several homes gets no open times: they are worked out for one address', async () => {
    const args = { email: { subject: 'Reschedule', body_text: 'Can we reschedule our pest control visit?' }, customer: { id: 'cust-1' }, db: makeParityDb({ upcomingRows: [{ service_type: 'Pest Control' }] }) };
    expect((await loadEmailDraftParity(args)).block).toContain('OPEN APPOINTMENT TIMES');
    expect((await loadEmailDraftParity({ ...args, severalHomes: true })).block).not.toContain('OPEN APPOINTMENT TIMES');
  });

  test('loads family-scoped prep guide with completed last-visit records, 2-hour arrival open times, and local knowledge', async () => {
    const completedRows = [
      { id: 'sr-1', scheduled_service_id: 'ss-1', service_type: 'Pest Control', service_date: '2026-11-20' },
      { id: 'sr-0', scheduled_service_id: 'ss-0', service_type: 'Lawn Care', service_date: '2026-10-15' },
    ];
    smsStaffFacts.loadPrepGuideFacts.mockResolvedValue({
      key: 'prep.interior_pest',
      label: 'Interior Pest Treatment',
      sections: [{ heading: 'Before we arrive', sentences: ['Unlock side gates before our arrival window.'] }],
    });
    knowledgeBridge.searchCustomerSafeKnowledge.mockResolvedValue({
      items: [{ source: 'species', sourceId: 'ghost-ant', title: 'Ghost Ant', text: 'Tiny indoor foraging ants.' }],
      block: 'CUSTOMER-SAFE LOCAL KNOWLEDGE:\n- [species] Ghost Ant: Tiny indoor foraging ants.',
    });

    const dbConn = makeParityDb({ upcomingRows: [{ service_type: 'Pest Control' }], completedRows });
    const out = await loadEmailDraftParity({
      email: {
        subject: 'Prep and rescheduling our pest control visit for ghost ants',
        body_text: 'Can we reschedule our pest control visit? Also what prep do we need before the tech comes?',
      },
      customer: { id: 'cust-1', city: 'Bradenton', latitude: 27.4989, longitude: -82.5748 },
      db: dbConn,
    });

    // Latest completed service day records (only 2026-11-20) passed alongside family
    expect(smsStaffFacts.loadPrepGuideFacts).toHaveBeenCalledWith(
      'cust-1',
      [completedRows[0]],
      { db: dbConn, family: 'interior_pest' },
    );
    expect(booking.bookableOfferCustomer).toHaveBeenCalledWith('cust-1');
    expect(booking.availabilityForPin).toHaveBeenCalledWith({
      lat: 27.4989,
      lng: -82.5748,
      serviceKey: 'pest_control',
      paidLookups: false,
      verifiedOnly: true,
    });

    expect(out.block).toContain('PREP GUIDE (Interior Pest Treatment');
    expect(out.block).toContain('Unlock side gates before our arrival window.');
    expect(out.block).toContain('OPEN APPOINTMENT TIMES for pest control only');
    expect(out.block).toContain('Tuesday, Dec 1 (9:00 AM - 11:00 AM arrival window)');
    expect(out.block).toContain('Tuesday, Dec 1 (1:00 PM - 3:00 PM arrival window)');
    expect(out.block).toContain('Wednesday, Dec 2 (8:00 AM - 10:00 AM arrival window)');
    expect(out.block).not.toContain('9:00 AM - 10:00 AM');
    expect(out.block).not.toContain('9:30 AM');
    expect(out.block).toContain('Ghost Ant: Tiny indoor foraging ants.');
  });

  test('strips quoted history before intent detection and decodes HTML-only emails', async () => {
    const dbConn = makeParityDb({ upcomingRows: [{ service_type: 'Pest Control' }] });
    // Quoted old scheduling email under a plain billing question must NOT trigger availability!
    const outQuoted = await loadEmailDraftParity({
      email: {
        subject: 'Re: Rescheduling our pest control visit',
        body_text: 'Thanks, can you resend my receipt for October?\n\nOn Mon, Nov 23, 2026 at 10:00 AM wrote:\n> Can we reschedule our pest control visit?',
      },
      customer: { id: 'cust-1' },
      threadMessages: [{ subject: 'Rescheduling our pest control visit', text: 'Can we reschedule our pest control visit?', currentInbound: false }],
      db: dbConn,
    });
    expect(booking.availabilityForPin).not.toHaveBeenCalled();
    expect(outQuoted.block).toBe('');

    // HTML-only email (empty body_text) still resolves scheduling intent via emailPlainText
    const outHtml = await loadEmailDraftParity({
      email: {
        subject: 'Pest control',
        body_text: '',
        body_html: '<div><p>Can we reschedule our pest control visit to next week?</p></div>',
        snippet: 'Can we...',
      },
      customer: { id: 'cust-1' },
      db: dbConn,
    });
    expect(booking.availabilityForPin).toHaveBeenCalledWith(expect.objectContaining({ serviceKey: 'pest_control' }));
    expect(outHtml.block).toContain('OPEN APPOINTMENT TIMES');
  });

  test('uses upcoming appointments ONLY for existing-visit reschedule requests (not new unmapped services)', async () => {
    const dbConn = makeParityDb({ upcomingRows: [{ service_type: 'Lawn Care' }] });

    // Reschedule existing visit -> uses customer's single upcoming Lawn Care visit
    const outMove = await loadEmailDraftParity({
      email: { subject: 'Reschedule', body_text: 'Can we move our appointment to next week?' },
      customer: { id: 'cust-2' },
      db: dbConn,
    });
    expect(booking.availabilityForPin).toHaveBeenCalledWith(expect.objectContaining({ serviceKey: 'lawn_care' }));
    expect(outMove.block).toContain('OPEN APPOINTMENT TIMES');

    booking.availabilityForPin.mockClear();

    // New request for unmapped service ("mosquito fogging") must NOT borrow the upcoming Lawn Care visit!
    const outNewUnmapped = await loadEmailDraftParity({
      email: { subject: 'Mosquito fogging', body_text: 'Can I schedule mosquito fogging next week?' },
      customer: { id: 'cust-2' },
      db: dbConn,
    });
    expect(booking.availabilityForPin).not.toHaveBeenCalled();
    expect(outNewUnmapped.block).toBe('');
  });

  test('withholds open times on cache miss / address hold without paid geocoding, and uses staff-reviewed pin when present', async () => {
    // No stored pin AND no staff-reviewed pin -> withheld (zero paid geocoding!)
    booking.bookableOfferCustomer.mockResolvedValueOnce({
      id: 'cust-nopin',
      latitude: null,
      longitude: null,
      address_line1: '123 Main St',
      city: 'Bradenton',
    });
    geocodeReview.reviewedServiceLocation.mockResolvedValueOnce(null);
    const outMiss = await loadEmailDraftParity({
      email: { subject: 'Reschedule pest control', body_text: 'Can we move our pest control visit?' },
      customer: { id: 'cust-nopin' },
      db: makeParityDb(),
    });
    expect(booking.availabilityForPin).not.toHaveBeenCalled();
    expect(outMiss.block).toBe('');

    // Staff-reviewed DB pin present ($0 API) -> used cleanly!
    booking.bookableOfferCustomer.mockResolvedValueOnce({
      id: 'cust-reviewed',
      latitude: null,
      longitude: null,
      address_line1: '123 Main St',
      city: 'Bradenton',
    });
    geocodeReview.reviewedServiceLocation.mockResolvedValueOnce({ location: { lat: 27.3364, lng: -82.5307 } });
    const outReviewed = await loadEmailDraftParity({
      email: { subject: 'Reschedule pest control', body_text: 'Can we move our pest control visit?' },
      customer: { id: 'cust-reviewed' },
      db: makeParityDb(),
    });
    expect(booking.availabilityForPin).toHaveBeenCalledWith(expect.objectContaining({ lat: 27.3364, lng: -82.5307, serviceKey: 'pest_control' }));
    expect(outReviewed.block).toContain('OPEN APPOINTMENT TIMES');
  });

  test('withholds prep guide when email names two conflicting service families', async () => {
    const out = await loadEmailDraftParity({
      email: { subject: 'Prep question', body_text: 'How do we prepare for our lawn treatment and pest control visit?' },
      customer: { id: 'cust-4' },
      db: makeParityDb(),
    });
    expect(smsStaffFacts.loadPrepGuideFacts).not.toHaveBeenCalled();
    expect(out.block).toBe('');
  });

  test('fails soft to empty when downstream loaders reject', async () => {
    smsLabelFacts.readLastVisitLabelFacts.mockRejectedValue(new Error('db timeout'));
    smsStaffFacts.loadPrepGuideFacts.mockRejectedValue(new Error('db timeout'));
    booking.availabilityForPin.mockRejectedValue(new Error('occupancy down'));
    knowledgeBridge.searchCustomerSafeKnowledge.mockRejectedValue(new Error('fts down'));

    const out = await loadEmailDraftParity({
      email: { subject: 'Rain and reschedule prep', body_text: 'When can you reschedule our pest control visit, what prep is needed, and is it safe in rain?' },
      customer: { id: 'cust-1', latitude: 27.5, longitude: -82.5 },
      db: makeParityDb(),
    });
    expect(out).toEqual({ block: '', labelFactsSection: '', inboundText: expect.any(String) });
  });
});

describe('verifyEmailReplyClaims with authorized applied-product LABEL FACTS', () => {
  const LABEL_SECTION = [
    'LABEL FACTS (from the labels of products applied at the last visit on 2026-11-27):',
    '- For the products applied at your Nov 27 visit, the label says to keep people and pets off treated areas for 2 hours.',
    "- For the products applied at your Nov 27 visit, the label says rain won't wash it off after 1 hour.",
  ].join('\n');

  test('accepts an exact verbatim authorized applied-product label sentence matching the asked kind', () => {
    const res = verifyEmailReplyClaims({
      text: 'Hi Elena,\n\nFor the products applied at your Nov 27 visit, the label says to keep people and pets off treated areas for 2 hours.',
      labelFactsSection: LABEL_SECTION,
      inboundText: 'When can our dogs go back outside?',
    });
    expect(res.ok).toBe(true);
  });

  test('refuses a copied rainfast sentence when the customer asked about pet re-entry', () => {
    const res = verifyEmailReplyClaims({
      text: "Hi Elena,\n\nFor the products applied at your Nov 27 visit, the label says rain won't wash it off after 1 hour.",
      labelFactsSection: LABEL_SECTION,
      inboundText: 'When can our dogs go back outside?',
    });
    expect(res.ok).toBe(false);
    expect(res.violations).toContain('customer_copy_compliance');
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
