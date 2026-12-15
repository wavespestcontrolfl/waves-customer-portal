'use strict';

const {
  GENERIC_DECLINE_COPY,
  CLASS_C_CODES,
  classifyStripeDecline,
  canShareBillingDiagnosis,
  renderPaymentDeclineReply,
  notifyClassCDeclineAlert,
} = require('../services/payment-decline-diagnosis');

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

  test('identity isolation fails closed by default, blocks non-payers, omits amount/date when unverified, and uses approved up-to-2.9% credit-card fee wording', async () => {
    // Missing identity defaults fail closed (never assumes verified payer)
    const missingIdentity = renderPaymentDeclineReply({
      amount: 55.02,
      paymentDate: 'Dec 3, 2026',
      decline: { decline_code: 'expired_card', card_last4: '6412' },
    });
    expect(missingIdentity.allowed).toBe(false);
    expect(missingIdentity.text).toBeNull();

    // Payer role without affirmative payerVerified falls back to generic portal-only WITHOUT amount/date/last4
    const unverifiedPayer = renderPaymentDeclineReply({
      amount: 55.02,
      paymentDate: 'Dec 3, 2026',
      decline: { decline_code: 'expired_card', card_last4: '6412' },
      payLink: 'https://portal.example.test/pay/tok1',
      contactRole: 'payer',
      payerVerified: false,
      channel: 'sms',
    });
    expect(unverifiedPayer.scope).toBe('generic_portal_only');
    expect(unverifiedPayer.text).toContain(GENERIC_DECLINE_COPY);
    expect(unverifiedPayer.text).not.toContain('$55.02');
    expect(unverifiedPayer.text).not.toContain('Dec 3, 2026');
    expect(unverifiedPayer.text).not.toContain('6412');

    for (const role of ['resident', 'service_contact', 'household_link', 'unknown']) {
      expect(canShareBillingDiagnosis({ contactRole: role, payerVerified: true, channel: 'sms' })).toEqual({ allowed: false, scope: 'visit_only' });
      const res = renderPaymentDeclineReply({
        amount: 55.02,
        paymentDate: 'Dec 3, 2026',
        decline: { decline_code: 'expired_card', card_last4: '6412' },
        contactRole: role,
        payerVerified: true,
        channel: 'sms',
      });
      expect(res.allowed).toBe(false);
      expect(res.text).toBeNull();
    }

    // Unauthenticated email (SPF/DKIM fail or sender != payer): generic portal link ONLY, no amount/date/Class A detail
    const unauthEmail = renderPaymentDeclineReply({
      amount: 55.02,
      paymentDate: 'Dec 3, 2026',
      decline: { decline_code: 'expired_card', card_last4: '6412' },
      payLink: 'https://portal.example.test/pay/tok1',
      contactRole: 'payer',
      payerVerified: true,
      channel: 'email_staff_reply',
      spfDkimPass: false,
      senderMatchesPayer: true,
    });
    expect(unauthEmail.allowed).toBe(true);
    expect(unauthEmail.scope).toBe('generic_portal_only');
    expect(unauthEmail.text).toContain(GENERIC_DECLINE_COPY);
    expect(unauthEmail.text).toContain('https://portal.example.test/pay/tok1');
    expect(unauthEmail.text).not.toContain('$55.02');
    expect(unauthEmail.text).not.toContain('Dec 3, 2026');
    expect(unauthEmail.text).not.toContain('expired');
    expect(unauthEmail.text).not.toContain('6412');

    // Credit card fee note uses approved capped disclosure ("up to 2.9%"), never an exact deprecated rate
    const creditReply = renderPaymentDeclineReply({
      amount: 102.9,
      paymentDate: 'Dec 3, 2026',
      decline: { decline_code: 'expired_card', card_last4: '6412', card_funding: 'credit' },
      contactRole: 'payer',
      payerVerified: true,
      channel: 'staff_reply',
    });
    expect(creditReply.text).toContain('up to 2.9%');

    // Class C admin alert helper routes through canonical raiseAdminAlert with per-payment dedupe key
    const mockNotif = jest.spyOn(require('../services/notification-service'), 'notifyAdmin').mockResolvedValueOnce({ id: 'n-1' });
    try {
      const alerted = await notifyClassCDeclineAlert({
        customerId: 'cust-1',
        paymentId: 'pay-9',
        declineCode: 'fraudulent',
      });
      expect(alerted).toBe(true);
      expect(mockNotif).toHaveBeenCalledWith(
        'payment',
        'Billing — Review restricted bank decline',
        expect.stringContaining('restricted bank code'),
        expect.objectContaining({
          customerId: 'cust-1',
          dedupeKey: 'stripe-class-c-decline:pay-9',
          metadata: expect.objectContaining({ paymentId: 'pay-9', declineClass: 'C', declineCode: 'fraudulent' }),
        }),
      );
    } finally {
      mockNotif.mockRestore();
    }
  });
});
