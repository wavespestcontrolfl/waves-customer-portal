/**
 * Bot check on the public newsletter signup (owner 2026-11-20). The website
 * form sends a hidden `website` field and `formMs` (time from the form
 * appearing to the submit). A signup that fills the hidden field, a
 * website-form signup with too-short timing, or one with no timing that does
 * not come from a fleet page's browser, is dropped before any row is written
 * or any confirmation email is sent, and gets the same answer as a real
 * signup. A form built before the check (no formMs) still works from a
 * browser on a fleet page.
 */
jest.mock('../models/db', () => {
  const fn = jest.fn(() => { throw new Error('no db in this test'); });
  fn.raw = jest.fn(async () => { throw new Error('no db in this test'); });
  return fn;
});
jest.mock('../services/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));
jest.mock('../services/newsletter-confirm', () => ({ sendConfirmationEmail: jest.fn(async () => {}) }));
jest.mock('../services/newsletter-subscribers', () => ({
  ...jest.requireActual('../services/newsletter-subscribers'),
  subscribeOrResubscribe: jest.fn(async () => ({
    action: 'confirmation_sent',
    subscriber: { id: 11, email: 'reader@example.com', status: 'pending', tags: [] },
  })),
}));

const logger = require('../services/logger');
const { gates } = require('../config/feature-gates');
const { sendConfirmationEmail } = require('../services/newsletter-confirm');
const { subscribeOrResubscribe } = require('../services/newsletter-subscribers');
const { screenPublicSignup, sourceLabel, MIN_FORM_MS } = require('../services/newsletter-signup-screen');
const router = require('../routes/public-newsletter');

function subscribeHandler() {
  const layer = router.stack.find((l) => l.route && l.route.path === '/subscribe' && l.route.methods.post);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}
const HUB = 'https://www.wavespestcontrol.com';
function post(body, origin = HUB, ip = '203.0.113.10') {
  return new Promise((resolve, reject) => {
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { resolve({ status: this.statusCode, body: b }); } };
    subscribeHandler()({ body, ip, headers: origin ? { origin } : {} }, res, reject);
  });
}

const person = { email: 'reader@example.com', source: 'astro-website', website: '', formMs: 4200 };
const oldForm = { email: 'reader@example.com', source: 'astro-website' };

beforeEach(() => jest.clearAllMocks());

