// Personalized review-ask drafter: verification rules + fallback contract.
// The lane AUTO-SENDS (owner ruling 2026-07-30), so the deterministic verifier
// is the last line between a bad draft and a customer — every rule gets a test.
const mockDispatch = jest.fn();
const mockGates = { reviewAskPersonalized: false };
const mockGetRecentCalls = jest.fn(async () => []);

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/llm/call', () => ({ dispatchWithFallback: (...a) => mockDispatch(...a) }));
jest.mock('../config/feature-gates', () => ({ isEnabled: (g) => !!mockGates[g], gates: mockGates }));
jest.mock('../services/context-aggregator', () => {
  const mod = { getRecentCalls: (...a) => mockGetRecentCalls(...a) };
  mod.redactAccessCodes = (s) => s;
  return mod;
});

const db = require('../models/db');
const Drafter = require('../services/review-ask-drafter');

const CUSTOMER = { id: 'cust-1', first_name: 'Aaron', last_name: 'Boss' };
// One-segment budget (owner spec 2026-08-06) + SMS brand ruling (2026-09-28 / 11-04):
// pre-render ≤145 chars, rendered preview fits a single GSM segment, "Waves" only, no owner name.
const CLEAN_BODY = "Hi Aaron, it's Waves - centipedes backing off? Drop a quick review: {review_url}";

function mockDb(smsRows = []) {
  db.mockImplementation(() => ({
    where() { return this; },
    orderBy() { return this; },
    limit() { return this; },
    async select() { return smsRows; },
  }));
}

beforeEach(() => {
  mockDispatch.mockReset();
  mockGetRecentCalls.mockReset().mockResolvedValue([]);
  mockGates.reviewAskPersonalized = true;
  mockDb();
});

