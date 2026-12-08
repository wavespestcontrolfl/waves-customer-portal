'use strict';

jest.mock('../services/sms-shadow-drafter', () => ({
  hasBannedCustomerCopy: jest.fn(() => false),
}));
jest.mock('../services/sms-label-facts', () => {
  const actual = jest.requireActual('../services/sms-label-facts');
  return { ...actual, askedLabelKinds: jest.fn(() => []) };
});

const reserviceScheduler = require('../services/reservice-scheduler');
const { buildSuggestedActions } = require('../services/sms-rich-actions');
const { draftRichSmsReply } = require('../services/sms-rich-drafter');

function customerCtx(overrides = {}) {
  return {
    blocked: false,
    ambiguousSharedPhone: false,
    identity: { status: 'customer', customerId: 'c1', phoneRole: 'account_holder', sharedCount: 1 },
    activeLine: { number: '+19412975749', label: 'Main', brand: 'Waves' },
    inboundText: 'Can I reschedule Tuesday and pay my balance?',
    fullInboundTexts: ['Can I reschedule Tuesday and pay my balance?'],
    factsBlock: 'ET CALENDAR: Today Mon Dec 7',
    ownerContext: ['Open balance: $130.00.'],
    estimates: [],
    paymentSentences: [{ kind: 'balance', text: 'Your account balance is $130.00.' }],
    labelFactsText: '',
    hasUpcomingVisit: true,
    hasRecentCompletedVisit: true,
    canOfferReservice: true,
    phoneMatchesCustomerPhone: true,
    multiPropertyServiceContact: false,
    primaryLeadId: null,
    sourcesUsed: ['sms', 'appointments', 'billing'],
    ...overrides,
  };
}

function leadCtx(overrides = {}) {
  return {
    blocked: false,
    ambiguousSharedPhone: false,
    identity: { status: 'lead', customerId: null, phoneRole: null, sharedCount: 0 },
    activeLine: { number: '+19414910407', label: 'GBP — Sarasota', brand: 'Waves' },
    inboundText: 'We just moved to Sarasota and have ants in the kitchen.',
    fullInboundTexts: ['We just moved to Sarasota and have ants in the kitchen.'],
    factsBlock: 'ET CALENDAR: Today Mon Dec 7',
    ownerContext: ['Line: GBP — Sarasota'],
    estimates: [],
    paymentSentences: [],
    labelFactsText: '',
    hasUpcomingVisit: false,
    hasRecentCompletedVisit: false,
    canOfferReservice: false,
    phoneMatchesCustomerPhone: false,
    multiPropertyServiceContact: false,
    primaryLeadId: 'lead-1',
    sourcesUsed: ['sms', 'leads'],
    ...overrides,
  };
}

