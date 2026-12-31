/**
 * What stops an automatic "Suggested reply" draft on an inbound text: a text
 * only a person should answer, a text that needs no reply, and the daily
 * spend limit. The hold runs against the drafter's real wording rules.
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../models/db', () => Object.assign(jest.fn(), { raw: jest.fn() }));
jest.mock('../services/llm-cost', () => ({ laneCosts: jest.fn() }));
jest.mock('../services/llm/call', () => ({ dispatchWithFallback: jest.fn() }));
jest.mock('../middleware/public-llm-shared-cap', () => ({ consumeSharedDailyCap: jest.fn() }));

const { laneCosts } = require('../services/llm-cost');
const { routeEstimateOrCustomerReply, deliveryModeUnlessHeld, _test } = require('../services/estimate-conversion-agent');
const { consumeSharedDailyCap } = require('../middleware/public-llm-shared-cap');
const { dispatchWithFallback } = require('../services/llm/call');
const { personShouldAnswer } = require('../services/sms-person-check');
const { reserveDraft } = require('../services/sms-draft-spend');
const db = require('../models/db');

const PHONE = '+19415550123';
// sms_log as the hold reads it: this customer's inbound rows since a date, with no row limit.
function smsLog(rows) {
  const seen = {};
  db.mockImplementation(() => {
    const q = {
      where: (a, op, since) => { if (typeof a === 'object') Object.assign(seen, a); else seen.since = since; return q; },
      orderBy: () => q,
      limit: () => { throw new Error('the hold must read all 3 days'); },
      select: async () => rows.filter((r) => r.direction === seen.direction && r.customer_id === seen.customer_id && r.created_at >= seen.since),
    };
    return q;
  });
}
const text = (message_body, minutesAgo, more) => ({ customer_id: 'c1', direction: 'inbound', from_phone: PHONE, message_body, created_at: new Date(Date.now() - minutesAgo * 60000), ...more });

describe('texts held for a person', () => {
  test.each([
    'My dog is throwing up since you sprayed the shrubs',
    'My cat ate some of the bait by the front door',
    'I have a rash after the treatment',
    'Adam never confirmed he came back to spray the lanai',
    'Nobody showed up yesterday',
    'You missed the back yard again',
    'Your tech broke my gate',
    'You charged me twice',
    'I want a refund',
    "I'm going to go ahead and cancel",
    'This is ridiculous, worst company ever',
    'You will hear from my lawyer',
    'The ants are back and nobody called me',
    'My dog got into the bait station',
    'My toddler touched the granules, is that safe',
    'I have a headache from the fumes',
    'The lawn is burned where you sprayed',
    'Your truck hit my mailbox',
    'Please end my plan',
    'We are switching to another company',
    'I want my money back',
    'I never agreed to that price',
    'I will see you in small claims',
    'I want to speak to a manager',
    'You guys are a scam',
  ])('%s', (body) => {
    expect(_test.needsPerson(body)).toBe(true);
  });

  test.each([
    'Do you spray inside too?',
    'Is the spray safe for my dog?',
    'Can we do Thursday morning instead?',
    'I need to cancel Tuesday, can we do Friday instead?',
    'There are still ants in the kitchen',
    'The roaches are back',
    'No problem, late morning works',
    'What time will the tech be here?',
    'Can the kids play outside after you treat?',
    'I paid by Zelle, did you get it?',
    'Would like to skip the inside this time',
  ])('drafts: %s', (body) => {
    expect(_test.needsPerson(body)).toBe(false);
  });

  describe('the drafter that also runs on every text', () => {
    const held = (body, mode = 'suggest') => deliveryModeUnlessHeld(mode, { customer: { id: 'c1' }, body });
    beforeEach(() => { dispatchWithFallback.mockReset().mockResolvedValue({ ok: true, json: { needs_person: false } }); });

    test('a complaint holds the household for 3 days, from either phone, however many texts followed', async () => {
      const later = Array.from({ length: 40 }, (_, i) => text('ok', i + 1));
      smsLog([...later, text('Nobody showed up yesterday', 60)]);
      expect(await held('Hello?')).toBe('shadow');
      smsLog([text('Nobody showed up yesterday', 60, { from_phone: '+19415550199' })]);
      expect(await held('Hello?', 'auto_send')).toBe('shadow');
      smsLog([text('Nobody showed up yesterday', 5 * 24 * 60)]);
      expect(await held('Hello?')).toBe('suggest');
    });

    test('the model check holds it too, and so does a check that cannot run', async () => {
      smsLog([]);
      dispatchWithFallback.mockResolvedValue({ ok: true, json: { needs_person: true } });
      expect(await held('Hello?')).toBe('shadow');
      db.mockImplementation(() => { throw new Error('db down'); });
      expect(await held('Hello?')).toBe('shadow');
    });

    test('with these drafts off, or for a silent draft, nothing is read or changed', async () => {
      db.mockReset();
      expect(await held('Nobody showed up', 'shadow')).toBe('shadow');
      const before = process.env.AGENT_REVIEW_LLM_DRAFTS;
      process.env.AGENT_REVIEW_LLM_DRAFTS = 'false';
      try { expect(await held('Nobody showed up')).toBe('suggest'); } finally {
        if (before === undefined) delete process.env.AGENT_REVIEW_LLM_DRAFTS; else process.env.AGENT_REVIEW_LLM_DRAFTS = before;
      }
      expect(db).not.toHaveBeenCalled();
      expect(dispatchWithFallback).not.toHaveBeenCalled();
    });
  });

  test('a pet that ate bait by the front door is not read as a quote question', () => {
    const routed = routeEstimateOrCustomerReply('My cat ate some of the bait by the front door', {
      customer: { id: 'c1' }, estimate: { id: 'e1', status: 'viewed' },
    });
    expect(routed.decision).toMatchObject({ intent: 'customer_issue_needs_review', suggestedMessage: null });
  });
});

describe('the model check for a person', () => {
  test.each([
    ['a clear no lets the draft go ahead', { ok: true, json: { needs_person: false } }, false],
    ['a yes holds it', { ok: true, json: { needs_person: true } }, true],
    ['a failed call holds it', { ok: false, json: { needs_person: false } }, true],
    ['an odd answer holds it', { ok: true, json: { needs_person: 'false' } }, true],
    ['no answer holds it', undefined, true],
  ])('%s', async (_label, response, held) => {
    dispatchWithFallback.mockResolvedValue(response);
    expect(await personShouldAnswer('Hello?', ['He never got out of the truck'])).toBe(held);
    expect(dispatchWithFallback.mock.calls.at(-1)[1].text).toContain('He never got out of the truck');
  });

  test('a thrown error holds it', async () => {
    dispatchWithFallback.mockRejectedValue(new Error('timeout'));
    expect(await personShouldAnswer('Do you spray inside?')).toBe(true);
  });
});

describe('texts that need no reply', () => {
  const decide = (body) => routeEstimateOrCustomerReply(body, { customer: { id: 'c1' } }).decision;
  const sent = (body) => [{ direction: 'outbound', body }, { direction: 'inbound', body: 'x' }];

  test('thanks after a notice is skipped; yes to our question is not', () => {
    expect(_test.noReplyNeeded(decide('Thanks!'), sent('Your visit is done for today.'))).toBe(true);
    expect(_test.noReplyNeeded(decide('Thanks!'), sent('Your visit is done for today. Reply STOP to opt out.'))).toBe(true);
    expect(_test.noReplyNeeded(decide('Yes'), sent('Does Tuesday at 9 work?'))).toBe(false);
    expect(_test.noReplyNeeded(decide('Yes'), sent('Please confirm Tuesday.'))).toBe(false);
    expect(_test.noReplyNeeded(decide('Do you spray inside?'), sent('Your visit is done for today.'))).toBe(false);
  });
});

describe('daily spend limit', () => {
  const spent = (lanes, priced = true) => laneCosts.mockResolvedValue({
    byLane: new Map(Object.entries(lanes).map(([id, usd]) => [id, { usd, unpricedCalls: 0, calls: 1 }])), priced,
  });
  const reserved = new Map(); // the shared counter every server adds to, one total per day
  beforeEach(() => {
    reserved.clear();
    db.raw.mockReset().mockImplementation(async (_sql, [, day, cents]) => {
      reserved.set(day, Math.max((reserved.get(day) || 0) + cents, 0));
      return { rows: [{ count: reserved.get(day) }] };
    });
    consumeSharedDailyCap.mockReset().mockResolvedValue({ allowed: true });
    process.env.GATE_LLM_CALL_LEDGER = 'true';
    process.env.GATE_LLM_COST_TRACKING = 'true';
    delete process.env.SMS_DRAFT_DAILY_CAP_USD;
  });
  afterAll(() => {
    delete process.env.GATE_LLM_CALL_LEDGER;
    delete process.env.GATE_LLM_COST_TRACKING;
    delete process.env.SMS_DRAFT_DAILY_CAP_USD;
  });

  test('allows a draft under $3 and refuses at the limit, adding up the draft and fact-check lanes', async () => {
    spent({ estimate_followup: 1, sms_verifier: 1.5, some_other_lane: 50 });
    const release = await reserveDraft();
    expect(release).toEqual(expect.any(Function));
    await release();
    spent({ estimate_followup: 1.4, sms_verifier: 1.5 });
    expect(await reserveDraft()).toBeNull();
  });

  test('counts from midnight Eastern', async () => {
    spent({});
    await (await reserveDraft({ now: new Date('2026-12-29T03:00:00Z') }))();
    expect(laneCosts.mock.calls.at(-1)[0].toISOString()).toBe('2026-12-28T05:00:00.000Z');
  });

  test('a burst cannot all pass on one reading, and a finished draft gives its place back', async () => {
    process.env.SMS_DRAFT_DAILY_CAP_USD = '0.5';
    spent({});
    const results = await Promise.all([reserveDraft(), reserveDraft(), reserveDraft(), reserveDraft()]);
    const allowed = results.filter(Boolean);
    expect(allowed.length).toBeLessThanOrEqual(2);
    for (const release of allowed) { await release(); await release(); }
    expect([...reserved.values()]).toEqual([0]);
    const next = await reserveDraft();
    expect(next).toEqual(expect.any(Function));
    await next();
  });

  test('a draft running on another server counts, and an unreachable counter stops drafts', async () => {
    process.env.SMS_DRAFT_DAILY_CAP_USD = '0.5';
    spent({});
    const day = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
    reserved.set(day, 40);
    expect(await reserveDraft()).toBeNull();
    expect(reserved.get(day)).toBe(40);
    db.raw.mockRejectedValue(new Error('db down'));
    expect(await reserveDraft()).toBeNull();
  });

  test('the shared daily count also stops drafts, in case the ledger records nothing', async () => {
    spent({});
    consumeSharedDailyCap.mockResolvedValue({ allowed: false });
    expect(await reserveDraft()).toBeNull();
    expect(consumeSharedDailyCap).toHaveBeenLastCalledWith(expect.objectContaining({ failClosed: true }));
  });

  test('a call with no known price counts against the limit', async () => {
    laneCosts.mockResolvedValue({ byLane: new Map([['estimate_followup', { usd: 0, unpricedCalls: 30, calls: 30 }]]), priced: true });
    expect(await reserveDraft()).toBeNull();
  });

  test('refuses when spend cannot be known: tracking off, no prices, or a failed read; 0 turns drafts off', async () => {
    spent({}, false);
    expect(await reserveDraft()).toBeNull();
    laneCosts.mockRejectedValue(new Error('db down'));
    expect(await reserveDraft()).toBeNull();
    spent({});
    process.env.SMS_DRAFT_DAILY_CAP_USD = '0';
    expect(await reserveDraft()).toBeNull();
    delete process.env.SMS_DRAFT_DAILY_CAP_USD;
    process.env.GATE_LLM_CALL_LEDGER = 'false';
    expect(await reserveDraft()).toBeNull();
  });
});