describe('screenPublicSignup', () => {
  test('a person on the website form passes', () => {
    expect(screenPublicSignup(person)).toEqual({ drop: false, reason: null });
    expect(screenPublicSignup({ ...person, source: 'out_of_area_waitlist' }).drop).toBe(false);
    expect(screenPublicSignup({ ...person, formMs: MIN_FORM_MS }).drop).toBe(false);
  });

  test('a filled hidden field drops the signup, whatever the source', () => {
    expect(screenPublicSignup({ ...person, website: 'http://spam.example' })).toEqual({ drop: true, reason: 'hidden_field' });
    expect(screenPublicSignup({ email: 'reader@example.com', source: 'public_form', website: 'x' }).reason).toBe('hidden_field');
    expect(screenPublicSignup({ ...person, website: 0 }).reason).toBe('hidden_field');
    expect(screenPublicSignup({ ...person, website: ['x'] }).reason).toBe('hidden_field');
  });

  test('a crafted hidden-field object is a drop, never a throw', () => {
    const crafted = { toString: 'not a function', valueOf: null };
    expect(screenPublicSignup({ ...person, website: crafted })).toEqual({ drop: true, reason: 'hidden_field' });
  });

  test('whitespace or null in the hidden field does not drop a person', () => {
    expect(screenPublicSignup({ ...person, website: '   ' }).drop).toBe(false);
    expect(screenPublicSignup({ ...person, website: null }).drop).toBe(false);
  });

  test('a form built before the check (no form time) passes from a browser on a fleet page', () => {
    expect(screenPublicSignup(oldForm, { origin: HUB })).toEqual({ drop: false, reason: null });
    expect(screenPublicSignup({ ...oldForm, source: 'out_of_area_waitlist' }, { origin: 'https://wavespestcontrol.com' }).drop).toBe(false);
  });

  test('no form time and no fleet Origin is a direct post: dropped', () => {
    expect(screenPublicSignup(oldForm)).toEqual({ drop: true, reason: 'no_form_timing' });
    expect(screenPublicSignup(oldForm, { origin: 'https://spam.example' }).reason).toBe('no_form_timing');
    expect(screenPublicSignup(oldForm, { origin: ['https://www.wavespestcontrol.com'] }).reason).toBe('no_form_timing');
    expect(screenPublicSignup({ ...oldForm, source: 'out_of_area_waitlist' }, { origin: '' }).reason).toBe('no_form_timing');
  });

  test('a form time faster than a person can type, or not a number, is dropped even from a fleet page', () => {
    expect(screenPublicSignup({ ...person, formMs: 0 }, { origin: HUB })).toEqual({ drop: true, reason: 'too_fast' });
    expect(screenPublicSignup({ ...person, formMs: MIN_FORM_MS - 1 }, { origin: HUB }).reason).toBe('too_fast');
    expect(screenPublicSignup({ ...person, formMs: '4200' }, { origin: HUB }).reason).toBe('too_fast');
    expect(screenPublicSignup({ ...person, formMs: Number.NaN }, { origin: HUB }).reason).toBe('too_fast');
    expect(screenPublicSignup({ ...person, formMs: null }, { origin: HUB }).reason).toBe('too_fast');
  });

  test('the new form with a person-speed time passes without an Origin check', () => {
    expect(screenPublicSignup(person).drop).toBe(false);
  });

  test('other sources need no form time (the portal form, call signups)', () => {
    expect(screenPublicSignup({ email: 'reader@example.com', source: 'public_form' }).drop).toBe(false);
    expect(screenPublicSignup({ email: 'reader@example.com' }).drop).toBe(false);
    expect(screenPublicSignup(undefined).drop).toBe(false);
  });

  test('the log label never echoes free text', () => {
    expect(sourceLabel(person)).toBe('astro-website');
    expect(sourceLabel({ source: 'evil\nline' })).toBe('other');
    expect(sourceLabel(null)).toBe('other');
  });
});

describe('POST /subscribe with the bot check', () => {
  test('a person: row + confirmation email, normal answer', async () => {
    const r = await post(person);
    expect(r).toEqual({ status: 200, body: { success: true, pending: true } });
    expect(subscribeOrResubscribe).toHaveBeenCalledTimes(1);
    expect(sendConfirmationEmail).toHaveBeenCalledTimes(1);
  });

  test('a form built before the check, from a fleet page: row + email as before', async () => {
    const r = await post(oldForm, HUB);
    expect(r.body).toEqual({ success: true, pending: true });
    expect(subscribeOrResubscribe).toHaveBeenCalledTimes(1);
    expect(sendConfirmationEmail).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['hidden field', { ...person, website: 'http://spam.example' }, HUB, 'hidden_field'],
    ['direct post', oldForm, null, 'no_form_timing'],
    ['too fast', { ...person, formMs: 120 }, HUB, 'too_fast'],
  ])('%s: no row, no email, the same answer, one log line without the address', async (_n, body, origin, reason) => {
    const r = await post(body, origin);
    expect(r).toEqual({ status: 200, body: { success: true, pending: true } });
    expect(subscribeOrResubscribe).not.toHaveBeenCalled();
    expect(sendConfirmationEmail).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledTimes(1);
    const line = logger.info.mock.calls[0][0];
    expect(line).toContain(`reason=${reason}`);
    expect(line).not.toContain('reader@example.com');
  });

  test('a bad or missing address gets the same 400 whether or not the bot check would drop it', async () => {
    const bot = await post({ email: 'not-an-email', source: 'astro-website', website: 'x' }, null);
    const personBad = await post({ ...person, email: 'not-an-email' });
    expect(bot).toEqual({ status: 400, body: { error: 'valid email required' } });
    expect(personBad).toEqual(bot);
    expect(await post({ source: 'astro-website' }, null)).toEqual({ status: 400, body: { error: 'email required' } });
    // A crafted non-string address is a 400, never a throw (500).
    const crafted = { toString: 'not a function', valueOf: null };
    expect(await post({ ...person, email: crafted })).toEqual({ status: 400, body: { error: 'valid email required' } });
    expect(await post({ ...person, email: ['reader@example.com'] })).toEqual({ status: 400, body: { error: 'valid email required' } });
    expect(subscribeOrResubscribe).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
  });

  test('the portal form source is unchanged: no form time or Origin needed', async () => {
    const r = await post({ email: 'reader@example.com', source: 'public_form' }, null);
    expect(r.body).toEqual({ success: true, pending: true });
    expect(subscribeOrResubscribe).toHaveBeenCalledTimes(1);
  });
});

