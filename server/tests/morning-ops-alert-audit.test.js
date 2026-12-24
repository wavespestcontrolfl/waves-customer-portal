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

test('the window is yesterday on the Eastern calendar', () => {
  expect(WINDOW).toMatchObject({ start: Date.parse('2026-12-27T05:00:00Z'), end: Date.parse('2026-12-28T05:00:00Z') });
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

test('a failed read prints CHECK BROKE, never a clean line', async () => {
  const checks = await runAlertAuditChecks(require('../models/db'), NOW, runCheck);
  expect(checks.map((c) => c.ok)).toEqual([false]);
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
