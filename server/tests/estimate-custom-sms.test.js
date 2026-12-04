/**
 * Guard tests for custom operator-edited SMS text on POST /api/admin/estimates/:id/send.
 */
const { _internals } = require('../routes/admin-estimates');

const { parseCustomEstimateSms, CUSTOM_ESTIMATE_SMS_MAX_LENGTH } = _internals;

describe('parseCustomEstimateSms', () => {
  const estimate = { id: 'est-1', token: 'trish-kerfoot-abc123' };
  const bareUrl = `portal.wavespestcontrol.com/estimate/${estimate.token}`;
  const fullUrl = `https://${bareUrl}`;

  it('passes through null when customSmsText is omitted or sendMethod is email-only', () => {
    expect(parseCustomEstimateSms(undefined, 'both', estimate)).toEqual({ ok: true, customSmsText: null, customSmsField: {}, binding: [] });
    expect(parseCustomEstimateSms(null, 'sms', estimate)).toEqual({ ok: true, customSmsText: null, customSmsField: {}, binding: [] });
    expect(parseCustomEstimateSms('anything without link', 'email', estimate)).toEqual({ ok: true, customSmsText: null, customSmsField: {}, binding: [] });
  });

  it('rejects non-string, blank, over-limit, or linkless custom SMS before any provider call', () => {
    expect(parseCustomEstimateSms(123, 'sms', estimate)).toMatchObject({ ok: false, status: 400, code: 'INVALID_CUSTOM_SMS' });
    expect(parseCustomEstimateSms('   ', 'sms', estimate)).toMatchObject({ ok: false, status: 400, code: 'INVALID_CUSTOM_SMS' });
    expect(parseCustomEstimateSms('Hi Trish, sorry for the delay!', 'both', estimate)).toMatchObject({
      ok: false,
      status: 400,
      code: 'CUSTOM_SMS_MISSING_LINK',
    });
    const overLimit = `${'a'.repeat(CUSTOM_ESTIMATE_SMS_MAX_LENGTH)} ${bareUrl}`;
    expect(parseCustomEstimateSms(overLimit, 'sms', estimate)).toMatchObject({
      ok: false,
      status: 400,
      code: 'CUSTOM_SMS_TOO_LONG',
    });
  });

  it('accepts valid custom SMS containing either bare or https estimate URL and binds it to the attempt', () => {
    const bareBody = `Hi Trish, sorry for the delay! Here is your quote: ${bareUrl}`;
    const resBare = parseCustomEstimateSms(`  ${bareBody}  `, 'both', estimate);
    expect(resBare).toEqual({
      ok: true,
      customSmsText: bareBody,
      customSmsField: { customSmsText: bareBody },
      binding: [{ customSmsText: bareBody }],
    });

    const fullBody = `Hi Trish, your updated quote: ${fullUrl}`;
    const resFull = parseCustomEstimateSms(fullBody, 'sms', estimate);
    expect(resFull).toEqual({
      ok: true,
      customSmsText: fullBody,
      customSmsField: { customSmsText: fullBody },
      binding: [{ customSmsText: fullBody }],
    });
  });
});