describe('verifyDraftBody — the auto-send safety net', () => {
  const verify = (body) => Drafter.verifyDraftBody(body, { firstName: 'Aaron' });

  test('#5511 GitHub r1: neutral wording is enforced in code, not only the prompt', () => {
    expect(verify('Aaron, if we earned it, mind dropping a review? {review_url}')).toBe('satisfaction_condition');
    expect(verify("Aaron, mind dropping a review? {review_url} Reply if anything's off.")).toBe('office_phrase');
    expect(verify('Aaron, text me instead of posting if something is wrong: {review_url}')).toBe('steers_from_review');
    expect(Drafter.verifyEmailIntro('Aaron, if you were happy with the visit, a review would help.', { firstName: 'Aaron' })).toBe('satisfaction_condition');
    // Owner ruling 2026-12-01 (supersedes 2026-10-01): customer SMS must NOT say "Google review".
    expect(verify('Aaron, would you leave us a review? {review_url}')).toBeNull();
    expect(verify('Aaron, would you leave us a Google review? {review_url}')).toBe('mentions_google_review');
    // #5524 r10: a condition on how the visit went is a satisfaction condition too (even without the word "review").
    expect(verify('Aaron, if everything looks good, would you leave a review? {review_url}')).toBe('satisfaction_condition');
    expect(verify('Aaron, if all went well, share how it went here: {review_url}')).toBe('satisfaction_condition');
    expect(verify('Aaron, if you get a chance, mind sharing how it went? {review_url}')).toBeNull();
    // #5524 r14: deserve / merit wording is a satisfaction condition too.
    expect(verify('Aaron, if you think we deserve it, would you leave a review? {review_url}')).toBe('satisfaction_condition');
    // #5524 r11: email intro still names a Google review.
    expect(Drafter.verifyEmailIntro('Hi Aaron, thanks for having us out. Would you leave us a review?', { firstName: 'Aaron' })).toBe('missing_google_review');
    // #5511 GitHub r2: the condition and the ask split across sentences.
    expect(Drafter.verifyEmailIntro('Hi Aaron, thanks for having us. If anything still looks off, just reply. Otherwise leave a Google review.', { firstName: 'Aaron' })).toBe('steers_from_review');
    expect(verify("Aaron, text me if something's not right. Review link: {review_url}")).toBe('steers_from_review');
  });

  test('a clean grounded draft passes', () => {
    expect(verify(CLEAN_BODY)).toBeNull();
  });

  test('rejects empty and over-length bodies', () => {
    expect(verify('')).toBe('empty');
    expect(verify(`Aaron {review_url} ${'x'.repeat(430)}`)).toBe('too_long');
  });

  test('requires the {review_url} placeholder exactly once', () => {
    expect(verify('Hi Aaron, thanks for having us out! Reply here anytime.')).toBe('missing_link');
    expect(verify('Hi Aaron {review_url} and also {review_url}')).toBe('duplicate_link');
  });

  test('rejects emojis', () => {
    expect(verify('Hi Aaron 🎉 review us: {review_url}')).toBe('emoji');
  });

  test('rejects dollar amounts, incentives, and rating coaching', () => {
    expect(verify('Hi Aaron, your $209 service: {review_url}')).toBe('banned_phrase');
    expect(verify('Hi Aaron, leave a review for a free treatment: {review_url}')).toBe('banned_phrase');
    expect(verify('Hi Aaron, give us 5 stars: {review_url}')).toBe('banned_phrase');
    expect(verify('Hi Aaron, we guarantee results: {review_url}')).toBe('banned_phrase');
  });

  test('rejects every incentive flavor, not just "free" (Google policy)', () => {
    expect(verify("Hi Aaron, leave a review and we'll send a gift card: {review_url}")).toBe('banned_phrase');
    expect(verify('Hi Aaron, review us for a reward: {review_url}')).toBe('banned_phrase');
    expect(verify('Hi Aaron, a review earns account credit: {review_url}')).toBe('banned_phrase');
    expect(verify('Hi Aaron, complimentary treatment for a review: {review_url}')).toBe('banned_phrase');
    expect(verify('Hi Aaron, review us in exchange for goodies: {review_url}')).toBe('banned_phrase');
  });

  test('rejects fixed drying / re-entry time claims (site-compliance)', () => {
    expect(verify('Hi Aaron, hope everything dried well: {review_url}')).toBe('banned_phrase');
    expect(verify('Hi Aaron, you can re-enter anytime: {review_url}')).toBe('banned_phrase');
    expect(verify('Hi Aaron, all set after 30 minutes: {review_url}')).toBe('banned_phrase');
    expect(verify('Hi Aaron, wait 2 hours then enjoy the yard: {review_url}')).toBe('banned_phrase');
  });

  test('rejects any raw URL beyond the {review_url} placeholder', () => {
    expect(verify('Hi Aaron, see https://example.com and {review_url}')).toBe('raw_url');
    expect(verify('Hi Aaron, visit www.wavespest.com or {review_url}')).toBe('raw_url');
    expect(verify('Hi Aaron, check wavespestcontrol.com then {review_url}')).toBe('raw_url');
  });

  test('rejects a rendered body over the 1-segment cadence cap (owner spec 2026-08-06)', () => {
    // 130 chars pre-render passes the char ceiling, but with the ~43-char
    // rendered link it exceeds one GSM segment (160 chars) — reject.
    const filler = 'We really appreciate you welcoming our crew and trusting the process. '.repeat(2);
    const body = `Hi Aaron, ${filler.slice(0, 107)} {review_url}`;
    expect(body.length).toBeLessThanOrEqual(145);
    expect(verify(body)).toBe('too_many_segments');
  });

  test('rejects site-compliance language (safe / non-toxic / EPA)', () => {
    expect(verify('Hi Aaron, our safe treatments: {review_url}')).toBe('banned_phrase');
    expect(verify('Hi Aaron, non-toxic barrier: {review_url}')).toBe('banned_phrase');
    expect(verify('Hi Aaron, EPA approved: {review_url}')).toBe('banned_phrase');
  });

  test('"feel free to reply" is NOT an incentive', () => {
    expect(verify('Hi Aaron, quick review here, feel free to reply too - {review_url}')).toBeNull();
  });

  test('rejects unrendered placeholders other than the link', () => {
    expect(verify('Hi Aaron ({first}), review us: {review_url}')).toBe('stray_placeholder');
  });

  test('requires the customer first name', () => {
    expect(verify('Hey there, quick review? {review_url}')).toBe('missing_name');
  });
});