describe('sms-rich-actions', () => {
  let savedConsultationGate;
  let spyReserviceEnabled;

  beforeEach(() => {
    savedConsultationGate = process.env.GATE_LEAD_INSPECTION_LINK;
    delete process.env.GATE_LEAD_INSPECTION_LINK;
    spyReserviceEnabled = jest.spyOn(reserviceScheduler, 'reserviceSelfServeEnabled').mockReturnValue(true);
  });

  afterEach(() => {
    if (savedConsultationGate === undefined) delete process.env.GATE_LEAD_INSPECTION_LINK;
    else process.env.GATE_LEAD_INSPECTION_LINK = savedConsultationGate;
    spyReserviceEnabled.mockRestore();
  });

  test('computes customer pay_balance, reschedule, re-service, and verified open estimate link chips deterministically', () => {
    const actions = buildSuggestedActions(customerCtx({
      estimates: [{ id: 'e-open', slug: 'EST-2026-9010', status: 'sent', priceAllowed: true, onetimeTotal: 185, services: ['Pest Control'] }],
    }));
    expect(actions.map((a) => a.kind)).toEqual([
      'insert_estimate_link',
      'insert_pay_link',
      'insert_reschedule_link',
      'insert_reservice_link',
    ]);
    expect(actions[0]).toMatchObject({ type: 'composer_link', linkKind: 'estimate', estimateId: 'e-open' });
    expect(actions[1]).toMatchObject({ type: 'composer_link', linkKind: 'pay_balance' });
    expect(actions[2]).toMatchObject({ type: 'composer_link', linkKind: 'reschedule' });
    expect(actions[3]).toMatchObject({ type: 'composer_link', linkKind: 'reservice' });
  });

  test('suppresses pay link on billing_dispute, suppresses all customer phone-bound links for service contacts & secondary phones, and enforces re-service eligibility + gate', () => {
    // Billing dispute MUST suppress pay link while preserving reschedule/re-service
    const dispute = buildSuggestedActions(customerCtx(), { sensitiveHold: true, holdCategory: 'billing_dispute' });
    expect(dispute.map((a) => a.kind)).not.toContain('insert_pay_link');
    expect(dispute.map((a) => a.kind)).toContain('insert_reschedule_link');

    // Single-property service contact MUST suppress pay, reschedule, re-service, and estimate link chips
    // (all customer link endpoints authorize against customers.phone only)
    const serviceContact = buildSuggestedActions(customerCtx({
      identity: { status: 'customer', customerId: 'c1', phoneRole: 'service_contact', sharedCount: 1 },
      phoneMatchesCustomerPhone: false,
      estimates: [{ id: 'e-open', slug: 'EST-2026-9010', status: 'sent', priceAllowed: true, services: ['Pest Control'] }],
    }));
    expect(serviceContact.map((a) => a.kind)).toEqual(['review_estimate']);

    // Secondary phone (account_holder role but not customers.phone) MUST also suppress phone-bound link chips
    const secondaryPhone = buildSuggestedActions(customerCtx({
      phoneMatchesCustomerPhone: false,
    }));
    expect(secondaryPhone).toEqual([]);

    // One-time completed visit (canOfferReservice=false) MUST NOT offer free re-service chip
    const oneTimeCompleted = buildSuggestedActions(customerCtx({
      hasRecentCompletedVisit: true,
      canOfferReservice: false,
    }));
    expect(oneTimeCompleted.map((a) => a.kind)).not.toContain('insert_reservice_link');

    // GATE_RESERVICE_SELF_SERVE off MUST suppress free re-service chip even if canOfferReservice=true
    spyReserviceEnabled.mockReturnValueOnce(false);
    const gateOff = buildSuggestedActions(customerCtx({ canOfferReservice: true }));
    expect(gateOff.map((a) => a.kind)).not.toContain('insert_reservice_link');

    // Ambiguous shared phone MUST return zero actions
    expect(buildSuggestedActions(customerCtx({ ambiguousSharedPhone: true }))).toEqual([]);
  });

  test('draft estimate emits review_estimate deep link; mismatch or unowned lead estimate swaps link to review_estimate', () => {
    const draftActions = buildSuggestedActions(leadCtx({
      estimates: [{ id: 'e-draft', slug: 'EST-2026-9001', status: 'draft', priceAllowed: false, ownedByPrimaryLead: true, services: ['General Pest Control'] }],
    }), { mismatchWarning: 'Customer asked about mosquito. Quote EST-2026-9001 covers pest only.' });
    expect(draftActions).toEqual([
      expect.objectContaining({
        kind: 'review_estimate',
        type: 'navigate',
        href: '/admin/estimates?estimateId=e-draft',
        label: 'Review EST-2026-9001',
      }),
    ]);

    // Sent estimate with mismatch warning MUST NOT offer insert_estimate_link
    const mismatchOpen = buildSuggestedActions(leadCtx({
      estimates: [{ id: 'e-sent', slug: 'EST-2026-9002', status: 'sent', priceAllowed: true, ownedByPrimaryLead: true, services: ['General Pest Control'] }],
    }), { mismatchWarning: 'Customer asked about mosquito. Quote EST-2026-9002 covers pest only.' });
    expect(mismatchOpen.map((a) => a.kind)).toEqual(['review_estimate']);
    expect(mismatchOpen[0].href).toBe('/admin/estimates?estimateId=e-sent');

    // Sent estimate on lead thread NOT explicitly owned by primaryLeadId MUST NOT offer insert_estimate_link
    const unownedLeadEst = buildSuggestedActions(leadCtx({
      estimates: [{ id: 'e-other', slug: 'EST-2026-9003', status: 'sent', priceAllowed: true, ownedByPrimaryLead: false, services: ['General Pest Control'] }],
    }));
    expect(unownedLeadEst.map((a) => a.kind)).toEqual(['review_estimate']);

    // Explicitly owned open lead estimate emits insert_estimate_link bound to estimateId + leadId
    const ownedLeadEst = buildSuggestedActions(leadCtx({
      estimates: [{ id: 'e-mine', slug: 'EST-2026-9004', status: 'sent', priceAllowed: true, ownedByPrimaryLead: true, services: ['General Pest Control'] }],
    }));
    expect(ownedLeadEst).toEqual([
      { kind: 'insert_estimate_link', type: 'composer_link', linkKind: 'estimate', label: 'Insert EST-2026-9004 link', estimateId: 'e-mine', leadId: 'lead-1' },
    ]);
  });

  test('book_assessment obeys GATE_LEAD_INSPECTION_LINK, owner no-quote-ask ruling, unique open lead, and sensitiveHold', () => {
    // Gate OFF -> never suggested
    expect(buildSuggestedActions(leadCtx())).toEqual([]);

    // Gate ON, lead did NOT ask for quote, unique open lead -> Book Assessment
    process.env.GATE_LEAD_INSPECTION_LINK = 'true';
    expect(buildSuggestedActions(leadCtx())).toEqual([
      { kind: 'book_assessment', type: 'composer_link', linkKind: 'consultation', label: 'Book Assessment', leadId: 'lead-1' },
    ]);

    // Lead asked for a quote/price -> suppressed (owner 2026-12-07 ruling)
    expect(buildSuggestedActions(leadCtx({ fullInboundTexts: ['Can I get a quote for ant control?'] }))).toEqual([]);
    expect(buildSuggestedActions(leadCtx({ fullInboundTexts: ['How much is quarterly pest?'] }))).toEqual([]);

    // Ambiguous/missing open lead (primaryLeadId null) -> suppressed
    expect(buildSuggestedActions(leadCtx({ primaryLeadId: null }))).toEqual([]);

    // Sensitive hold -> suppressed
    expect(buildSuggestedActions(leadCtx(), { sensitiveHold: true, holdCategory: 'legal_threat' })).toEqual([]);

    // Active lead estimate outside 3-row history cap (hasAnyActiveLeadEstimate=true) -> suppressed
    expect(buildSuggestedActions(leadCtx({ estimates: [], hasAnyActiveLeadEstimate: true }))).toEqual([]);
  });

  test('draftRichSmsReply attaches deterministic suggestedActions on both normal drafts and sensitive holds', async () => {
    const holdRes = await draftRichSmsReply(
      customerCtx({ inboundText: 'You double charged my card, unauthorized charge!', fullInboundTexts: ['You double charged my card, unauthorized charge!'] }),
      { dispatchWithFallback: jest.fn() },
    );
    expect(holdRes.sensitiveHold).toBe(true);
    expect(holdRes.suggestedActions.map((a) => a.kind)).not.toContain('insert_pay_link');
    expect(holdRes.suggestedActions.map((a) => a.kind)).toContain('insert_reschedule_link');

    const okRes = await draftRichSmsReply(
      customerCtx(),
      { dispatchWithFallback: jest.fn(async () => ({ ok: true, text: JSON.stringify({ draft: 'Hi, this is Waves. Happy to help with your visit.', extractedServices: [] }) })) },
    );
    expect(okRes.ok).toBe(true);
    expect(okRes.suggestedActions.map((a) => a.kind)).toEqual(['insert_pay_link', 'insert_reschedule_link', 'insert_reservice_link']);

    // Overlapping hold: "dispute the charge" triggers legal_threat category first,
    // yet MUST STILL suppress insert_pay_link independently of first hold category.
    const overlapHold = await draftRichSmsReply(
      customerCtx({ inboundText: 'I am going to dispute the charge with my bank.', fullInboundTexts: ['I am going to dispute the charge with my bank.'] }),
      { dispatchWithFallback: jest.fn() },
    );
    expect(overlapHold.sensitiveHold).toBe(true);
    expect(overlapHold.holdCategory).toBe('legal_threat');
    expect(overlapHold.suggestedActions.map((a) => a.kind)).not.toContain('insert_pay_link');

    // Quoted slug target alignment: older EST-2026-9001 (mosquito) asked by slug while newer
    // EST-2026-9002 (pest) exists -> chip MUST insert EST-2026-9001, never EST-2026-9002.
    const slugRes = await draftRichSmsReply(
      customerCtx({
        inboundText: 'Can you resend EST-2026-9001 for mosquito?',
        fullInboundTexts: ['Can you resend EST-2026-9001 for mosquito?'],
        paymentSentences: [],
        hasUpcomingVisit: false,
        canOfferReservice: false,
        estimates: [
          { id: 'e-pest-new', slug: 'EST-2026-9002', status: 'sent', priceAllowed: true, services: ['General Pest Control'] },
          { id: 'e-mosq-old', slug: 'EST-2026-9001', status: 'sent', priceAllowed: true, services: ['Mosquito Control'] },
        ],
      }),
      { dispatchWithFallback: jest.fn(async () => ({ ok: true, text: JSON.stringify({ draft: 'Hi, this is Waves. Happy to send that mosquito quote over.', extractedServices: ['mosquito'] }) })) },
    );
    expect(slugRes.ok).toBe(true);
    expect(slugRes.mismatchWarning).toBeNull();
    expect(slugRes.suggestedActions).toEqual([
      expect.objectContaining({ kind: 'insert_estimate_link', estimateId: 'e-mosq-old', label: 'Insert EST-2026-9001 link' }),
    ]);

    // Unresolved explicit quote slug (expired/unloaded, including legacy EST-A1B2C3D4 format) MUST NOT fall back to active[0]
    const unresolvedSlug = buildSuggestedActions(customerCtx({
      inboundText: 'Can you resend EST-2026-9999?',
      fullInboundTexts: ['Can you resend EST-2026-9999?'],
      paymentSentences: [],
      hasUpcomingVisit: false,
      canOfferReservice: false,
      estimates: [{ id: 'e-other', slug: 'EST-2026-9002', status: 'sent', priceAllowed: true, services: ['General Pest Control'] }],
    }));
    expect(unresolvedSlug).toEqual([]);
    const legacySlug = buildSuggestedActions(customerCtx({
      inboundText: 'Can you resend EST-A1B2C3D4?',
      fullInboundTexts: ['Can you resend EST-A1B2C3D4?'],
      paymentSentences: [],
      hasUpcomingVisit: false,
      canOfferReservice: false,
      estimates: [{ id: 'e-other', slug: 'EST-2026-9002', status: 'sent', priceAllowed: true, services: ['General Pest Control'] }],
    }));
    expect(legacySlug).toEqual([]);

    // Non-linkable sent estimate (e.g. missing token or held pricing authority) downgrades to review_estimate
    const unverifiedEst = buildSuggestedActions(customerCtx({
      paymentSentences: [],
      hasUpcomingVisit: false,
      canOfferReservice: false,
      estimates: [{ id: 'e-held', slug: 'EST-2026-9005', status: 'sent', priceAllowed: true, linkable: false, services: ['General Pest Control'] }],
    }));
    expect(unverifiedEst).toEqual([expect.objectContaining({ kind: 'review_estimate', estimateId: 'e-held' })]);

    // Sensitive hold with open estimate MUST downgrade insert_estimate_link to review_estimate (and include mismatch warning)
    const heldComplaint = await draftRichSmsReply(
      customerCtx({
        inboundText: 'Worst company, horrible service! Also send me a mosquito quote.',
        fullInboundTexts: ['Worst company, horrible service! Also send me a mosquito quote.'],
        paymentSentences: [],
        hasUpcomingVisit: false,
        canOfferReservice: false,
        estimates: [{ id: 'e-pest', slug: 'EST-2026-9002', status: 'sent', priceAllowed: true, services: ['General Pest Control'] }],
      }),
      { dispatchWithFallback: jest.fn() },
    );
    expect(heldComplaint.sensitiveHold).toBe(true);
    expect(heldComplaint.mismatchWarning).toContain('mosquito');
    expect(heldComplaint.suggestedActions).toEqual([
      expect.objectContaining({ kind: 'review_estimate', estimateId: 'e-pest' }),
    ]);

    // Unverified (linkable=false) or unowned (ownedByPrimaryLead=false) one-time quotes MUST NOT be quotable in draft text
    const { validateRichSmsDraft } = require('../services/sms-rich-drafter');
    const heldPriceCheck = validateRichSmsDraft(
      'Hi, this is Waves. Your one-time estimate EST-2026-9005 for General Pest Control is $185.00.',
      customerCtx({ estimates: [{ id: 'e-held', slug: 'EST-2026-9005', status: 'sent', priceAllowed: true, linkable: false, onetimeTotal: 185, services: ['General Pest Control'] }] }),
    );
    expect(heldPriceCheck.ok).toBe(false);
    expect(heldPriceCheck.violations).toContain('ungrounded_dollar_amount');

    // International phones MUST NOT receive North-America-only composer_link chips (only staff review_estimate)
    const intlActions = buildSuggestedActions(customerCtx({
      isInternationalPhone: true,
      estimates: [{ id: 'e-open', slug: 'EST-2026-9002', status: 'sent', priceAllowed: true, linkable: true, services: ['General Pest Control'] }],
    }));
    expect(intlActions.map((a) => a.kind)).toEqual(['review_estimate']);
  });
});
