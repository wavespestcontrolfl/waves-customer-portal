const { validateOutbound } = require('../services/sms-guard');

describe('sms-guard outbound validation', () => {
  test('WaveGuard pre-charge copy is sendable again — the stopgap block is retired (2026-07-30)', () => {
    // autopay_pre_charge now renders a per-customer {autopay_label}, so this
    // phrase only ever reaches actual WaveGuard members and must deliver.
    const result = validateOutbound(
      'Hello Linda! Your WaveGuard auto-pay will process on June 1. Need to update your card or pause? Log into your Waves Customer Portal at portal.wavespestcontrol.com.',
      { messageType: 'autopay_pre_charge', now: new Date('2026-05-29T12:00:00-04:00') },
    );

    expect(result).toEqual({ ok: true });
  });

  test('allows other autopay notices without the blocked pre-charge wording', () => {
    const result = validateOutbound(
      'Hello Linda! Your payment of $129 still did not go through. We will try again in a few days, or you can update your card here: portal.wavespestcontrol.com.',
      { messageType: 'autopay_retry_failed', now: new Date('2026-05-29T12:00:00-04:00') },
    );

    expect(result).toEqual({ ok: true });
  });

  test.each([
    'Your visit is set for December 31, 1969 at 9 AM.', 'See you Wed, Dec 31, 1969.', 'Paid on 12/31/1969.', 'Dues for December 1969', 'Wed Dec 31 1969 19:00:00 GMT-0500',
    'Your visit is set for January 1, 1970 at 9 AM.', 'See you Thu, Jan 1, 1970.', 'Paid on 1/1/1970.', 'Paid on 01/01/1970.', '1970-01-01T00:00:00.000Z',
  ])('refuses a missing date, printed as day zero: %s', (body) => {
    expect(validateOutbound(body)).toEqual({ ok: false, reason: expect.stringMatching(/^broken-render:.*(1969|1970)/) });
  });

  test.each([
    'We are on our way to 1970 Oak Terrace.', 'Your receipt for invoice WPC-2027-1970 is ready.', 'Your receipt for invoice TST-119705c3 is ready.',
    'Gate code 1970 still works', 'Call us at (941) 555-1970.', 'Your balance is $1970.00.', 'Paid on 11/1/1970.',
  ])('sends a text that only has the number 1970 in it: %s', (body) => {
    expect(validateOutbound(body)).toEqual({ ok: true });
  });

  describe('month names no longer block sends', () => {
    const NOW = new Date('2026-06-16T12:00:00-04:00'); // June
    const APRIL_BODY =
      'Hello Mike, our notes show Adam visited your property back in April while you were building your pool and set up a future date for service.';

    test('allows a month >1 calendar month from today on an automated template send', () => {
      // The stale-month guard has been removed; a month name that used to be
      // rejected as a stale render now passes.
      const result = validateOutbound(APRIL_BODY, {
        messageType: 'service_complete',
        now: NOW,
      });
      expect(result).toEqual({ ok: true });
    });

    test('allows a month name on an AI-drafted send', () => {
      const result = validateOutbound(APRIL_BODY, {
        messageType: 'ai_assistant',
        now: NOW,
      });
      expect(result).toEqual({ ok: true });
    });

    test('still catches broken-render and unsubbed-variable even with a month name present', () => {
      expect(
        validateOutbound('Hi {first_name}, see you in April.', { now: NOW }),
      ).toEqual({ ok: false, reason: 'unsubstituted-variable:{first_name}' });

      expect(
        validateOutbound('Hi undefined, see you in April.', { now: NOW }),
      ).toEqual({ ok: false, reason: 'broken-render:undefined' });
    });
  });
});