describe('etCalendarDayOf — pg date-only values stay on their ET calendar day', () => {
  const { etCalendarDayOf, etCalendarDaysBetween } = Drafter.__private;

  test('a YYYY-MM-DD string is taken literally, not shifted through UTC', () => {
    expect(etCalendarDayOf('2026-07-27')).toBe('2026-07-27');
    // Same-day step-0: service date 07-27, drafting at 2 PM ET on 07-27 → 0 days.
    expect(etCalendarDaysBetween('2026-07-27', new Date('2026-07-27T14:00:00-04:00'))).toBe(0);
  });

  test('a pg DATE deserialized as UTC-midnight Date is taken literally', () => {
    const pgDate = new Date('2026-07-27T00:00:00.000Z'); // 8 PM ET on 07-26 as a timestamp
    expect(etCalendarDayOf(pgDate)).toBe('2026-07-27');
    expect(etCalendarDaysBetween(pgDate, new Date('2026-07-27T14:00:00-04:00'))).toBe(0);
  });

  test('a real timestamp still converts through the ET wall clock', () => {
    // 11 PM ET on 07-26 (03:00Z on 07-27) is ET calendar day 07-26.
    expect(etCalendarDayOf(new Date('2026-07-27T03:00:00.000Z'))).toBe('2026-07-26');
  });
});

describe('draftAskBody — gating + fallback contract', () => {
  test('gate off → null, and no model call is made', async () => {
    mockGates.reviewAskPersonalized = false;
    expect(await Drafter.draftAskBody({ customer: CUSTOMER })).toBeNull();
    expect(mockDispatch).not.toHaveBeenCalled();
  });

  test('gate on → grounded draft comes back verified; rules in SYSTEM, history in text, bounded timeout', async () => {
    mockGetRecentCalls.mockResolvedValue([
      { direction: 'inbound', call_summary: 'Aaron called about centipedes and millipedes swarming the front entry.', transcript: 'Caller: they are all over the driveway…' },
    ]);
    mockDb([{ direction: 'outbound', message_body: 'Your estimate is ready', created_at: new Date() }]);
    mockDispatch.mockResolvedValue({ ok: true, text: CLEAN_BODY });

    const body = await Drafter.draftAskBody({
      customer: CUSTOMER,
      recipientFirstName: 'Aaron',
      serviceType: 'Quarterly Pest Control',
      techName: 'Adam',
      sequenceStep: 1,
      serviceDate: new Date(Date.now() - 3 * 86400000),
    });

    expect(body).toBe(CLEAN_BODY);
    const payload = mockDispatch.mock.calls[0][1];
    // Untrusted history rides ONLY the user text; the fixed rules ride system.
    expect(payload.text).toContain('centipedes and millipedes swarming');
    expect(payload.text).toContain('NEWEST CALL TRANSCRIPT');
    expect(payload.text).not.toContain('RULES (all mandatory)');
    expect(payload.system).toContain('follow-up text a few days after service');
    expect(payload.system).toContain('RULES (all mandatory)');
    expect(payload.timeoutMs).toBe(45000);
    // The policy is the two-provider customerCopy lane.
    expect(mockDispatch.mock.calls[0][0]).toBe(require('../config/models').TEXT_POLICIES.customerCopy);
  });

  test('no technician on the visit → the facts block carries no Technician line and never invents a name', async () => {
    mockGetRecentCalls.mockResolvedValue([]);
    mockDb([]);
    mockDispatch.mockResolvedValue({ ok: true, text: CLEAN_BODY });
    await Drafter.draftAskBody({
      customer: CUSTOMER,
      recipientFirstName: 'Aaron',
      serviceType: 'Quarterly Pest Control',
      techName: null,
      sequenceStep: 1,
    });
    const payload = mockDispatch.mock.calls[0][1];
    expect(payload.text).not.toMatch(/Technician:/);
    expect(payload.text).not.toMatch(/\bAdam\b/);
  });

  test('smart punctuation is normalized to GSM before verification', async () => {
    mockDispatch.mockResolvedValue({ ok: true, text: 'Hi Aaron — hope the ants are gone… Quick review: {review_url}.' });
    const body = await Drafter.draftAskBody({ customer: CUSTOMER, recipientFirstName: 'Aaron' });
    expect(body).toBe('Hi Aaron - hope the ants are gone... Quick review: {review_url}.');
  });

  test('a draft that fails verification falls back to null (template sends instead)', async () => {
    mockDispatch.mockResolvedValue({ ok: true, text: 'Hi Aaron! 🎉 {review_url}' });
    expect(await Drafter.draftAskBody({ customer: CUSTOMER })).toBeNull();
  });

  test('both providers down → null, never a throw', async () => {
    mockDispatch.mockResolvedValue({ ok: false, reason: 'unavailable' });
    expect(await Drafter.draftAskBody({ customer: CUSTOMER })).toBeNull();
  });

  test('an unexpected error inside drafting → null, never a throw', async () => {
    mockGetRecentCalls.mockRejectedValue(new Error('pg down'));
    expect(await Drafter.draftAskBody({ customer: CUSTOMER })).toBeNull();
  });
});

