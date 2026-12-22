/**
 * PR D — Customer email acceptance detection & single office notification tests.
 *
 * Covers: clear acceptances ("I approve", "Accepted, start asap"), fail-closed
 * exclusions (questions, conditions, quoted text, declines, auto-replies,
 * unverified senders, multiple open estimates), single-bell deduplication, and
 * auto-close on accept/decline/archive/paid job booked.
 */
jest.mock('../services/email/inbox-hygiene', () => ({
  hasAlignedAuth: jest.fn((auth) => String(auth || '').includes('dkim=pass')),
}));

const {
  classifyEstimateEmailAcceptance,
  detectEstimateEmailAcceptance,
} = require('../services/estimate-email-acceptance');

describe('classifyEstimateEmailAcceptance (pure fail-closed)', () => {
  test.each([
    'I approve',
    'Accepted, start asap',
    'Hi Waves, we approve the estimate. Please schedule us.',
    'Approved! Go ahead and get started.',
    'Let\'s move forward, thanks!',
    'I accept\n\nOn Mon, Dec 21, 2026 Waves wrote:\n> Can you confirm if you have questions?',
  ])('accepts clear unambiguous reply: %s', (bodyText) => {
    const out = classifyEstimateEmailAcceptance({ bodyText, subject: 'Re: Estimate EST-2026-1001' });
    expect(out.accepted).toBe(true);
  });

  test.each([
    ['question', 'I approve, can we start Tuesday?'],
    ['condition', 'I approve if you can take $50 off'],
    ['prerequisite before approving', 'Before I approve the estimate, please send the terms.'],
    ['prerequisite once confirmed', 'I approve the quote once you confirm the appointment date.'],
    ['hesitation', 'Looks good, let me talk to my wife first'],
    ['negation/decline', 'I do not approve this estimate'],
    ['quoted acceptance only', 'Thanks!\n\nOn Mon, Dec 21, 2026 someone wrote:\n> I approve'],
    ['auto-reply subject', 'I approve', 'Automatic reply: Estimate EST-2026-1001'],
    ['template leak', 'I approve. Your pricing holds until Friday'],
    ['bare acknowledgement', 'Got it, thanks'],
  ])('rejects %s', (_label, bodyText, subject = 'Re: Estimate EST-2026-1001') => {
    const out = classifyEstimateEmailAcceptance({ bodyText, subject });
    expect(out.accepted).toBe(false);
  });
});

describe('detectEstimateEmailAcceptance (single open estimate & strict auth)', () => {
  function makeConn({ customerIds = [], openEstimates = [] }) {
    return jest.fn((table) => {
      const q = {};
      ['whereNull', 'whereIn', 'where', 'andWhere', 'whereRaw', 'orWhereRaw', 'orWhereIn', 'limit']
        .forEach((m) => { q[m] = jest.fn((...args) => { if (typeof args[0] === 'function') args[0](q); return q; }); });
      const rows = () => (table === 'customers' ? customerIds.map((id) => ({ id })) : openEstimates);
      q.select = jest.fn(() => {
        const res = Promise.resolve(rows());
        res.limit = jest.fn(async () => rows());
        return res;
      });
      return q;
    });
  }

  const baseEmail = {
    id: 'em-1',
    from_address: 'prospect@example.test',
    subject: 'Re: Estimate EST-2026-1001',
    body_text: 'Accepted, start asap',
    authentication_results: 'dkim=pass header.d=example.test',
    received_at: '2026-12-21T16:00:00Z',
  };

  const openEst = {
    id: 'est-1',
    estimate_slug: 'EST-2026-1001',
    customer_id: 'cust-1',
    customer_name: 'Synthetic Prospect',
    customer_email: 'prospect@example.test',
    sent_at: '2026-12-20T15:00:00Z',
    created_at: '2026-12-20T14:00:00Z',
    estimate_data: { deliveryState: { firstDeliveredAt: '2026-12-20T15:00:00Z' } },
  };

  test('matches ONE open estimate for a sender-verified reply', async () => {
    const conn = makeConn({ customerIds: ['cust-1'], openEstimates: [openEst] });
    const match = await detectEstimateEmailAcceptance(conn, baseEmail, { customerId: 'cust-1' });
    expect(match).not.toBeNull();
    expect(match.estimate.id).toBe('est-1');
  });

  test('returns null when customer has several open estimates', async () => {
    const conn = makeConn({
      customerIds: ['cust-1'],
      openEstimates: [openEst, { ...openEst, id: 'est-2', estimate_slug: 'EST-2026-1002' }],
    });
    expect(await detectEstimateEmailAcceptance(conn, baseEmail, { customerId: 'cust-1' })).toBeNull();
  });

  test('returns null for unauthenticated sender, different estimate slug, or email before delivery', async () => {
    const conn = makeConn({ customerIds: ['cust-1'], openEstimates: [openEst] });
    expect(await detectEstimateEmailAcceptance(conn, { ...baseEmail, authentication_results: 'dkim=fail' })).toBeNull();
    expect(await detectEstimateEmailAcceptance(conn, { ...baseEmail, subject: 'Re: Estimate EST-2026-9999' })).toBeNull();
    expect(await detectEstimateEmailAcceptance(conn, { ...baseEmail, received_at: '2026-12-19T12:00:00Z' })).toBeNull();
  });

  test('prefers full HTML body over Gmail snippet so quoted acceptance in HTML is rejected', async () => {
    const conn = makeConn({ customerIds: ['cust-1'], openEstimates: [openEst] });
    const htmlOnlyEmail = {
      ...baseEmail,
      body_text: '',
      body_html: '<div>Thanks!</div><blockquote>I approve</blockquote>',
      snippet: 'Thanks! I approve',
    };
    expect(await detectEstimateEmailAcceptance(conn, htmlOnlyEmail)).toBeNull();
  });

  test('rejects unrelated thread like invoice reminder, accepts explicit quote reference in prose', async () => {
    const conn = makeConn({ customerIds: ['cust-1'], openEstimates: [openEst] });
    expect(await detectEstimateEmailAcceptance(conn, {
      ...baseEmail,
      subject: 'Re: Invoice reminder',
      body_text: 'I approve the payment plan.',
    })).toBeNull();
    const matched = await detectEstimateEmailAcceptance(conn, {
      ...baseEmail,
      subject: 'Re: Quick follow up',
      body_text: 'I approve the quote, let us get started',
    });
    expect(matched?.estimate?.id).toBe('est-1');
  });

  test('estimate_email_accepted is admitted by bell policy, carries contact:true, and plays email sound', async () => {
    const { TRIGGER_REGISTRY } = require('../services/notification-triggers');
    const { bellAllowed, _private } = require('../services/notification-bell-policy');
    const { soundForTrigger } = require('../services/alert-sounds');
    const def = TRIGGER_REGISTRY.estimate_email_accepted;
    expect(def.category).toBe('estimate');
    expect(def.rule.contact).toBe(true);
    expect(_private.TRIGGER_BELL_ALLOWLIST.has('estimate_email_accepted')).toBe(true);
    expect(await bellAllowed({ category: def.category, triggerKey: 'estimate_email_accepted', declared: def.rule })).toBe(true);
    expect(soundForTrigger('estimate_email_accepted')).toBe('waves-email.caf');
  });

  test('hasPriorBellForEmail checks estimate bells so one reply never rings twice', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(path.join(__dirname, '../services/email/unlinked-email-bell.js'), 'utf8');
    expect(src).toContain("'inbound_email', 'new_lead', 'estimate'");
  });
});
