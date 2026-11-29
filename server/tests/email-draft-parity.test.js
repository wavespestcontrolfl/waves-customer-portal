'use strict';

/**
 * Unified Email Draft Parity Facts + Label-Sentence Verifier Contract.
 * Proves:
 *  - Applied-product LABEL FACTS load on rain/pet/dry questions and wire into
 *    verifyEmailReplyClaims so exact verbatim authorized label sentences pass
 *    while paraphrased/ungrounded timing claims are hard-refused
 *  - Booked-visit PREP GUIDE loads on prep questions via sms-staff-facts
 *  - Read-only OPEN APPOINTMENT TIMES load on scheduling questions with
 *    paidLookups:false, verifiedOnly:true, mintSignedOffers:false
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
jest.mock('../config/feature-gates', () => ({
  ...jest.requireActual('../config/feature-gates'),
  isEnabled: jest.fn(() => true),
}));
jest.mock('../routes/booking', () => ({
  _internals: {
    loadBookingConfig: jest.fn(),
    resolveBookingCoords: jest.fn(),
    buildBookingAvailability: jest.fn(),
  },
}));

const smsLabelFacts = require('../services/sms-label-facts');
const smsStaffFacts = require('../services/sms-staff-facts');
const knowledgeBridge = require('../services/customer-knowledge-bridge');
const booking = require('../routes/booking')._internals;
const { loadEmailDraftParity } = require('../services/email/email-draft-parity');
const { verifyEmailReplyClaims } = require('../services/email/email-reply-claims-verifier');

describe('loadEmailDraftParity', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    smsLabelFacts.readLastVisitLabelFacts.mockResolvedValue(null);
    smsStaffFacts.loadPrepGuideFacts.mockResolvedValue({ sections: [] });
    knowledgeBridge.searchCustomerSafeKnowledge.mockResolvedValue({ items: [], block: '' });
    booking.loadBookingConfig.mockResolvedValue({ advance_days_min: 1, advance_days_max: 14, slot_duration_minutes: 60 });
    booking.buildBookingAvailability.mockResolvedValue({
      slots: [
        { date: '2026-12-01', start_label: '9:00 AM', end_label: '10:00 AM' },
        { date: '2026-12-02', start_label: '1:00 PM', end_label: '2:00 PM' },
      ],
    });
  });

  test('loads label facts, prep guide, read-only open times, and local knowledge for matching intents', async () => {
    smsLabelFacts.readLastVisitLabelFacts.mockResolvedValue({
      serviceDate: '2026-11-27',
      unverifiedCount: 0,
      products: [{ displayName: 'Bifenthrin', family: 'pest', reiHours: 2, rainfastMinutes: 60 }],
    });
    smsStaffFacts.loadPrepGuideFacts.mockResolvedValue({
      key: 'prep.pest_control',
      label: 'General Pest Prep',
      sections: [{ heading: 'Before we arrive', sentences: ['Unlock side gates before our arrival window.'] }],
    });
    knowledgeBridge.searchCustomerSafeKnowledge.mockResolvedValue({
      items: [{ source: 'species', sourceId: 'ghost-ant', title: 'Ghost Ant', text: 'Tiny indoor foraging ants.' }],
      block: 'CUSTOMER-SAFE LOCAL KNOWLEDGE:\n- [species] Ghost Ant: Tiny indoor foraging ants.',
    });

    const out = await loadEmailDraftParity({
      email: {
        subject: 'Question about rain, prep, and rescheduling for ghost ants',
        body_text: 'Can we reschedule our visit? Also what prep do we need before the tech comes, and will rain wash off the spray for our dogs?',
      },
      customer: { id: 'cust-1', city: 'Bradenton', latitude: 27.4989, longitude: -82.5748 },
      db: jest.fn(),
    });

    expect(out.block).toContain('LABEL FACTS (from the labels of products applied at the last visit on 2026-11-27):');
    expect(out.labelFactsSection).toContain('LABEL FACTS (from the labels of products applied at the last visit on 2026-11-27):');
    expect(out.block).toContain('PREP GUIDE (General Pest Prep');
    expect(out.block).toContain('Unlock side gates before our arrival window.');
    expect(out.block).toContain('OPEN APPOINTMENT TIMES');
    expect(out.block).toContain('Tuesday, Dec 1 (9:00 AM - 10:00 AM)');
    expect(out.block).toContain('Ghost Ant: Tiny indoor foraging ants.');
    expect(booking.buildBookingAvailability).toHaveBeenCalledWith(expect.objectContaining({
      paidLookups: false,
      verifiedOnly: true,
      mintSignedOffers: false,
    }));
  });

  test('skips label, prep, and open-times loaders for plain billing emails (zero unnecessary DB work)', async () => {
    const out = await loadEmailDraftParity({
      email: { subject: 'Invoice question', body_text: 'Can you resend my receipt for October?' },
      customer: { id: 'cust-1', latitude: 27.5, longitude: -82.5 },
      db: jest.fn(),
    });
    expect(smsLabelFacts.readLastVisitLabelFacts).not.toHaveBeenCalled();
    expect(smsStaffFacts.loadPrepGuideFacts).not.toHaveBeenCalled();
    expect(booking.buildBookingAvailability).not.toHaveBeenCalled();
    expect(out).toEqual({ block: '', labelFactsSection: '' });
  });

  test('fails soft to empty when downstream loaders reject', async () => {
    smsLabelFacts.readLastVisitLabelFacts.mockRejectedValue(new Error('db timeout'));
    smsStaffFacts.loadPrepGuideFacts.mockRejectedValue(new Error('db timeout'));
    booking.buildBookingAvailability.mockRejectedValue(new Error('occupancy down'));
    knowledgeBridge.searchCustomerSafeKnowledge.mockRejectedValue(new Error('fts down'));

    const out = await loadEmailDraftParity({
      email: { subject: 'Rain and reschedule prep', body_text: 'When can you reschedule, what prep is needed, and is it safe in rain?' },
      customer: { id: 'cust-1', latitude: 27.5, longitude: -82.5 },
      db: jest.fn(),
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