describe('verifyEmailIntro — the email opener safety net', () => {
  const verify = (body) => Drafter.verifyEmailIntro(body, { firstName: 'Aaron' });
  const CLEAN_INTRO = 'Hi Aaron, hope the centipedes are finally backing off at the entryway since our visit. A quick Google review would mean a lot to our small crew.';

  test('a clean grounded intro passes', () => {
    expect(verify(CLEAN_INTRO)).toBeNull();
  });

  test('rejects empty and over-length intros', () => {
    expect(verify('')).toBe('empty');
    expect(verify(`Aaron ${'x'.repeat(460)}`)).toBe('too_long');
  });

  test('rejects ANY link or placeholder — the CTA button owns the review link', () => {
    expect(verify('Aaron, review us at https://g.page/waves')).toBe('raw_url');
    expect(verify('Aaron, review us at waves.com')).toBe('raw_url');
    expect(verify('Aaron, click {review_url} below')).toBe('stray_placeholder');
    expect(verify('Aaron, click {{intro_paragraph}} below')).toBe('stray_placeholder');
  });

  test('shares the SMS banned list (incentives, compliance words, star coaching)', () => {
    expect(verify('Aaron, leave a review for a free treatment')).toBe('banned_phrase');
    expect(verify('Aaron, our products are safe for pets')).toBe('banned_phrase');
    expect(verify('Aaron, give us 5 stars')).toBe('banned_phrase');
  });

  test('requires the customer first name and rejects emoji', () => {
    expect(verify('Hope the ants are gone, quick review below?')).toBe('missing_name');
    expect(verify('Aaron, thanks! \u{1F41C}')).toBe('emoji');
  });
});

