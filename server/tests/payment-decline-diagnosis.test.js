'use strict';

const {
  GENERIC_DECLINE_COPY,
  CLASS_C_CODES,
  classifyStripeDecline,
  canShareBillingDiagnosis,
  renderPaymentDeclineReply,
} = require('../services/payment-decline-diagnosis');
const { CARD_SURCHARGE_RATE } = require('../services/stripe-pricing');

describe('payment-decline-diagnosis (3-class rules + identity guards)', () => {
  test('Class C codes produce output BYTE-IDENTICAL to Class B and flag raiseAdminAlert', () => {
    const classB = classifyStripeDecline({ decline_code: 'do_not_honor' }, { channel: 'staff_reply', payerVerified: true, customerAskedWhy: true });
    expect(classB.declineClass).toBe('B');
    expect(classB.customerCopy).toBe(GENERIC_DECLINE_COPY);
    expect(classB.raiseAdminAlert).toBe(false);

    for (const code of CLASS_C_CODES) {
      const classC = classifyStripeDecline({ decline_code: code }, { channel: 'staff_reply', payerVerified: true, customerAskedWhy: true });
      expect(classC.declineClass).toBe('C');
      expect(classC.raiseAdminAlert).toBe(true);
      expect(classC.customerCopy).toBe(classB.customerCopy);
      expect(classC.customerCopy).toBe(GENERIC_DECLINE_COPY);
    }

    // End-to-end rendered reply for Class C must also be byte-identical to Class B
    const baseOpts = {
      amount: 55.02,
      paymentDate: 'Dec 3, 2026',
      payLink: 'https://portal.example.test/pay/tok1',
      channel: 'staff_reply',
      contactRole: 'payer',
      payerVerified: true,
      customerAskedWhy: true,
    };
    const renderedB = renderPaymentDeclineReply({ ...baseOpts, decline: { decline_code: 'generic_decline' } });
    const renderedC = renderPaymentDeclineReply({ ...baseOpts, decline: { decline_code: 'stolen_card' } });
    expect(renderedC.text).toBe(renderedB.text);
    expect(renderedC.raiseAdminAlert).toBe(true);
  });

  test('insufficient_funds stays Class B on automated notices and unasked replies; reveals only in staff reply when verified payer asks why', () => {
    const decline = { decline_code: 'insufficient_funds' };
    // Automated first notice: MUST be byte-identical to Class B
    const autoNotice = classifyStripeDecline(decline, { channel: 'auto_notice', payerVerified: true, customerAskedWhy: true });
    expect(autoNotice.customerCopy).toBe(GENERIC_DECLINE_COPY);
    expect(autoNotice.declineClass).toBe('B');

    // Staff reply without customer asking why: MUST stay Class B
    const unasked = classifyStripeDecline(decline, { channel: 'staff_reply', payerVerified: true, customerAskedWhy: false });
    expect(unasked.customerCopy).toBe(GENERIC_DECLINE_COPY);

    // Staff reply for unverified contact: MUST stay Class B
    const unverified = classifyStripeDecline(decline, { channel: 'staff_reply', payerVerified: false, customerAskedWhy: true });
    expect(unverified.customerCopy).toBe(GENERIC_DECLINE_COPY);

    // Verified Bill-To payer who asked why in a staff reply: reveals low funds
    const allowed = classifyStripeDecline(decline, { channel: 'staff_reply', payerVerified: true, customerAskedWhy: true });
    expect(allowed.declineClass).toBe('insufficient_funds');
    expect(allowed.customerCopy).toMatch(/insufficient funds/i);
  });

  test('Class A Apple Pay / Google Pay closed-account diagnosis uses physical last4 only and states facts without guessing device change', () => {
    const diag = classifyStripeDecline({
      decline_code: 'invalid_account',
      network_decline_code: '46',
      wallet_type: 'apple_pay',
      card_last4: '6412',
      dynamic_last4: '5401', // even if passed, never shown
      pm_created_at: '2026-08-05T15:00:00.000Z',
    });
    expect(diag.declineClass).toBe('A');
    expect(diag.customerCopy).toContain('6412');
    expect(diag.customerCopy).toContain('Apple Pay');
    expect(diag.customerCopy).toContain('August 2026');
    expect(diag.customerCopy).not.toContain('5401');
    expect(diag.customerCopy).not.toMatch(/new iphone|new phone|changed phones/i);
  });

  test('Class A exact causes (expired_card, incorrect_cvc, incorrect_zip, authentication_required) and unknown -> Class B', () => {
    expect(classifyStripeDecline({ decline_code: 'expired_card', card_last4: '1234' }).customerCopy).toMatch(/ending in 1234 is expired/i);
    expect(classifyStripeDecline({ decline_code: 'incorrect_cvc' }).customerCopy).toMatch(/security code/i);
    expect(classifyStripeDecline({ decline_code: 'incorrect_zip' }).customerCopy).toMatch(/ZIP code/i);
    expect(classifyStripeDecline({ decline_code: 'authentication_required' }).customerCopy).toMatch(/extra card verification/i);
    expect(classifyStripeDecline({ decline_code: 'brand_new_unknown_code' })).toMatchObject({
      declineClass: 'B',
      customerCopy: GENERIC_DECLINE_COPY,
      raiseAdminAlert: false,
    });
  });

  test('identity isolation blocks residents/service contacts/household links and forces unauthenticated email to Class B + portal link only', () => {
    for (const role of ['resident', 'service_contact', 'household_link', 'unknown']) {
      expect(canShareBillingDiagnosis({ contactRole: role, channel: 'sms' })).toEqual({ allowed: false, scope: 'visit_only' });
      const res = renderPaymentDeclineReply({
        amount: 55.02,
        paymentDate: 'Dec 3, 2026',
        decline: { decline_code: 'expired_card', card_last4: '6412' },
        contactRole: role,
        channel: 'sms',
      });
      expect(res.allowed).toBe(false);
      expect(res.text).toBeNull();
    }

    // Unauthenticated email (SPF/DKIM fail or sender != payer): Class B + portal link ONLY, no Class A detail
    const unauthEmail = renderPaymentDeclineReply({
      amount: 55.02,
      paymentDate: 'Dec 3, 2026',
      decline: { decline_code: 'expired_card', card_last4: '6412' },
      payLink: 'https://portal.example.test/pay/tok1',
      contactRole: 'payer',
      channel: 'email',
      spfDkimPass: false,
      senderMatchesPayer: true,
    });
    expect(unauthEmail.allowed).toBe(true);
    expect(unauthEmail.scope).toBe('generic_portal_only');
    expect(unauthEmail.text).toContain(GENERIC_DECLINE_COPY);
    expect(unauthEmail.text).toContain('https://portal.example.test/pay/tok1');
    expect(unauthEmail.text).not.toContain('expired');
    expect(unauthEmail.text).not.toContain('6412');

    // Credit card fee note derives dynamically from live CARD_SURCHARGE_RATE
    const creditReply = renderPaymentDeclineReply({
      amount: 102.9,
      paymentDate: 'Dec 3, 2026',
      decline: { decline_code: 'expired_card', card_last4: '6412', card_funding: 'credit' },
      contactRole: 'payer',
      channel: 'staff_reply',
    });
    expect(creditReply.text).toContain(`${Number((CARD_SURCHARGE_RATE * 100).toFixed(2))}%`);
  });
});
