'use strict';

// Every read fails, the way a dropped connection does: the query rejects, building it does not throw.
jest.mock('../models/db', () => {
  const down = () => new Proxy(() => {}, {
    get: (_, prop) => (prop === 'then' ? (ok, no) => Promise.reject(Object.assign(new Error('down'), { code: 'ECONNREFUSED' })).then(ok, no) : down()),
    apply: () => down(),
  });
  return down();
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { alertAuditLines, runAlertAuditChecks, _private: audit } = require('../services/morning-ops-alert-audit');
const { groupPeople, scoreReplies, _private: { ask, isSignOff, isPlainYes, settledBy } } = require('../services/morning-ops-reply-audit');
const { composeMorningOpsAuditEmail } = require('../services/morning-ops-audit-email');
const { _private: { runCheck } } = require('../services/morning-ops-audit-checks');

const NOW = new Date('2026-12-28T10:30:00Z'); // Mon Dec 28, 5:30 AM ET
const WINDOW = audit.auditWindow(NOW);
const CUSTOMER = '11111111-1111-4111-8111-111111111111';
const PROMISE = '22222222-2222-4222-8222-222222222222';
const OTHER_PROMISE = '33333333-3333-4333-8333-333333333333';
let nextId = 0;
const alert = (fields = {}) => {
  const { meta = {}, ...rest } = fields;
  nextId += 1;
  return { id: `a${nextId}`, category: 'alert', title: 'Comms — call Pat Sample', created_at: '2026-12-27T13:10:00Z', read_at: null, done_at: null, done_by: null, resolution: null, urgent: false, meta, ...rest };
};
const promiseAlert = (fields = {}) => alert({ ...fields, meta: { dedupeKey: `sms-commitment-customer:${CUSTOMER}`, triggerKey: 'sms_operational_followup', itemKeys: [PROMISE], ...fields.meta } });

test('the window is yesterday on the Eastern calendar', () => {
  expect(WINDOW).toMatchObject({ day: '2026-12-27', start: Date.parse('2026-12-27T05:00:00Z'), end: Date.parse('2026-12-28T05:00:00Z') });
});

describe('alerts that came back', () => {
  const closed = (fields) => promiseAlert({ created_at: '2026-12-10T13:00:00Z', done_at: '2026-12-27T13:08:00Z', done_by: 'supersede', resolution: 'Older than 7 days: closed quietly', ...fields });

  test('a promise closed without being settled and written again two minutes later is a comeback', () => {
    const again = promiseAlert();
    expect(audit.cameBack([closed(), again], WINDOW).map((b) => b.row.id)).toEqual([again.id]);
  });
  test('the same promise under another key counts too', () => {
    const chaser = alert({ meta: { dedupeKey: `promise_chaser:${PROMISE}:0:2026-12-27`, triggerKey: 'promise_chaser', payload: { commitmentId: PROMISE } } });
    expect(audit.cameBack([closed(), chaser], WINDOW)).toHaveLength(1);
  });
  test.each([
    ['another promise of the same customer', {}, { meta: { itemKeys: [OTHER_PROMISE] } }],
    ['a return more than 48 hours later', { done_at: '2026-12-25T13:00:00Z' }, {}],
    ['a list replaced by a newer copy', { resolution: 'Replaced by a newer digest from the same check' }, {}],
    ['a promise put on hold until a date', { resolution: 'On track: a visit is booked until Dec 27, 8:00 AM ET' }, {}],
    ['an alert written on another day', {}, { created_at: '2026-12-28T06:00:00Z' }],
  ])('not a comeback: %s', (_, first, second) => {
    expect(audit.cameBack([closed(first), promiseAlert(second)], WINDOW)).toEqual([]);
  });
  test('a standing alert that rings again after its sibling was closed is a comeback', () => {
    const standing = promiseAlert({ created_at: '2026-12-01T13:00:00Z', meta: { rungAt: '2026-12-27T13:10:00.000Z' } });
    expect(audit.cameBack([closed(), standing], WINDOW)).toHaveLength(1);
  });
  test('a new event under the same key is news, not a comeback', () => {
    const meta = { dedupeKey: `customer-quote-form:${CUSTOMER}` };
    expect(audit.cameBack([alert({ done_at: '2026-12-27T13:00:00Z', done_by: 'claude', meta }), alert({ meta })], WINDOW)).toEqual([]);
  });
});

test('the alert line counts what rang, came back and aged out, with names', () => {
  const aged = alert({ created_at: '2026-12-24T12:00:00Z', done_at: '2026-12-27T12:00:00Z', done_by: 'quiet-72h', urgent: true });
  const opened = alert({ created_at: '2026-12-24T12:00:00Z', done_at: '2026-12-27T12:00:00Z', done_by: 'quiet-72h', read_at: '2026-12-25T12:00:00Z' });
  const first = promiseAlert({ created_at: '2026-12-22T13:00:00Z', done_at: '2026-12-27T13:08:00Z', done_by: 'claude' });
  const back = promiseAlert();
  const silent = alert({ meta: { level: 'list' } });
  const line = audit.alertLine([aged, opened, first, back, silent], WINDOW, new Map([[back.id, { name: 'Pat Sample' }], [aged.id, { name: 'Lee Example' }]]));
  expect(line).toBe('1 alert rang yesterday, against 0 on a normal day. 1 came back after being closed (Pat Sample). '
    + '1 closed after 3 days with nobody opening them, 1 of them urgent (Lee Example).');
});

test('the fix line names the kind that wasted most, and stays out below three', () => {
  const aged = () => alert({ category: 'inventory', done_by: 'quiet-72h', done_at: '2026-12-24T12:00:00Z', meta: { dedupeKey: 'purchase-receipt:1' } });
  expect(audit.mostWasted([aged(), aged()], WINDOW)).toBeNull();
  expect(audit.mostWasted([aged(), aged(), aged()], WINDOW)).toEqual({ kind: 'purchase receipts', back: 0, aged: 3 });
});

describe('the alert agent, graded from outcomes', () => {
  const agentClosed = (fields = {}) => alert({ category: 'payment', title: 'Billing — charge failed', created_at: '2026-12-26T12:00:00Z', done_at: '2026-12-27T12:45:00Z', done_by: 'claude', resolution: 'Alert agent: Bill WPC-1 was paid Dec 26.', ...fields });
  const runs = (...closed) => [{ closedIds: closed.map((c) => c.id), people: [] }];

  test('a close that stays closed is right', () => {
    const c = agentClosed();
    expect(audit.wrongCloses([c, alert()], runs(c))).toEqual([]);
  });
  test('a close a person reopened is wrong, although the row no longer says who closed it', () => {
    const c = agentClosed({ done_at: null, done_by: null, resolution: null });
    expect(audit.wrongCloses([c], runs(c))).toEqual(['Billing — charge failed']);
  });
  test('another promise of the same customer does not make a close wrong', () => {
    const subject = { type: 'customer', id: CUSTOMER };
    const c = promiseAlert({ done_at: '2026-12-27T12:50:00Z', done_by: 'claude', resolution: 'Alert agent: call made', meta: { subject } });
    expect(audit.wrongCloses([c, promiseAlert({ meta: { subject, itemKeys: [OTHER_PROMISE] } })], runs(c))).toEqual([]);
    expect(audit.wrongCloses([c, promiseAlert({ meta: { subject } })], runs(c))).toHaveLength(1);
  });
  test('a close is wrong when the same subject rings again within 48 hours', () => {
    const meta = { subject: { type: 'invoice', id: CUSTOMER } };
    const c = agentClosed({ meta });
    const again = alert({ category: 'payment', created_at: '2026-12-27T20:00:00Z', meta });
    expect(audit.wrongCloses([c, again], runs(c))).toHaveLength(1);
    expect(audit.wrongCloses([c, { ...again, created_at: '2026-12-30T20:00:00Z' }], runs(c))).toEqual([]);
  });
  test('counts the people it named who heard from us after the list', () => {
    const people = [{ phone: '2025550101', emails: [] }, { phone: null, emails: ['lee@example.com'] }, { phone: null, emails: [] }];
    const at = Date.parse('2026-12-27T12:46:00Z');
    const answers = [{ at: at + 1000, customerId: null, phone: '2025550101', emails: [] }, { at: at - 1000, customerId: null, phone: null, emails: ['lee@example.com'] }];
    expect(audit.contactedLine(people, at, answers)).toBe('Of 3 people it named, 1 heard from one of us since (1 had no phone or email to check).');
  });

  const conn = (lists) => () => {
    const q = { orderBy: () => q, select: async () => lists };
    for (const m of ['where', 'whereRaw']) q[m] = () => q;
    return q;
  };
  test('before its first day it is not a failure; after it, a missing list is said first', async () => {
    const before = await audit.checkAgent(conn([]), audit.auditWindow(new Date('2026-12-25T10:30:00Z')), Promise.resolve({}));
    expect(before.meta).toEqual({ lines: ['The alert agent starts Fri, Dec 25. First graded run: tomorrow.'] });
    const missed = await audit.checkAgent(conn([]), WINDOW, Promise.resolve({}));
    const vague = await audit.checkAgent(conn([{ id: 'l1', metadata: { opsJob: 'alert-agent' }, created_at: '2026-12-27T12:46:00Z' }]), WINDOW, Promise.resolve({}));
    expect(vague.meta.lines[0]).toContain('cannot be graded');
    const lines = alertAuditLines([{ key: 'alert_agent_audit', meta: missed.meta }, { key: 'reply_audit', meta: { lines: ['replies'] } }, { key: 'alert_audit', meta: { lines: ['alerts', 'fix'] } }]);
    expect(lines).toEqual([expect.stringMatching(/^The alert agent left no list yesterday/), 'replies', 'alerts', 'fix']);
  });
});

describe('replies', () => {
  const at = (hhmm, day = 27) => `2026-12-${day}T${hhmm}:00Z`;
  const pat = { phone: '+12025550101', name: 'Pat Sample' };
  const answered = (time, who = { phone: '2025550101' }) => ({ at: Date.parse(time), customerId: null, emails: [], ...who });

  test('scores yesterday and names who still waits, longest first', () => {
    const people = groupPeople([
      ask('text', at('14:00'), 'settled', pat),
      ask('call', at('15:00'), 'open', { phone: '+12025550102', name: 'Lee Example' }),
      ask('email', at('15:00', 24), 'open', { email: 'kim@example.com', name: 'Kim Placeholder' }),
    ], [answered(at('14:20'))]);
    const score = scoreReplies(people, WINDOW);
    expect(score).toMatchObject({ asked: 2, answered: 1, settled: 0, missed: ['Lee Example'], typicalWait: 20 * 60000 });
    const lines = audit.replyLines(score);
    expect(lines[0]).toBe('Yesterday 2 people wrote or called and needed an answer: 1 got one from a person (typical wait 20 min), 1 did not (Lee Example). Still waiting from the last 7 days: 2.');
    expect(lines[1]).toBe('Kim Placeholder emailed, waiting since Thu, Dec 24 10:00 AM. Next: answer the email.');
    expect(lines[2]).toMatch(/^Lee Example called/);
  });
  test('an answer given before the question answers nothing', () => {
    expect(scoreReplies(groupPeople([ask('text', at('14:00'), 'open', pat)], [answered(at('13:00'))]), WINDOW).answered).toBe(0);
  });
  test('two customers on one phone stay two people', () => {
    const people = groupPeople([ask('text', at('14:00'), 'open', { ...pat, customerId: 'c1' }), ask('text', at('14:05'), 'open', { ...pat, customerId: 'c2' })],
      [answered(at('15:00'), { customerId: 'c2', phone: '2025550101' })]);
    expect(people.map((p) => p.open.length)).toEqual([1, 0]);
  });
  test('a text with no customer id does not tie two customers who share a phone', () => {
    const people = groupPeople([ask('text', at('14:00'), 'open', { ...pat, customerId: 'c1' }), ask('text', at('14:01'), 'open', pat), ask('text', at('14:05'), 'open', { ...pat, customerId: 'c2' })], []);
    expect(people.map((p) => p.asks.length)).toEqual([2, 1]);
  });
  test('a call back that is not due yet is not counted', () => {
    expect(groupPeople([ask('callback', at('14:00'), 'skip', pat)], [])).toEqual([]);
  });
  test('names at most five', () => {
    const asks = Array.from({ length: 7 }, (_, i) => ask('text', at(`1${i}:00`), 'open', { phone: `+1202555011${i}`, name: `Person ${i}` }));
    const lines = audit.replyLines(scoreReplies(groupPeople(asks, []), WINDOW));
    expect(lines).toHaveLength(6);
    expect(lines[0]).toContain('7, the 5 longest first.');
  });
  test('a person marking the alert done settles that kind of ask only', () => {
    const close = { kinds: ['lead'], at: Date.parse(at('16:00')), leadId: 'l1', customerId: null, phone: null, emails: [] };
    expect(settledBy([close], ask('lead', at('14:00'), 'open', { leadId: 'l1' }))).toBe(true);
    expect(settledBy([close], ask('lead', at('17:00'), 'open', { leadId: 'l1' }))).toBe(false);
    expect(settledBy([close], ask('text', at('14:00'), 'open', { leadId: 'l1' }))).toBe(false);
  });
  test.each([
    ['Thanks see you soon', null, true],
    ['Morning works for us!', null, true],
    ['That will work', 'Would Friday at 9 work for you?', false],
    ['Thanks, can you also do the garage', null, false],
    ['Ok but the ants are still here', null, false],
    ['Thank you, nobody came', null, false],
    ['Adam, the bed looks bad', null, false],
  ])('sign-off %j after %j: %s', (body, prior, expected) => {
    expect(isSignOff(body, prior)).toBe(expected);
  });
  test('a plain yes is one only with no request in it', () => {
    expect(isPlainYes("Yep! We're here")).toBe(true);
    expect(isPlainYes('Yes please send it')).toBe(false);
  });
});

test('a failed read prints CHECK BROKE for every part that needed it, never a clean line', async () => {
  const checks = await runAlertAuditChecks(require('../models/db'), NOW, runCheck);
  expect(checks.map((c) => c.ok)).toEqual([false, false, false]);
  expect(alertAuditLines(checks)).toEqual([]);
  const email = composeMorningOpsAuditEmail({ checks, isFriday: false, priorState: { seenKeys: [] }, autoDispatchNote: 'x', nowDate: NOW });
  expect(email.text).toContain('CHECK BROKE');
  expect(email.text).toContain('People waiting on a reply (');
});

test('the section shows on a quiet day too', () => {
  const checks = [{ key: 'reply_audit', label: 'r', ok: true, items: [], meta: { lines: ['Nobody who wrote or called yesterday needed an answer.'] } }];
  const email = composeMorningOpsAuditEmail({ checks, isFriday: false, priorState: { seenKeys: [] }, autoDispatchNote: 'x', nowDate: NOW });
  expect(email.isQuiet).toBe(true);
  expect(email.text).toContain('ALERTS AND REPLIES:\n- Nobody who wrote');
  expect(email.html).toContain('ALERTS AND REPLIES');
});

test('a number that differs from its second record shows on a quiet day, and the subject does not say OK', () => {
  const number = (off, line) => ({ key: line, label: line, ok: true, items: [], meta: { number: { off, line } } });
  const compose = (checks) => composeMorningOpsAuditEmail({ checks, isFriday: false, priorState: { seenKeys: [] }, autoDispatchNote: 'x', nowDate: NOW });
  const off = compose([number(true, 'Stock: 1 differs.'), number(false, 'Fine.')]);
  expect(off.subject).toMatch(/^FIX 1/);
  expect(off.text).toContain('DO THE NUMBERS AGREE:\n- Stock: 1 differs.\n- 1 of 11 numbers agree');
  expect(compose([number(false, 'Fine.')]).subject).toMatch(/^OK/);
});

test('an old alert that rang again yesterday counts as rung yesterday, once', () => {
  const old = alert({ created_at: '2026-11-01T13:00:00Z', meta: { rungAt: '2026-12-27T15:00:00.000Z' } });
  const both = alert({ meta: { rungAt: '2026-12-27T18:00:00.000Z' } });
  expect(audit.alertLine([old, both], WINDOW, new Map())).toMatch(/^2 alerts rang yesterday/);
});