describe('draftEmailIntro — gating + fallback contract', () => {
  const CLEAN_INTRO = 'Hi Aaron, hope the centipedes are finally backing off at the entryway since our visit. A quick Google review would mean a lot to our small crew.';

  test('gate off → null, and no model call is made', async () => {
    mockGates.reviewAskPersonalized = false;
    expect(await Drafter.draftEmailIntro({ customer: CUSTOMER })).toBeNull();
    expect(mockDispatch).not.toHaveBeenCalled();
  });

  test('gate on → verified intro comes back; rules ride SYSTEM, history rides text', async () => {
    mockDispatch.mockResolvedValue({ ok: true, text: CLEAN_INTRO });
    const out = await Drafter.draftEmailIntro({ customer: CUSTOMER, recipientFirstName: 'Aaron', serviceType: 'Pest Control', techName: 'Adam' });
    expect(out).toBe(CLEAN_INTRO);
    const args = mockDispatch.mock.calls[0][1];
    expect(args.system).toMatch(/do NOT include any link/i);
    expect(args.text).toMatch(/^CUSTOMER HISTORY/);
    expect(args.timeoutMs).toBeGreaterThan(0);
  });

  test('line breaks in the model output collapse to one paragraph', async () => {
    mockDispatch.mockResolvedValue({ ok: true, text: 'Hi Aaron, thanks for having us out.\n\nA quick Google review below would mean a lot.' });
    const out = await Drafter.draftEmailIntro({ customer: CUSTOMER, recipientFirstName: 'Aaron' });
    expect(out).toBeTruthy();
    expect(out).not.toMatch(/\n/);
  });

  test('an intro that fails verification falls back to null (template copy sends)', async () => {
    mockDispatch.mockResolvedValue({ ok: true, text: 'Aaron, here is a free re-treat if you review us' });
    expect(await Drafter.draftEmailIntro({ customer: CUSTOMER, recipientFirstName: 'Aaron' })).toBeNull();
  });

  test('both providers down → null, never a throw', async () => {
    mockDispatch.mockResolvedValue({ ok: false });
    expect(await Drafter.draftEmailIntro({ customer: CUSTOMER })).toBeNull();
  });
});

describe('draftEmailIntro — step-aware instruction (codex #3235 r1)', () => {
  const CLEAN_INTRO = 'Hi Aaron, thanks for having us out. A quick Google review would mean a lot to our small crew.';

  test('a Day-0 step (email fallback) is prompted as a right-after-the-visit email, not a follow-up', async () => {
    mockDispatch.mockResolvedValue({ ok: true, text: CLEAN_INTRO });
    const today = new Date().toISOString().slice(0, 10);
    await Drafter.draftEmailIntro({ customer: CUSTOMER, recipientFirstName: 'Aaron', sequenceStep: 0, serviceDate: today });
    const system = mockDispatch.mock.calls[0][1].system;
    expect(system).toMatch(/right after the visit/);
    expect(system).not.toMatch(/final follow-up/);
  });

  test('a later step keeps the final-follow-up instruction', async () => {
    mockDispatch.mockResolvedValue({ ok: true, text: CLEAN_INTRO });
    await Drafter.draftEmailIntro({ customer: CUSTOMER, recipientFirstName: 'Aaron', sequenceStep: 2 });
    expect(mockDispatch.mock.calls[0][1].system).toMatch(/final follow-up email/);
  });
});

describe('name matching is word-bounded (codex #3235 r7)', () => {
  test('a short name inside another word does not satisfy the name check', () => {
    expect(Drafter.verifyDraftBody('Hi there, all the ants are gone: {review_url}', { firstName: 'Al' })).toBe('missing_name');
    expect(Drafter.verifyEmailIntro('We always appreciate you. Reply if anything is off.', { firstName: 'Al' })).toBe('missing_name');
  });

  test('the name as its own word passes', () => {
    expect(Drafter.verifyDraftBody('Hi Al, ants gone? Quick review: {review_url}', { firstName: 'Al' })).toBeNull();
    expect(Drafter.verifyEmailIntro('Hi Al, thanks for having us out. A Google review would mean a lot.', { firstName: 'Al' })).toBeNull();
  });
});

describe('hyphenated fixed-time expressions are rejected (codex #3235 r14)', () => {
  test('digit and word-number hyphen forms are banned in both verifiers', () => {
    expect(Drafter.verifyEmailIntro('Hi Aaron, keep pets out for a 30-minute wait. Reply if anything is off.', { firstName: 'Aaron' })).toBe('banned_phrase');
    expect(Drafter.verifyEmailIntro('Hi Aaron, after thirty-minutes you are all set. Reply anytime.', { firstName: 'Aaron' })).toBe('banned_phrase');
    expect(Drafter.verifyDraftBody('Hi Aaron, 30-minute wait then enjoy: {review_url}', { firstName: 'Aaron' })).toBe('banned_phrase');
  });
});

