/**
 * What stops an automatic "Suggested reply" draft on an inbound text: a text
 * only a person should answer, a text that needs no reply, and the daily
 * spend limit. The hold runs against the drafter's real wording rules.
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../models/db', () => Object.assign(jest.fn(), { raw: jest.fn() }));
jest.mock('../services/llm-cost', () => ({ laneCosts: jest.fn() }));
jest.mock('../services/llm/call', () => ({ dispatchWithFallback: jest.fn() }));

const { laneCosts } = require('../services/llm-cost');
const { routeEstimateOrCustomerReply, deliveryModeUnlessHeld, _test } = require('../services/estimate-conversion-agent');
const { dispatchWithFallback } = require('../services/llm/call');
const { personCheck } = require('../services/sms-person-check');
const { takeDraft, finishDraft, takeCheck, finishCheck } = require('../services/sms-draft-spend');
const db = require('../models/db');

const PHONE = '+19415550123';
// sms_log as the hold reads and marks it: this customer's inbound rows since a date, with no row limit.
function smsLog(rows) {
  db.mockImplementation(() => {
    const seen = {};
    let unmarked = false;
    const match = () => rows.filter((r) => Object.entries(seen).every(([k, v]) => r[k] === v) && !(unmarked && r.person_check));
    const q = {
      since: new Date(0),
      where: (a, op, since) => { if (typeof a === 'object') Object.assign(seen, a); else q.since = since; return q; },
      whereNull: () => { unmarked = true; return q; },
      orderBy: () => q,
      limit: () => { throw new Error('the hold must read all 3 days'); },
      select: async () => match().filter((r) => r.created_at >= q.since).map((r) => ({ ...r })),
      first: async () => match()[0],
      update: async (patch) => { const hit = match(); hit.forEach((r) => Object.assign(r, patch)); return hit.length; },
    };
    return q;
  });
  return rows;
}
let nextId = 0;
const text = (message_body, minutesAgo, more) => ({ id: `s${nextId += 1}`, person_check: null, customer_id: 'c1', direction: 'inbound', from_phone: PHONE, metadata: { media: [] }, message_body, created_at: new Date(Date.now() - minutesAgo * 60000), ...more });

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

  describe('one verdict per text, for every drafter', () => {
    const now = (body) => ({ ...text(body, 0), id: 'now' });
    const mode = (body, from = 'suggest') => deliveryModeUnlessHeld(from, { customer: { id: 'c1' }, smsLogId: 'now', body });
    const admit = (body) => _test.admitDraft({ customer: { id: 'c1' }, smsLogId: 'now', body });
    const verdict = (needs_person) => dispatchWithFallback.mockResolvedValue({ ok: true, json: { needs_person } });
    beforeEach(() => {
      dispatchWithFallback.mockReset();
      verdict(false);
      laneCosts.mockResolvedValue({ byLane: new Map(), priced: true });
      db.raw.mockReset().mockResolvedValue({ rows: [{ bucket: 'sms-review-draft-cents', count: 20 }, { bucket: 'sms-review-draft-open-cents', count: 20 }] });
      process.env.GATE_LLM_CALL_LEDGER = 'true';
      process.env.GATE_LLM_COST_TRACKING = 'true';
    });
    afterEach(() => {
      delete process.env.GATE_LLM_CALL_LEDGER;
      delete process.env.GATE_LLM_COST_TRACKING;
      delete process.env.SMS_DRAFT_DAILY_CAP_USD;
    });

    test('a complaint holds the household for 3 days, from either phone, however many texts followed', async () => {
      const later = Array.from({ length: 40 }, (_, i) => text('ok', i + 1));
      smsLog([now('Hello?'), ...later, text('Nobody showed up yesterday', 60)]);
      expect(await mode('Hello?')).toBe('shadow');
      smsLog([now('Hello?'), text('Nobody showed up yesterday', 60, { from_phone: '+19415550199' })]);
      expect(await mode('Hello?', 'auto_send')).toBe('shadow');
      smsLog([now('Hello?'), text('Nobody showed up yesterday', 5 * 24 * 60)]);
      expect(await mode('Hello?')).toBe('suggest');
    });

    test('a complaint only the model caught also holds for 3 days, past any number of texts', async () => {
      const later = Array.from({ length: 10 }, (_, i) => text('ok', i + 1));
      smsLog([now('Hello?'), ...later, text('He never got out of the truck', 60, { person_check: 'yes' })]);
      expect(await mode('Hello?')).toBe('shadow');
      expect(await admit('Hello?')).toBe(false);
      expect(dispatchWithFallback).not.toHaveBeenCalled();
      smsLog([now('Hello?'), text('He never got out of the truck', 5 * 24 * 60, { person_check: 'yes' })]);
      expect(await mode('Hello?')).toBe('suggest');
    });

    test('both drafters get the same answer from one call, at once or one after the other', async () => {
      let answer;
      dispatchWithFallback.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
      const rows = smsLog([now('Hello?')]);
      const both = Promise.all([admit('Hello?'), mode('Hello?', 'auto_send')]);
      await new Promise((resolve) => { setImmediate(resolve); });
      answer({ ok: true, json: { needs_person: true } });
      expect(await both).toEqual([false, 'shadow']);
      expect(rows[0].person_check).toBe('yes');
      verdict(false);
      expect(await mode('Hello?', 'auto_send')).toBe('shadow');
      expect(dispatchWithFallback).toHaveBeenCalledTimes(1);
    });

    test.each(['I am livid', 'The gate was damaged yesterday'])('an earlier text holds by the same rules as a new one: %s', async (body) => {
      smsLog([now('Hello?'), text(body, 60)]);
      expect(await mode('Hello?')).toBe('shadow');
      expect(dispatchWithFallback).not.toHaveBeenCalled();
    });

    test('the text is marked before the call, so another server neither pays again nor lets it through', async () => {
      const rows = smsLog([now('Hello?')]);
      dispatchWithFallback.mockImplementation(async () => {
        expect(rows[0].person_check).toBe('unknown');
        return { ok: true, json: { needs_person: false } };
      });
      expect(await mode('Hello?')).toBe('suggest');
      expect(rows[0].person_check).toBe('no');
    });

    test('a drafter that arrives while the other is asking waits for that answer', async () => {
      let answer;
      dispatchWithFallback.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
      const rows = smsLog([now('Hello?')]);
      const first = admit('Hello?');
      while (!answer) await new Promise((resolve) => { setImmediate(resolve); });
      expect(rows[0].person_check).toBe('unknown');
      const second = mode('Hello?');
      await new Promise((resolve) => { setImmediate(resolve); });
      answer({ ok: true, json: { needs_person: false } });
      expect(await Promise.all([first, second])).toEqual([expect.any(String), 'suggest']);
    });

    test('a complaint that arrives while this text is being read holds it', async () => {
      const rows = smsLog([now('How about 9?')]);
      dispatchWithFallback.mockImplementation(async () => {
        rows.push(text('Forget it', 0, { person_check: 'yes' }));
        return { ok: true, json: { needs_person: false } };
      });
      expect(await mode('How about 9?')).toBe('shadow');
    });

    test.each(['No thanks', 'What chemicals do you use?'])('an ordinary text the model cleared does not hold the next one: %s', async (body) => {
      dispatchWithFallback.mockResolvedValue({ ok: true, json: { needs_person: false } });
      const rows = smsLog([now(body)]);
      expect(await mode(body)).toBe('shadow');
      expect(rows[0].person_check).toBe('no');
      smsLog([now('How about 9?'), text(body, 10, { person_check: rows[0].person_check })]);
      expect(await mode('How about 9?')).toBe('suggest');
    });

    test('at the moment of sending, the text is read from its own record', async () => {
      smsLog([{ ...now('Thanks'), person_check: 'no' }]);
      expect(await mode(null, 'auto_send')).toBe('auto_send');
      smsLog([{ ...now('Thanks'), person_check: 'no' }, text('Forget it', 2000, { person_check: 'yes' })]);
      expect(await mode(null, 'auto_send')).toBe('shadow');
    });

    test('a photo with the text, or sent in the hour before it from any phone, goes to a person', async () => {
      const photo = { metadata: JSON.stringify({ media: [{ key: 'sms-media/inbound/1.jpg' }] }) };
      const ask = 'Is this normal?';
      const answer = async (...rows) => { smsLog(rows); return admit(ask); };
      expect(await answer(now(ask))).toBeTruthy();
      expect(await answer({ ...now(ask), ...photo })).toBe(false);
      expect(await answer(now(ask), text('', 5, { ...photo, from_phone: '+19415550199' }))).toBe(false);
      expect(await answer(now(ask), text('', 90, photo))).toBeTruthy();
      expect(await answer({ ...now(ask), metadata: null })).toBe(false); // an unreadable record counts as a photo
    });

    test('a complaint written under a photo still holds the texts after it', async () => {
      verdict(true);
      const rows = smsLog([{ ...now('Look at this'), metadata: { media: [{ key: 'sms-media/inbound/1.jpg' }] } }]);
      expect(await admit('Look at this')).toBe(false);
      expect(rows[0].person_check).toBe('yes');
    });

    test('moving a visit does not hold the texts after it', async () => {
      smsLog([now('How about 9?'), text('I need to cancel Tuesday, can we do Friday instead?', 10)]);
      expect(await mode('How about 9?')).toBe('suggest');
    });

    test('a timeout in one drafter is not overruled by a later clear answer in the other', async () => {
      const rows = smsLog([now('Hello?')]);
      dispatchWithFallback.mockRejectedValueOnce(new Error('timeout'));
      expect(await admit('Hello?')).toBe(false);
      expect(await mode('Hello?', 'auto_send')).toBe('shadow');
      expect(rows[0].person_check).toBe('unknown');
    });

    test('with no budget left the check is not paid for and the text is held', async () => {
      smsLog([now('Hello?')]);
      process.env.SMS_DRAFT_DAILY_CAP_USD = '0';
      expect(await mode('Hello?', 'auto_send')).toBe('shadow');
      expect(dispatchWithFallback).not.toHaveBeenCalled();
    });

    test('a hold that cannot be read, or a text with no record, is held', async () => {
      smsLog([]);
      expect(await deliveryModeUnlessHeld('suggest', { customer: { id: 'c1' }, body: 'Hello?' })).toBe('shadow');
      db.mockImplementation(() => { throw new Error('db down'); });
      expect(await mode('Hello?')).toBe('shadow');
    });

    test('with these drafts off, or for a silent draft, nothing is read or changed', async () => {
      db.mockReset();
      expect(await mode('Nobody showed up', 'shadow')).toBe('shadow');
      const before = process.env.AGENT_REVIEW_LLM_DRAFTS;
      process.env.AGENT_REVIEW_LLM_DRAFTS = 'false';
      try { expect(await mode('Nobody showed up')).toBe('suggest'); } finally {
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
    ['a clear no lets the draft go ahead', { ok: true, json: { needs_person: false } }, 'no'],
    ['a yes holds it', { ok: true, json: { needs_person: true } }, 'yes'],
    ['a failed call holds it', { ok: false, json: { needs_person: false } }, 'unknown'],
    ['an odd answer holds it', { ok: true, json: { needs_person: 'false' } }, 'unknown'],
    ['no answer holds it', undefined, 'unknown'],
  ])('%s', async (_label, response, answer) => {
    dispatchWithFallback.mockResolvedValue(response);
    expect(await personCheck('Hello?', ['He never got out of the truck'])).toBe(answer);
    expect(dispatchWithFallback.mock.calls.at(-1)[1].text).toContain('He never got out of the truck');
  });

  test.each([
    ['The gate code is 4821', ['My card is 4242 4242 4242 4242']],
    ['4242 4242', ['My card is 4242 4242']],
    ['My card is 4242-4242', ['4242.4242']],
    ['4821', ['The gate code is']],
    ['The gate code is\n4821', []],
    ['A1B2C3', ['The gate code is']],
    ['The gate code is\nbanana', []],
  ])('gate codes and card numbers never leave, in one text or split over two: %s', async (body, earlier) => {
    dispatchWithFallback.mockResolvedValue({ ok: true, json: { needs_person: false } });
    await personCheck(body, [...earlier, 'You get 1 star']);
    const sent = dispatchWithFallback.mock.calls.at(-1)[1].text;
    expect(sent).not.toMatch(/4821|42|A1B2|banana/);
    expect(sent).toContain('You get 1 star');
  });

  test('a thrown error holds it', async () => {
    dispatchWithFallback.mockRejectedValue(new Error('timeout'));
    expect(await personCheck('Do you spray inside?')).toBe('unknown');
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

  // Owner 2027-01-01: the daily limit is for real questions, so none of these reaches the paid drafter.
  const notice = sent('Your visit is done for today.');
  const skipped = (body, thread = notice) => _test.noReplyNeeded(decide(body), thread, body);
  test.each(['Thank you so much. \u2600\ufe0f', 'Thanks see you soon', 'Thank you very much. I really appreciate it.', 'Have a merry Christmas as well', '\ud83d\udc4d',
    'Okay \ud83d\udc4d', 'No worries, thank you. Talk to you next year.', 'TEXT', 'Text.', 'text'])('%s costs nothing', (body) => expect(skipped(body)).toBe(true));
  test.each(['Thanks! When is the next one?', 'Ok but the ants are still here', 'Thank you, please call me', 'Ok, I need to cancel Tuesday', 'Thanks, how much is that?',
    'Gate code is changed', 'Text me the price', 'Ok. Roaches in the garage too', 'Thanks. Saw a rat in the attic last night', 'Perfect, go ahead and sign me up',
    'ok book it', 'Thanks I already sent the check', 'Ok tomorrow', 'Thanks for nothing',
    'Ok. 请改到周五', 'Ok ❓', 'Thanks 🚨', 'Gracias, ok mañana', 'No good', 'Thanks. No good', 'Ok do it again', 'Ok, got you for Sunday', 'TEXT 请改到周五', 'Call ❓', 'Call?'])('%s still gets a draft', (body) => expect(skipped(body)).toBe(false));
  test('a closer that answers our question still gets a draft; a bare TEXT never does', () => {
    expect(skipped('Ok see you then', sent('Does Tuesday at 9 work?'))).toBe(false);
    expect(skipped('TEXT', sent('Would you like to call or text? Reply CALL or TEXT.'))).toBe(true);
  });
});

describe('daily spend limit', () => {
  const spent = (lanes, priced = true) => laneCosts.mockResolvedValue({
    byLane: new Map(Object.entries(lanes).map(([id, usd]) => [id, { usd, unpricedCalls: 0, calls: 1 }])), priced,
  });
  const counts = new Map(); // the two shared counters every server adds to, one total per day
  const DAY = '2026-12-28';
  const NOON = { now: new Date(`${DAY}T17:00:00Z`) };
  const SET_ASIDE = 'sms-review-draft-cents';
  const OPEN = 'sms-review-draft-open-cents';
  beforeEach(() => {
    counts.clear();
    db.raw.mockReset().mockImplementation(async (_sql, values) => ({
      rows: [values.slice(0, 3), values.slice(3)].map(([bucket, day, cents]) => {
        counts.set(`${bucket} ${day}`, Math.max((counts.get(`${bucket} ${day}`) || 0) + cents, 0));
        return { bucket, count: counts.get(`${bucket} ${day}`) };
      }),
    }));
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
    expect(await takeDraft()).toBeTruthy();
    spent({ estimate_followup: 1.4, sms_verifier: 1.5 });
    expect(await takeDraft()).toBe(false);
  });

  test('counts from midnight Eastern to the next, a call saved a moment ago included', async () => {
    spent({});
    await takeDraft({ now: new Date('2026-12-29T03:00:00Z') });
    expect(laneCosts.mock.calls.at(-1).map((date) => date.toISOString())).toEqual(['2026-12-28T05:00:00.000Z', '2026-12-29T05:00:00.000Z']);
  });

  test('drafts one after another stop at the limit even when the ledger records nothing', async () => {
    process.env.SMS_DRAFT_DAILY_CAP_USD = '0.5';
    spent({});
    expect([await takeDraft(NOON), await takeDraft(NOON), await takeDraft(NOON)]).toEqual([DAY, DAY, false]);
    expect([...counts.values()]).toEqual([40, 40]); // the refused one gave its cents back; the two that ran did not
    expect(await takeCheck(NOON)).toBe(DAY);
    await finishCheck(DAY);
    expect([...counts.values()]).toEqual([41, 40]); // a finished check stays set aside in full
  });

  test('two at once near the limit: what the ledger shows and what is set aside add up', async () => {
    spent({ estimate_followup: 2.75 });
    expect((await Promise.all([takeDraft(), takeDraft()])).filter(Boolean).length).toBeLessThanOrEqual(1);
  });

  test('a burst cannot pass on one reading, from this server or another', async () => {
    process.env.SMS_DRAFT_DAILY_CAP_USD = '0.5';
    spent({});
    const results = await Promise.all([takeDraft(), takeDraft(), takeDraft(), takeDraft()]);
    expect(results.filter(Boolean).length).toBeLessThanOrEqual(2);
    db.raw.mockRejectedValue(new Error('db down'));
    expect(await takeDraft()).toBe(false);
  });

  test('$1 covers 7 finished drafts with their checks, one after another, and not 8', async () => {
    process.env.SMS_DRAFT_DAILY_CAP_USD = '1';
    let done = 0;
    for (; done < 12; done += 1) {
      spent({ estimate_followup: done * 0.06, sms_verifier: done * 0.05 }); // what the ledger shows for the ones before
      if (!(await takeCheck(NOON))) break;
      await finishCheck(DAY);
      if (!(await takeDraft(NOON))) break;
      await finishDraft(DAY);
    }
    expect(done).toBe(7);
  });

  test('a finished draft that cost more than was set aside still counts in full', async () => {
    process.env.SMS_DRAFT_DAILY_CAP_USD = '1';
    spent({});
    expect(await takeDraft(NOON)).toBeTruthy();
    await finishDraft(DAY);
    spent({ estimate_followup: 0.5, sms_verifier: 0.35 });
    expect(await takeDraft(NOON)).toBe(false);
  });

  test('a draft being written counts in full on top of what the ledger shows', async () => {
    process.env.SMS_DRAFT_DAILY_CAP_USD = '1';
    spent({ estimate_followup: 0.65 });
    expect(await takeDraft(NOON)).toBeTruthy();
    expect(await takeDraft(NOON)).toBe(false);
  });

  test('another server\'s unfinished draft counts too', async () => {
    process.env.SMS_DRAFT_DAILY_CAP_USD = '1';
    counts.set(`${SET_ASIDE} ${DAY}`, 36).set(`${OPEN} ${DAY}`, 20);
    spent({ estimate_followup: 0.75 });
    expect(await takeDraft(NOON)).toBe(false);
    counts.set(`${OPEN} ${DAY}`, 0);
    expect(await takeDraft(NOON)).toBe(DAY);
  });

  test('the cents of a finished draft are given back only once its cost is saved', async () => {
    spent({});
    await takeDraft(NOON);
    let saved;
    db.mockReturnValueOnce({ insert: () => ({ returning: () => new Promise((resolve) => { saved = () => resolve([{ id: 1 }]); }) }) });
    void require('../services/llm-dispatch-metrics').recordCall({ provider: 'anthropic', requestedModel: 'm', ok: true, laneId: 'estimate_followup' });
    const finishing = finishDraft(DAY);
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect(counts.get(`${OPEN} ${DAY}`)).toBe(20);
    saved();
    await finishing;
    expect(counts.get(`${OPEN} ${DAY}`)).toBe(0);
  });

  test('a draft that ends after midnight settles on the day it was taken from', async () => {
    spent({});
    const takenOn = await takeDraft({ now: new Date('2026-12-29T04:59:00Z') });
    await finishDraft(takenOn);
    expect([...counts.entries()]).toEqual([[`${SET_ASIDE} ${DAY}`, 12], [`${OPEN} ${DAY}`, 0]]);
  });

  test('a call with no known price counts against the limit', async () => {
    laneCosts.mockResolvedValue({ byLane: new Map([['estimate_followup', { usd: 0, unpricedCalls: 30, calls: 30 }]]), priced: true });
    expect(await takeDraft()).toBe(false);
  });

  test('refuses when spend cannot be known: tracking off, no prices, or a failed read; 0 turns drafts off', async () => {
    spent({}, false);
    expect(await takeDraft()).toBe(false);
    laneCosts.mockRejectedValue(new Error('db down'));
    expect(await takeDraft()).toBe(false);
    spent({});
    process.env.SMS_DRAFT_DAILY_CAP_USD = '0';
    expect(await takeDraft()).toBe(false);
    delete process.env.SMS_DRAFT_DAILY_CAP_USD;
    process.env.GATE_LLM_CALL_LEDGER = 'false';
    expect(await takeDraft()).toBe(false);
  });
});
