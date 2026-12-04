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

  it('rejects missing Reply STOP disclosure and prohibited treatment/safety claims', () => {
    expect(parseCustomEstimateSms(`Hi Trish, your quote is ready: ${bareUrl}`, 'both', estimate)).toMatchObject({
      ok: false,
      status: 400,
      code: 'CUSTOM_SMS_MISSING_OPT_OUT',
    });
    expect(parseCustomEstimateSms(`Hi Trish, our spray is pet-safe! ${bareUrl}\n\nReply STOP to opt out.`, 'sms', estimate)).toMatchObject({
      ok: false,
      status: 400,
      code: 'CUSTOM_SMS_COMPLIANCE_BLOCKED',
    });
    expect(parseCustomEstimateSms(`Hi Trish, EPA-approved products: ${bareUrl}\n\nReply STOP to opt out.`, 'both', estimate)).toMatchObject({
      ok: false,
      status: 400,
      code: 'CUSTOM_SMS_COMPLIANCE_BLOCKED',
    });
  });

  it('accepts valid custom SMS containing estimate URL and Reply STOP disclosure and binds it to the attempt', () => {
    const bareBody = `Hi Trish, sorry for the delay! Here is your quote: ${bareUrl}\n\nReply STOP to opt out.`;
    const resBare = parseCustomEstimateSms(`  ${bareBody}  `, 'both', estimate);
    expect(resBare).toEqual({
      ok: true,
      customSmsText: bareBody,
      customSmsField: { customSmsText: bareBody },
      binding: [{ customSmsText: bareBody }],
    });

    const fullBody = `Hi Trish, your updated quote: ${fullUrl}\n\nReply STOP to opt out.`;
    const resFull = parseCustomEstimateSms(fullBody, 'sms', estimate);
    expect(resFull).toEqual({
      ok: true,
      customSmsText: fullBody,
      customSmsField: { customSmsText: fullBody },
      binding: [{ customSmsText: fullBody }],
    });
  });
});