describe('POST /subscribe Cloudflare Turnstile guard (owner 2026-12-14)', () => {
  const ORIG_SECRET = process.env.TURNSTILE_SECRET_KEY;
  const ORIG_GATE = process.env.GATE_NEWSLETTER_TURNSTILE;
  const ORIG_FETCH = global.fetch;

  const WIDGETS = JSON.stringify([
    { secret: 'secret-hub', domains: ['wavespestcontrol.com', 'parrishpestcontrol.com'] },
    { secret: 'secret-spoke', domains: ['sarasotaflpestcontrol.com'] },
  ]);

  beforeEach(() => {
    process.env.TURNSTILE_SECRET_KEY = WIDGETS;
    process.env.GATE_NEWSLETTER_TURNSTILE = 'true';
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ success: true, hostname: 'www.wavespestcontrol.com' }),
    }));
  });

  afterEach(() => {
    if (ORIG_SECRET === undefined) delete process.env.TURNSTILE_SECRET_KEY;
    else process.env.TURNSTILE_SECRET_KEY = ORIG_SECRET;
    if (ORIG_GATE === undefined) delete process.env.GATE_NEWSLETTER_TURNSTILE;
    else process.env.GATE_NEWSLETTER_TURNSTILE = ORIG_GATE;
    global.fetch = ORIG_FETCH;
  });

  test('blocks missing token with 403 and sends no row or confirmation email (website + portal sources)', async () => {
    for (const [body, origin] of [
      [person, HUB],
      [{ email: 'reader@example.com', source: 'public_form' }, 'https://portal.wavespestcontrol.com'],
      [{ email: 'reader@example.com', source: 'newsletter_archive' }, 'https://portal.wavespestcontrol.com'],
      [{ email: 'reader@example.com' }, HUB],
    ]) {
      jest.clearAllMocks();
      const r = await post(body, origin);
      expect(r).toEqual({ status: 403, body: { error: 'Verification failed. Please try again.' } });
      expect(subscribeOrResubscribe).not.toHaveBeenCalled();
      expect(sendConfirmationEmail).not.toHaveBeenCalled();
      expect(global.fetch).not.toHaveBeenCalled();
      const line = logger.info.mock.calls[0][0];
      expect(line).toContain('turnstile missing_token');
      expect(line).not.toContain('reader@example.com');
    }
  });

  test('blocks rejected, malformed, and unmapped-host tokens with 403 and never logs raw body.domain PII', async () => {
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ success: false, 'error-codes': ['invalid-input-response'] }),
    }));
    const rejected = await post({ ...person, turnstile_token: 'bad_tok' }, HUB);
    expect(rejected.status).toBe(403);
    expect(subscribeOrResubscribe).not.toHaveBeenCalled();
    expect(sendConfirmationEmail).not.toHaveBeenCalled();

    const oversized = await post({ ...person, turnstile_token: 'x'.repeat(2049) }, HUB);
    expect(oversized.status).toBe(403);
    expect(subscribeOrResubscribe).not.toHaveBeenCalled();

    jest.clearAllMocks();
    const bodyDomainSpoof = await post(
      { ...person, domain: 'secret-customer@example.com', turnstile_token: 'tok_ok' },
      null,
    );
    expect(bodyDomainSpoof.status).toBe(403);
    expect(subscribeOrResubscribe).not.toHaveBeenCalled();
    const allLogs = JSON.stringify([
      ...logger.info.mock.calls,
      ...logger.warn.mock.calls,
      ...logger.error.mock.calls,
    ]);
    expect(allLogs).not.toContain('secret-customer@example.com');
    expect(allLogs).not.toContain('reader@example.com');

    jest.clearAllMocks();
    const userinfoOrigin = await post(
      { ...person, turnstile_token: 'tok_ok' },
      'https://secret-origin@wavespestcontrol.com',
    );
    expect(userinfoOrigin.status).toBe(403);
    expect(subscribeOrResubscribe).not.toHaveBeenCalled();
    const originLogs = JSON.stringify([...logger.info.mock.calls, ...logger.warn.mock.calls]);
    expect(originLogs).not.toContain('secret-origin');

    jest.clearAllMocks();
    const untrustedHostOrigin = await post(
      { ...person, turnstile_token: 'tok_ok' },
      'https://jane-doe-9415551234.evil.example',
    );
    expect(untrustedHostOrigin.status).toBe(403);
    expect(subscribeOrResubscribe).not.toHaveBeenCalled();
    const untrustedLogs = JSON.stringify([...logger.info.mock.calls, ...logger.warn.mock.calls]);
    expect(untrustedLogs).not.toContain('jane-doe-9415551234');
    expect(untrustedLogs).not.toContain('evil.example');
  });

  test('allows verified turnstile_token and cf-turnstile-response fallback for hub, spoke, and portal hosts', async () => {
    const r1 = await post({ ...person, turnstile_token: 'valid_hub_tok' }, HUB);
    expect(r1).toEqual({ status: 200, body: { success: true, pending: true } });
    expect(subscribeOrResubscribe).toHaveBeenCalledTimes(1);
    expect(sendConfirmationEmail).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(String(global.fetch.mock.calls[0][1].body)).toContain('secret=secret-hub');

    jest.clearAllMocks();
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ success: true, hostname: 'portal.wavespestcontrol.com' }),
    }));
    const r2 = await post(
      { email: 'reader@example.com', source: 'newsletter_archive', turnstile_token: '   ', 'cf-turnstile-response': 'valid_portal_tok' },
      'https://portal.wavespestcontrol.com',
    );
    expect(r2).toEqual({ status: 200, body: { success: true, pending: true } });
    expect(subscribeOrResubscribe).toHaveBeenCalledTimes(1);
    expect(String(global.fetch.mock.calls[0][1].body)).toContain('response=valid_portal_tok');

    jest.clearAllMocks();
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ success: true, hostname: 'sarasotaflpestcontrol.com' }),
    }));
    const r3 = await post({ ...person, turnstile_token: 'valid_spoke_tok' }, 'https://sarasotaflpestcontrol.com');
    expect(r3).toEqual({ status: 200, body: { success: true, pending: true } });
    expect(String(global.fetch.mock.calls[0][1].body)).toContain('secret=secret-spoke');
  });

  test('fails open on Cloudflare siteverify outage (enforced=false) so real visitors are not blocked', async () => {
    global.fetch = jest.fn(async () => ({ ok: false, status: 503 }));
    const r = await post({ ...person, turnstile_token: 'tok_during_outage' }, HUB);
    expect(r).toEqual({ status: 200, body: { success: true, pending: true } });
    expect(subscribeOrResubscribe).toHaveBeenCalledTimes(1);
    expect(sendConfirmationEmail).toHaveBeenCalledTimes(1);
  });

  test('shadow-logs without blocking when GATE_NEWSLETTER_TURNSTILE is off (even if GATE_LEAD_TURNSTILE is on)', async () => {
    delete process.env.GATE_NEWSLETTER_TURNSTILE;
    const prevLead = gates.leadTurnstile;
    gates.leadTurnstile = true;
    try {
      const r = await post(person, HUB);
      expect(r).toEqual({ status: 200, body: { success: true, pending: true } });
      expect(subscribeOrResubscribe).toHaveBeenCalledTimes(1);
      expect(logger.info.mock.calls.some(([msg]) => String(msg).includes('turnstile missing_token') && String(msg).includes('gate=false'))).toBe(true);
    } finally {
      gates.leadTurnstile = prevLead;
    }
  });

  test('honeypot drop short-circuits before calling Turnstile siteverify', async () => {
    const r = await post({ ...person, website: 'http://bot.example', turnstile_token: 'tok_x' }, HUB);
    expect(r).toEqual({ status: 200, body: { success: true, pending: true } });
    expect(global.fetch).not.toHaveBeenCalled();
    expect(subscribeOrResubscribe).not.toHaveBeenCalled();
  });
});