describe('time-unit words are banned outright (codex #3235 r15 — closes the interval enumeration class)', () => {
  test('quarter-hour and any other unit mention rejects', () => {
    expect(Drafter.verifyEmailIntro('Hi Aaron, keep pets inside for a quarter-hour. Reply if anything is off.', { firstName: 'Aaron' })).toBe('banned_phrase');
    expect(Drafter.verifyEmailIntro('Hi Aaron, give it a few hours. Reply anytime.', { firstName: 'Aaron' })).toBe('banned_phrase');
    expect(Drafter.verifyDraftBody('Hi Aaron, back in an hour: {review_url}', { firstName: 'Aaron' })).toBe('banned_phrase');
  });
});

describe('scheme-less URLs detected generically (codex #3235 r16 — closes the TLD enumeration class)', () => {
  test('any dotted host with a path rejects, regardless of TLD', () => {
    expect(Drafter.verifyEmailIntro('Hi Aaron, see example.ai/review for details. Reply anytime.', { firstName: 'Aaron' })).toBe('raw_url');
    expect(Drafter.verifyEmailIntro('Hi Aaron, feedback.xyz/r/123 has it. Reply anytime.', { firstName: 'Aaron' })).toBe('raw_url');
    expect(Drafter.verifyDraftBody('Hi Aaron, maps.app.goo.gl/abc then {review_url}', { firstName: 'Aaron' })).toBe('raw_url');
  });

  test('ordinary prose with abbreviations still passes', () => {
    expect(Drafter.verifyEmailIntro('Hi Aaron, thanks for having us out, e.g. the lanai work. A Google review would mean a lot.', { firstName: 'Aaron' })).toBeNull();
  });
});

describe('deadline and access-instruction frames are banned (codex #3235 r17 — closes the timing-instruction class)', () => {
  test('clock times, until-deadlines, and pet-exclusion frames all reject', () => {
    expect(Drafter.verifyEmailIntro('Hi Aaron, keep pets inside until 3 PM. Reply anytime.', { firstName: 'Aaron' })).toBe('banned_phrase');
    expect(Drafter.verifyEmailIntro('Hi Aaron, wait until tomorrow then all set. Reply anytime.', { firstName: 'Aaron' })).toBe('banned_phrase');
    expect(Drafter.verifyDraftBody('Hi Aaron, stay off the lawn today: {review_url}', { firstName: 'Aaron' })).toBe('banned_phrase');
    expect(Drafter.verifyDraftBody('Hi Aaron, before letting the dogs out check with us: {review_url}', { firstName: 'Aaron' })).toBe('banned_phrase');
  });

  test('mentioning pets warmly (no instruction frame) still passes', () => {
    expect(Drafter.verifyEmailIntro('Hi Aaron, hope the pups are enjoying the yard again. A Google review would mean a lot.', { firstName: 'Aaron' })).toBeNull();
  });
});

describe('till/til variants reject (codex #3235 r18)', () => {
  test('each deadline connective form is banned in both verifiers', () => {
    expect(Drafter.verifyEmailIntro('Hi Aaron, avoid the lawn till tomorrow. Reply anytime.', { firstName: 'Aaron' })).toBe('banned_phrase');
    expect(Drafter.verifyEmailIntro('Hi Aaron, wait til tomorrow. Reply anytime.', { firstName: 'Aaron' })).toBe('banned_phrase');
    expect(Drafter.verifyDraftBody('Hi Aaron, wait until tomorrow: {review_url}', { firstName: 'Aaron' })).toBe('banned_phrase');
  });
});

