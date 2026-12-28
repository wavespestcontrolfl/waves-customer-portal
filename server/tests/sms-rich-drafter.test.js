'use strict';

jest.mock('../services/sms-shadow-drafter', () => ({
  hasBannedCustomerCopy: jest.fn((t) => /\b(?:pet-?safe|epa-approved|30\s*minutes)\b/i.test(String(t || ''))),
}));
jest.mock('../services/sms-label-facts', () => {
  const actual = jest.requireActual('../services/sms-label-facts');
  return { ...actual, askedLabelKinds: jest.fn(() => []) };
});

const {
  draftRichSmsReply,
  detectSensitiveHold,
  validateRichSmsDraft,
  detectEstimateServiceMismatch,
  normalizePreservingParagraphs,
} = require('../services/sms-rich-drafter');

function baseCtx(overrides = {}) {
  return {
    activeLine: { number: '+19414910407', label: 'GBP — Sarasota', brand: 'Waves' },
    inboundText: 'We are closing Wednesday and have ants everywhere.',
    recentInboundTexts: ['We are closing Wednesday and have ants everywhere.'],
    factsBlock: 'ET CALENDAR: Today Mon Dec 7',
    ownerContext: ['Line: GBP — Sarasota', 'Draft quote EST-2026-9001 on file'],
    estimates: [{ id: 'e1', slug: 'EST-2026-9001', status: 'draft', services: ['General Pest Control'], priceAllowed: false, onetimeTotal: null }],
    paymentSentences: [],
    labelFactsText: '',
    sourcesUsed: ['sms', 'estimates'],
    ...overrides,
  };
}