describe('active owner rulings enforced in prompts and deterministic verifiers', () => {
  const verifySms = (body, opts = {}) => Drafter.verifyDraftBody(body, { firstName: 'Aaron', ...opts });
  const verifyEmail = (body, opts = {}) => Drafter.verifyEmailIntro(body, { firstName: 'Aaron', ...opts });

  test('ruling 1 (Oct 5): rejects "You texted that..." and interaction readbacks in SMS and email verifiers', () => {
    for (const bad of [
      'Hi Aaron, you texted that ants were by the door. Google review: {review_url}',
      'Hi Aaron, you emailed us about the lanai. Quick Google review: {review_url}',
      'Hi Aaron, you e-mailed about spiders. Quick Google review: {review_url}',
      'Hi Aaron, you called about ants in the kitchen. Google review: {review_url}',
      'Hi Aaron, you called in about wasps. Quick Google review: {review_url}',
      'Hi Aaron, you messaged us about roaches. Quick Google review: {review_url}',
      'Hi Aaron, you wrote that the gate was open. Google review: {review_url}',
      'Hi Aaron, you mentioned that ants were back. Google review: {review_url}',
      'Hi Aaron, you said that roaches were in the pantry. Google review: {review_url}',
      'Hi Aaron, you said you saw ants by the patio. Google review: {review_url}',
      "Hi Aaron, you'd texted about the back door. Google review: {review_url}",
      'Hi Aaron, you told us that spiders were back. Google review: {review_url}',
      'Hi Aaron, you were home and we spoke during the visit. Google review: {review_url}',
      "Hi Aaron, you weren't home today. Quick Google review: {review_url}",
      'Hi Aaron, per your text about ants: quick Google review: {review_url}',
      'Hi Aaron, our records show ants by the door. Google review: {review_url}',
    ]) {
      expect(verifySms(bad)).toBe('record_readback');
    }

    expect(verifyEmail('Hi Aaron, you texted that ants were by the back door. A Google review would mean a lot.')).toBe('record_readback');
    expect(verifyEmail('Hi Aaron, you were home and we spoke during the visit. A Google review would mean a lot.')).toBe('record_readback');

    // Legitimate natural check-ins and thank-yous do not false-positive.
    expect(verifySms("Hi Aaron, it's Waves - good talking with you! Quick review: {review_url}")).toBeNull();
    expect(verifySms("Hi Aaron, it's Waves - sorry we missed you! Quick review: {review_url}")).toBeNull();
    expect(verifySms('Hi Aaron, centipedes backing off at the entry? Quick review: {review_url}')).toBeNull();
    expect(verifyEmail('Hi Aaron, thanks for your call earlier about the entryway. A Google review would mean a lot.')).toBeNull();
  });

  test('ruling 2 (Nov 4): customer SMS says "Waves" only; emails allow "Waves Pest Control" but ban wrong names', () => {
    for (const bad of [
      "Hi Aaron, it's Waves Pest Control - ants gone? Google review: {review_url}",
      'Hi Aaron, thanks from waves pest control! Quick Google review: {review_url}',
      'Hi Aaron, Waves Pest Control & Lawn Care here. Google review: {review_url}',
      'Hi Aaron, thanks from Waves Lawn & Pest! Quick Google review: {review_url}',
      'Hi Aaron, Waves Lawn and Pest - quick Google review: {review_url}',
      'Hi Aaron, thanks from Waves Pest & Lawn! Quick Google review: {review_url}',
    ]) {
      expect(verifySms(bad)).toBe('sms_brand_name');
    }

    expect(verifySms("Hi Aaron, it's Waves - centipedes backing off? Quick review: {review_url}")).toBeNull();
    expect(verifySms('Hi Aaron, thanks from Waves! Quick review: {review_url}')).toBeNull();

    // Emails may use "Waves Pest Control", never wrong legacy names.
    expect(verifyEmail('Hi Aaron, thanks for having Waves Pest Control out. A Google review would mean a lot.')).toBeNull();
    expect(verifyEmail('Hi Aaron, thanks from Waves Pest Control & Lawn Care. A Google review would mean a lot.')).toBe('wrong_brand_name');
    expect(verifyEmail('Hi Aaron, thanks from Waves Lawn & Pest. A Google review would mean a lot.')).toBe('wrong_brand_name');
  });

  test('ruling 3 (Sep 26/28): rejects owner name "Adam", person senders, and SMS sign-offs while allowing customers named Adam', () => {
    expect(verifySms('Hi Aaron, Adam here - centipedes backing off? Quick Google review: {review_url}')).toBe('owner_name');
    expect(verifySms("Hi Aaron, it's Adam from Waves - ants gone? Google review: {review_url}")).toBe('owner_name');
    expect(verifySms('Hi Aaron, ants backing off? Quick Google review: {review_url} - Adam')).toBe('owner_name');
    // Even if techName is Adam or Matt, company-voice SMS stays "Waves" only.
    expect(verifySms('Hi Aaron, Adam here - ants gone? Quick Google review: {review_url}', { techName: 'Adam' })).toBe('owner_name');
    expect(verifySms('Hi Aaron, Adam here - ants gone? Quick Google review: {review_url}', { techName: 'Matt' })).toBe('owner_name');
    expect(verifySms('Hi Aaron, Matt here - ants gone? Quick Google review: {review_url}', { techName: 'Matt' })).toBe('person_sender');
    expect(verifySms("Hi Aaron, it's matt from waves. Quick Google review: {review_url}", { techName: 'Matt' })).toBe('person_sender');
    expect(verifySms('Hi Aaron, ants gone? Quick Google review: {review_url} - Matt')).toBe('sms_signature');
    expect(verifySms('Hi Aaron, ants gone? Quick Google review: {review_url} - Matt, Waves')).toBe('sms_signature');
    expect(verifySms('Hi Aaron, ants gone? Quick Google review: {review_url} - Waves')).toBe('sms_signature');
    expect(verifySms('Hi Aaron, ants gone? Quick Google review: {review_url}\nThanks,\nMatt')).toBe('sms_signature');

    // A customer whose own first name is Adam can still be greeted once, but never signed/introduced as Adam.
    expect(verifySms("Hi Adam, it's Waves - centipedes backing off? Quick review: {review_url}", { firstName: 'Adam' })).toBeNull();
    expect(verifySms("Hi Adam-Lee, it's Waves - ants gone? Quick review: {review_url}", { firstName: 'Adam-Lee' })).toBeNull();
    expect(verifySms('Hi Adam, Adam here - ants gone? Quick Google review: {review_url}', { firstName: 'Adam' })).toBe('owner_name');
    expect(verifySms('Hi Adam, ants gone? Quick Google review: {review_url} - Adam', { firstName: 'Adam' })).toBe('owner_name');

    // Email intro also rejects owner name unless greeting a customer named Adam.
    expect(verifyEmail("Hi Aaron, Adam here from Waves. A Google review would mean a lot.")).toBe('owner_name');
    expect(verifyEmail('Hi Adam, thanks for having us out. A Google review would mean a lot.', { firstName: 'Adam' })).toBeNull();
  });

  test('draftAskBody & draftEmailIntro prompts drop owner-name bias and state all 3 rulings; draftAskBody rejects Adam on Tech #2 visits', async () => {
    const { buildSystemPrompt, buildEmailIntroSystemPrompt } = Drafter.__private;
    const smsPrompt = buildSystemPrompt('followup');
    expect(smsPrompt).not.toMatch(/Adam,\s*the owner|usually also the technician/i);
    expect(smsPrompt).toContain('"Waves" ONLY');
    expect(smsPrompt).toContain('Waves Pest Control');
    expect(smsPrompt).toContain('You texted that');
    expect(smsPrompt).toContain('You were home');

    const emailPrompt = buildEmailIntroSystemPrompt('followup');
    expect(emailPrompt).not.toMatch(/Adam,\s*the owner|usually also the technician/i);
    expect(emailPrompt).toContain('You texted that');

    // Tech #2 visit: if the model hallucinates "Adam here", draftAskBody falls back to null.
    mockDispatch.mockResolvedValueOnce({ ok: true, text: 'Hi Aaron, Adam here - ants gone? Quick Google review: {review_url}' });
    expect(await Drafter.draftAskBody({ customer: CUSTOMER, recipientFirstName: 'Aaron', techName: 'Matt Jones', sequenceStep: 1 })).toBeNull();
  });
});