describe('sms-rich-drafter', () => {
  test('detectSensitiveHold catches all 4 hardcoded #9237 categories and ignores routine pet/pest questions', () => {
    expect(detectSensitiveHold('I am calling my lawyer and FDACS').category).toBe('legal_threat');
    expect(detectSensitiveHold('My dog had a rash and breathing trouble after you sprayed').category).toBe('chemical_medical');
    expect(detectSensitiveHold('You double charged my card, this is an unauthorized charge').category).toBe('billing_dispute');
    expect(detectSensitiveHold('Your spray killed my lawn and the county tested the soil').category).toBe('complaints');

    // Routine new-lead pet prep & pest questions MUST NOT false-hold
    expect(detectSensitiveHold('We have two poodles will any of this affect them')).toBeNull();
    expect(detectSensitiveHold('There are ants everywhere in the kitchen')).toBeNull();
  });

  test('the drafter is told never to ask a texter for their phone number or whether they are a customer', async () => {
    const mockDispatch = jest.fn(async () => ({ ok: true, text: JSON.stringify({ draft: 'Happy to take a look.', extractedServices: [] }) }));
    await draftRichSmsReply(baseCtx(), { dispatchWithFallback: mockDispatch, leadAutoDraft: true });
    const { system } = mockDispatch.mock.calls[0][1];
    expect(system).toContain('NEVER ask for a phone number');
    expect(system).toContain('NEVER ask whether they are already a Waves customer');
  });

  test('hardcoded sensitive hold checks FULL untruncated inbound texts BEFORE any model call', async () => {
    const mockDispatch = jest.fn();
    const longLateThreat = `${'We had a visit last week and wanted to follow up. '.repeat(12)}If not fixed I am calling my attorney.`;
    const res = await draftRichSmsReply(
      baseCtx({ inboundText: longLateThreat.slice(0, 400), recentInboundTexts: [longLateThreat.slice(0, 400)], fullInboundTexts: [longLateThreat] }),
      { dispatchWithFallback: mockDispatch },
    );
    expect(mockDispatch).not.toHaveBeenCalled();
    expect(res.ok).toBe(true);
    expect(res.sensitiveHold).toBe(true);
    expect(res.holdCategory).toBe('legal_threat');
    expect(res.draft).toBe('');
    // Sensitive report in inbound email/call holds BEFORE model dispatch even when SMS is benign
    const emailHold = await draftRichSmsReply(
      baseCtx({ inboundText: 'Any update?', fullInboundTexts: ['Any update?'], crossChannelHoldTexts: ['Subject: Reaction — my dog had a rash after treatment'] }),
      { dispatchWithFallback: mockDispatch },
    );
    expect(mockDispatch).not.toHaveBeenCalled();
    expect(emailHold.sensitiveHold).toBe(true);
    expect(emailHold.holdCategory).toBe('chemical_medical');
  });

  test('normalizePreservingParagraphs normalizes smart punctuation while preserving blank-line spacing', () => {
    const input = 'Hi, this is Waves\u2019 team — congrats!\n\nOur first visit covers inside and outside.\n\n\nWhat\u2019s the address?';
    const out = normalizePreservingParagraphs(input);
    expect(out.split('\n\n')).toHaveLength(3);
    expect(out).not.toContain('\u2019');
    expect(out).not.toContain('—');
  });

  test('validateRichSmsDraft rejects brand, signatures, emojis, bare/full URLs, foreign phones, >6 segments, banned copy, and ungrounded/repurposed dollars', () => {
    const ctx = baseCtx();
    expect(validateRichSmsDraft('Hi from Waves Pest Control!', ctx).violations).toContain('brand_full_name');
    expect(validateRichSmsDraft('Happy to help.\n- Adam', ctx).violations).toContain('trailing_signature');
    expect(validateRichSmsDraft('Happy to help! 😊', ctx).violations).toContain('emoji');
    expect(validateRichSmsDraft('Book at https://wavespestcontrol.com/book', ctx).violations).toContain('contains_url');
    expect(validateRichSmsDraft('Book at example.com today', ctx).violations).toContain('contains_url');
    expect(validateRichSmsDraft('Call us at (941) 318-7612', ctx).violations).toContain('foreign_phone');
    expect(validateRichSmsDraft('Our spray is pet-safe and dries in 30 minutes.', ctx).violations).toContain('banned_compliance_copy');
    // Full customerCopyViolations rejects prohibited treatment terms ("poison", "infestation") while preserving verbatim LABEL FACTS sentences
    expect(validateRichSmsDraft('We use poison to treat the infestation.', ctx).violations).toContain('banned_compliance_copy');
    const labelSentence = 'For the products applied at your Jun 5 visit, the label says to keep people and pets off treated areas for 4 hours.';
    const labelCtx = baseCtx({ labelFactsText: `LABEL FACTS:\n- ${labelSentence}` });
    expect(validateRichSmsDraft(`Hi, this is Waves. ${labelSentence}`, labelCtx).ok).toBe(true);
    // UCS-2 character pushes 450 chars to 7 segments (>6 ceiling) even though <918 chars
    expect(validateRichSmsDraft(`${'a'.repeat(450)}★`, ctx).violations).toContain('too_long');
    // Draft-status estimate price ($37) MUST be rejected
    expect(validateRichSmsDraft('Your quote is $37 per month.', ctx).violations).toContain('ungrounded_dollar_amount');
    // Repurposing an open balance ($130.00) into a treatment price MUST be rejected
    const billingCtx = baseCtx({
      paymentSentences: [{ kind: 'balance', text: 'Your account balance is $130.00.' }],
      estimates: [{ id: 'e2', slug: 'EST-2026-9004', status: 'sent', services: ['Ants'], priceAllowed: true, onetimeTotal: 185 }],
    });
    expect(validateRichSmsDraft('Your next treatment costs $130.00.', billingCtx).violations).toContain('ungrounded_dollar_amount');
    // Verbatim canonical billing sentence IS allowed (and off-target invoice copy is rejected)
    expect(validateRichSmsDraft('Hi, this is Waves. Your account balance is $130.00.', billingCtx).ok).toBe(true);
    const offTargetCtx = baseCtx({
      inboundText: 'Did invoice WPC-2026-0100 get paid?',
      fullInboundTexts: ['Did invoice WPC-2026-0100 get paid?'],
      paymentSentences: [{ kind: 'invoice_paid', text: 'Invoice WPC-2026-0200 for $130.00 is paid.' }],
    });
    expect(validateRichSmsDraft('Hi, this is Waves. Invoice WPC-2026-0200 for $130.00 is paid.', offTargetCtx).violations).toContain('ungrounded_dollar_amount');
    // Verbatim canonical one-time estimate sentence IS allowed; altered billing terms, wrong cents, wrong slug, or free-form pricing FAIL
    expect(validateRichSmsDraft('Hi, this is Waves. Your one-time estimate EST-2026-9004 for Ants is $185.00.', billingCtx).ok).toBe(true);
    expect(validateRichSmsDraft('Hi, this is Waves. Your pest quote is $185 per week.', billingCtx).violations).toContain('ungrounded_dollar_amount');
    expect(validateRichSmsDraft('Hi, this is Waves. Your one-time pest quote is $185.99.', billingCtx).violations).toContain('ungrounded_dollar_amount');
    expect(validateRichSmsDraft('Hi, this is Waves. Your one-time mosquito quote is $185.00.', billingCtx).violations).toContain('ungrounded_dollar_amount');
    const centsCtx = baseCtx({
      estimates: [{ id: 'e3', slug: 'EST-2026-9005', status: 'sent', services: ['Ants'], priceAllowed: true, onetimeTotal: 185.5 }],
    });
    expect(validateRichSmsDraft('Hi, this is Waves. Your one-time estimate EST-2026-9005 for Ants is $185.50.', centsCtx).ok).toBe(true);
    expect(validateRichSmsDraft('Hi, this is Waves. Your one-time estimate EST-2026-9005 for Ants is $185.00.', centsCtx).violations).toContain('ungrounded_dollar_amount');
    const multiEstCtx = baseCtx({
      estimates: [
        { id: 'e2', slug: 'EST-2026-9004', status: 'sent', services: ['Ants'], priceAllowed: true, onetimeTotal: 185 },
        { id: 'e4', slug: 'EST-2026-9006', status: 'sent', services: ['Mosquito Control'], priceAllowed: true, onetimeTotal: 95 },
      ],
    });
    expect(validateRichSmsDraft('Hi, this is Waves. Your one-time quote is $185.', multiEstCtx).violations).toContain('ungrounded_dollar_amount');
    expect(validateRichSmsDraft('Hi, this is Waves. Your one-time estimate EST-2026-9004 for Ants is $185.00.', multiEstCtx).ok).toBe(true);
    expect(validateRichSmsDraft('Hi, this is Waves. Your one-time estimate EST-2026-9006 for Mosquito Control is $185.00.', multiEstCtx).violations).toContain('ungrounded_dollar_amount');
    // Asking specifically about EST-2026-9006 rejects EST-2026-9004's price even verbatim; partial service match (ants + mosquitoes vs pest-only) also rejects price
    const askedOtherSlugCtx = { ...multiEstCtx, inboundText: 'What is the price on EST-2026-9006?', fullInboundTexts: ['What is the price on EST-2026-9006?'] };
    expect(validateRichSmsDraft('Hi, this is Waves. Your one-time estimate EST-2026-9004 for Ants is $185.00.', askedOtherSlugCtx).violations).toContain('ungrounded_dollar_amount');
    expect(validateRichSmsDraft('Hi, this is Waves. Your one-time estimate EST-2026-9006 for Mosquito Control is $95.00.', askedOtherSlugCtx).ok).toBe(true);
    const partialSvcCtx = { ...billingCtx, inboundText: 'How much for ants and mosquitoes?', fullInboundTexts: ['How much for ants and mosquitoes?'] };
    expect(validateRichSmsDraft('Hi, this is Waves. Your one-time estimate EST-2026-9004 for Ants is $185.00.', partialSvcCtx).violations).toContain('ungrounded_dollar_amount');
    // Worded amounts (without $) and non-amount payment-status claims must fail
    expect(validateRichSmsDraft('Hi, this is Waves. Your treatment costs 185 dollars.', baseCtx()).violations).toContain('ungrounded_dollar_amount');
    expect(validateRichSmsDraft('Hi, this is Waves. Your invoice is paid.', billingCtx).violations).toContain('ungrounded_dollar_amount');
    // Full untruncated newest-first inbound messages MUST be passed to askedLabelKinds
    const labelFactsLib = require('../services/sms-label-facts');
    labelFactsLib.askedLabelKinds.mockClear();
    const longPetMsg = `${'Checking on treatment. '.repeat(25)}When can my dog go back outside?`;
    validateRichSmsDraft('Hi, this is Waves. Happy to help.', baseCtx({ inboundText: longPetMsg.slice(0, 400), fullInboundTexts: [longPetMsg, 'Earlier note'] }));
    expect(labelFactsLib.askedLabelKinds).toHaveBeenCalledWith([longPetMsg, 'Earlier note']);
  });

  test('detectEstimateServiceMismatch flags when customer asks for mosquito but draft quote covers pest only', () => {
    const warn = detectEstimateServiceMismatch(
      ['pest', 'mosquito'],
      [{ slug: 'EST-2026-9001', status: 'draft', services: ['General Pest Control'] }],
    );
    expect(warn).toContain('mosquito');
    expect(warn).toContain('EST-2026-9001');
    expect(detectEstimateServiceMismatch(['pest'], [{ slug: 'EST-2026-9001', status: 'draft', services: ['General Pest Control'] }])).toBeNull();
  });

  test('draftRichSmsReply fails closed on unparseable model output and never returns raw model text', async () => {
    const mockDispatch = jest.fn(async () => ({ ok: true, text: 'Sure! Here is a draft: Call 555-0100' }));
    const res = await draftRichSmsReply(baseCtx(), { dispatchWithFallback: mockDispatch });
    expect(res.ok).toBe(false);
    expect(res.draft).toBeUndefined();
  });

  test('draftRichSmsReply returns clean spaced draft, segments, and mismatchWarning even when model omits extractedServices', async () => {
    const draftBody = 'Hi, this is Waves. Congrats on the new place!\n\nWe cover ants inside and outside.\n\nWhat is the address?';
    const longSvcAsk = `${'We just bought a new house in Sarasota and saw ants in the kitchen. '.repeat(8)}Also need mosquito control around the pool cage.`;
    const res = await draftRichSmsReply(
      baseCtx({ inboundText: longSvcAsk.slice(0, 400), fullInboundTexts: [longSvcAsk] }),
      { dispatchWithFallback: jest.fn(async () => ({ ok: true, text: JSON.stringify({ draft: draftBody, extractedServices: [] }) })) },
    );
    expect(res.ok).toBe(true);
    expect(res.sensitiveHold).toBe(false);
    expect(res.draft.split('\n\n')).toHaveLength(3);
    expect(res.mismatchWarning).toContain('mosquito');
    expect(res.segments).toBe(1);
    expect(res.encoding).toBe('GSM_7');
  });

  test('leadAutoDraft adds explicit no-dollar/no-phone guidance and validateRichSmsDraft blocks invented addresses & teammate promises', async () => {
    const dispatchSpy = jest.fn(async () => ({
      ok: true,
      text: JSON.stringify({ draft: 'Hi, this is Waves. Thanks for sending your address. We can get a quote put together for you.', extractedServices: ['pest'] }),
    }));
    const res = await draftRichSmsReply(
      baseCtx({ factsBlock: 'ET CALENDAR: Mon Dec 14\nCUSTOMER: Lead, Sarasota FL' }),
      { dispatchWithFallback: dispatchSpy, laneId: 'sms_rich_lead_draft', leadAutoDraft: true },
    );
    expect(res.ok).toBe(true);
    expect(dispatchSpy.mock.calls[0][1].system).toContain('AUTOMATIC NEW-LEAD DRAFT RULE');
    expect(dispatchSpy.mock.calls[0][1].system).toContain('ZERO dollar amounts');

    const ctx = baseCtx({ factsBlock: 'CUSTOMER: Synthetic Tester, 1420 Palm Tree Ln, Sarasota, FL' });
    expect(validateRichSmsDraft('We have you at 410 Maravyia Blvd in Nokomis.', ctx).violations).toContain('ungrounded_street_address');
    expect(validateRichSmsDraft('Please wait at least six days before cleaning.', ctx).violations).toContain('ungrounded_wait_window');
    expect(validateRichSmsDraft('A teammate will text your free re-service booking link.', ctx).violations).toContain('unowned_teammate_promise');
  });
});
