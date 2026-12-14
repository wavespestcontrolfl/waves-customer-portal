'use strict';

// Guard & unit tests for estimate reply decline detection, the live reply-expiry
// hold fix, and the gated shadow/live email auto-close sweep (owner ruling 2026-12-14).
// Synthetic names & addresses only (never real customer records).

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/email/inbox-hygiene', () => ({
  hasAlignedAuth: jest.fn((auth) => String(auth || '').includes('dkim=pass')),
}));

const {
  extractSenderProse,
  isBreakupSubjectReply,
  classifyEstimateReplyDecline,
  isDeclineOrNoHoldReply,
} = require('../services/estimate-reply-decline');
const { shouldPauseEstimateExpiry } = require('../services/estimate-expiry-reply-guard');

describe('estimate-reply-decline pure classifier', () => {
  const safeEmailBase = {
    channel: 'email',
    subject: 'Re: Should I close out your pest control estimate, Alex?',
    isBreakupReply: true,
    authOk: true,
    openCount: 1,
    hasDeposit: false,
    isCommercial: false,
    hasActiveRecurring: false,
    sharedEmailCustCount: 1,
    hasFutureVisit: false,
  };

  test('closes unambiguous close-out and competitor-chosen breakup email replies', () => {
    const closeReq = classifyEstimateReplyDecline({
      ...safeEmailBase,
      bodyText: 'Please close my estimate. Thank you.\n\nSent from my iPhone',
    });
    expect(closeReq.action).toBe('close');
    expect(closeReq.disposition).toBe('declined_by_customer');

    const comp = classifyEstimateReplyDecline({
      ...safeEmailBase,
      bodyText: 'Thank you for your patience. We decided to go with another company.',
    });
    expect(comp.action).toBe('close');
    expect(comp.disposition).toBe('declined_competitor');

    const notInterested = classifyEstimateReplyDecline({
      ...safeEmailBase,
      bodyText: 'We are not interested, thanks anyway.',
    });
    expect(notInterested.action).toBe('close');
    expect(notInterested.disposition).toBe('declined_by_customer');

    const decidedNotTo = classifyEstimateReplyDecline({
      ...safeEmailBase,
      bodyText: 'We decided not to move forward. Thanks.',
    });
    expect(decidedNotTo.action).toBe('close');
    expect(decidedNotTo.disposition).toBe('declined_by_customer');
  });

  test('refuses bare acceptances, price talks, questions, conditionals, and partial-scope replies', () => {
    const traps = [
      'Go ahead',
      'Yes',
      'Yes please, go ahead.',
      'Please do not close my estimate yet.',
      'If you cannot match $150, we will find another company.',
      'We went with another company for pest, but still want lawn.',
      'We have pest covered with another company. Thought you treated lawns.',
      'Please close my estimate? Or can we switch to quarterly?',
      'I approve, start asap.',
      'Please close my account.',
      'Please close my estimate. Should we close your file out, or are you still looking to get this handled?',
    ];
    for (const bodyText of traps) {
      const res = classifyEstimateReplyDecline({ ...safeEmailBase, bodyText });
      expect(res.action).toBe('none');
    }
  });

  test('treats carrier STOP and bare price objections as no_hold only (never auto-close)', () => {
    for (const bodyText of ['STOP', 'Stop', 'Unsubscribe', 'Too expensive', 'Way too high!']) {
      const res = classifyEstimateReplyDecline({ ...safeEmailBase, bodyText });
      expect(res.action).toBe('no_hold');
    }
  });

  test('never auto-closes SMS replies — routes explicit SMS declines to no_hold only', () => {
    const res = classifyEstimateReplyDecline({
      ...safeEmailBase,
      channel: 'sms',
      bodyText: 'Too expensive. Will find another company',
    });
    expect(res.action).toBe('no_hold');
    expect(res.disposition).toBe('declined_competitor');
  });

  test('downgrades to no_hold or none when any hard safety precondition fails', () => {
    const baseDecline = { ...safeEmailBase, bodyText: 'Please close my estimate.' };
    expect(classifyEstimateReplyDecline({ ...baseDecline, authOk: false }).action).toBe('none');
    expect(classifyEstimateReplyDecline({ ...baseDecline, autoSubmitted: true }).action).toBe('none');
    expect(classifyEstimateReplyDecline({ ...baseDecline, subject: 'Automatic reply: Out of Office' }).action).toBe('none');
    expect(classifyEstimateReplyDecline({ ...baseDecline, classifierCategory: 'scheduling' }).action).toBe('none');
    expect(classifyEstimateReplyDecline({ ...baseDecline, classifierCategory: 'complaint' }).action).toBe('none');
    expect(classifyEstimateReplyDecline({ ...baseDecline, isBreakupReply: false }).action).toBe('no_hold');
    expect(classifyEstimateReplyDecline({ ...baseDecline, bodyText: `Please close my estimate. ${'extra '.repeat(45)}` }).action).toBe('no_hold');
    expect(classifyEstimateReplyDecline({ ...baseDecline, openCount: 2 }).action).toBe('no_hold');
    expect(classifyEstimateReplyDecline({ ...baseDecline, hasDeposit: true }).action).toBe('no_hold');
    expect(classifyEstimateReplyDecline({ ...baseDecline, isCommercial: true }).action).toBe('no_hold');
    expect(classifyEstimateReplyDecline({ ...baseDecline, hasActiveRecurring: true }).action).toBe('no_hold');
    expect(classifyEstimateReplyDecline({ ...baseDecline, sharedEmailCustCount: 2 }).action).toBe('no_hold');
    expect(classifyEstimateReplyDecline({ ...baseDecline, hasFutureVisit: true }).action).toBe('no_hold');
  });

  test('breakup subject matcher accepts Re: replies and rejects forwards or unrelated subjects', () => {
    const sent = 'Should I close out your pest control estimate, Alex?';
    expect(isBreakupSubjectReply(`Re: ${sent}`, sent)).toBe(true);
    expect(isBreakupSubjectReply(`RE: Re: ${sent}`, sent)).toBe(true);
    expect(isBreakupSubjectReply(`Fwd: ${sent}`, sent)).toBe(false);
    expect(isBreakupSubjectReply('Re: Your Waves estimate is ready', sent)).toBe(false);
  });

  test('extractSenderProse strips quoted reply blocks and HTML fallback cleanly', () => {
    const quoted = 'Please close my estimate.\n\nOn Mon, Dec 14, 2026 Waves wrote:\n> Should we close your file out?';
    expect(extractSenderProse(quoted)).toBe('Please close my estimate.');
    expect(extractSenderProse('', '<p>We went with another company.</p>')).toBe('We went with another company.');
    expect(isDeclineOrNoHoldReply({ channel: 'email', bodyText: quoted })).toBe(true);
  });
});

describe('estimate-expiry-reply-guard live hold bug fix', () => {
  const now = new Date('2026-12-09T11:00:00Z');
  const baseEst = {
    id: 'est-hold-1',
    status: 'viewed',
    customer_id: 'cust-1',
    customer_email: 'alex.demo@example.test',
    customer_phone: '(941) 555-0191',
    estimate_slug: 'EST-2026-8888',
    sent_at: '2026-12-01T15:00:00Z',
    expires_at: '2026-12-09T05:00:00Z',
    created_at: '2026-12-01T14:00:00Z',
    estimate_data: { deliveryState: { firstDeliveredAt: '2026-12-01T15:00:00Z' } },
  };

  function makeConn({ smsRows = [], emailRows = [] } = {}) {
    return jest.fn((table) => {
      const q = {};
      const chain = () => q;
      ['join', 'where', 'andWhere', 'orWhere', 'whereNull', 'whereRaw', 'orderBy', 'limit'].forEach((m) => {
        q[m] = jest.fn(chain);
      });
      if (table === 'estimate_deposits') q.first = jest.fn(async () => null);
      else if (table === 'customers') q.first = jest.fn(async () => null);
      else if (table === 'messages') {
        q.select = jest.fn(async () => smsRows);
        q.first = jest.fn(async () => smsRows[0] || null);
      } else if (table === 'emails') {
        q.select = jest.fn(async () => emailRows);
      }
      return q;
    });
  }

  test('does NOT extend expiry when newest SMS is STOP or bare Too expensive', async () => {
    const stopConn = makeConn({
      smsRows: [
        { id: 's2', body: 'Stop', created_at: '2026-12-03T14:01:00Z' },
        { id: 's1', body: 'How do I book?', created_at: '2026-12-02T14:00:00Z' },
      ],
    });
    expect(await shouldPauseEstimateExpiry(stopConn, baseEst, { explicitExpiry: true, now })).toBe(false);

    const priceConn = makeConn({
      smsRows: [{ id: 's3', body: 'Too expensive', created_at: '2026-12-03T14:00:00Z' }],
    });
    expect(await shouldPauseEstimateExpiry(priceConn, baseEst, { explicitExpiry: true, now })).toBe(false);
  });

  test('does NOT extend expiry when newest email declines, even if an earlier SMS question existed', async () => {
    const conn = makeConn({
      smsRows: [{ id: 's1', body: 'How much for lawn?', created_at: '2026-12-02T14:00:00Z' }],
      emailRows: [{
        id: 'e2',
        received_at: '2026-12-06T22:00:00Z',
        from_address: 'alex.demo@example.test',
        subject: 'Re: Should I close out your pest control estimate, Alex?',
        body_text: 'Please close my estimate. Thank you.',
        authentication_results: 'dkim=pass header.d=example.test',
      }],
    });
    expect(await shouldPauseEstimateExpiry(conn, baseEst, { explicitExpiry: true, now })).toBe(false);
  });

  test('still pauses expiry when customer reverses with a newer question after an earlier decline', async () => {
    const conn = makeConn({
      smsRows: [{ id: 's2', body: 'Actually can we do quarterly pest only?', created_at: '2026-12-07T15:00:00Z' }],
      emailRows: [{
        id: 'e1',
        received_at: '2026-12-06T22:00:00Z',
        from_address: 'alex.demo@example.test',
        subject: 'Re: Should I close out your pest control estimate, Alex?',
        body_text: 'Please close my estimate.',
        authentication_results: 'dkim=pass header.d=example.test',
      }],
    });
    expect(await shouldPauseEstimateExpiry(conn, baseEst, { explicitExpiry: true, now })).toBe(true);
  });
});

describe('sweepEstimateReplyDeclines shadow and live modes', () => {
  const now = new Date('2026-12-10T11:00:00Z');
  const candidateRow = {
    id: 'est-demo-1',
    estimate_slug: 'EST-2026-7777',
    customer_id: 'cust-demo-1',
    customer_name: 'Jordan Sample',
    customer_email: 'jordan.sample@example.test',
    customer_phone: '(941) 555-0192',
    status: 'viewed',
    category: 'RESIDENTIAL',
    monthly_total: '42.00',
    onetime_total: '99.00',
    estimate_data: {},
    breakup_message_id: 'em-send-1',
    breakup_subject: 'Should I close out your pest control estimate, Jordan?',
    breakup_sent_at: '2026-12-09T16:25:00Z',
  };
  const inboundDecline = {
    id: 'email-demo-1',
    from_address: 'jordan.sample@example.test',
    subject: 'Re: Should I close out your pest control estimate, Jordan?',
    body_text: 'We decided to go with another company.',
    body_html: '',
    snippet: '',
    classification: 'lead_inquiry',
    authentication_results: 'dkim=pass header.d=example.test',
    list_unsubscribe: null,
    received_at: '2026-12-09T16:40:00Z',
  };

  function makeSweepDb({
    liveLockedStatus = 'viewed',
    hasDeposit = false,
    openCount = 1,
    alreadyShadowed = false,
    hasOtherActiveEstimate = false,
    pipelineStage = 'quoted',
    inboundOverride = null,
    newerEmailInTrx = false,
  } = {}) {
    const updates = [];
    const estCandidate = alreadyShadowed
      ? { ...candidateRow, estimate_data: { replyAutoCloseShadow: { emailId: 'email-demo-1' } } }
      : candidateRow;
    const inboundRow = inboundOverride ? { ...inboundDecline, ...inboundOverride } : inboundDecline;

    const conn = jest.fn((table) => {
      const q = {};
      let isCount = false;
      let sawWhereNot = false;
      let sawStrictlyAfter = false;
      const chain = () => q;
      ['join', 'whereIn', 'whereNotIn', 'whereNull', 'whereNotNull', 'whereRaw', 'orderBy', 'limit', 'forUpdate'].forEach((m) => {
        q[m] = jest.fn(chain);
      });
      q.where = jest.fn((a, b) => {
        if (a === 'received_at' && b === '>') sawStrictlyAfter = true;
        return q;
      });
      q.whereNot = jest.fn(() => { sawWhereNot = true; return q; });
      q.count = jest.fn(() => { isCount = true; return q; });
      q.select = jest.fn(async () => (table === 'estimates as e' ? [estCandidate] : []));
      q.first = jest.fn(async () => {
        if (table === 'emails') return sawStrictlyAfter ? (newerEmailInTrx ? { id: 'email-newer' } : null) : inboundRow;
        if (table === 'estimate_deposits') return hasDeposit ? { id: 'dep-1' } : null;
        if (table === 'scheduled_services') return null;
        if (table === 'messages') return null;
        if (table === 'customers') return isCount ? { c: '1' } : { email: 'jordan.sample@example.test', monthly_rate: null, pipeline_stage: pipelineStage };
        if (table === 'estimates') {
          if (isCount) return { c: String(openCount) };
          if (sawWhereNot) return hasOtherActiveEstimate ? { id: 'est-other-1' } : null;
          return { id: candidateRow.id, status: liveLockedStatus, archived_at: null, customer_id: candidateRow.customer_id };
        }
        return null;
      });
      q.update = jest.fn(async (payload) => {
        updates.push({ table, payload });
        return 1;
      });
      return q;
    });
    conn.raw = jest.fn((sql, bindings) => ({ __raw: sql, bindings }));
    conn.transaction = jest.fn(async (fn) => fn(conn));
    return { conn, updates };
  }

  beforeEach(() => {
    jest.resetModules();
  });

  test('shadow mode (gate off) stamps audit only, leaves status untouched, and logs digest', async () => {
    const deliverOpsDigest = jest.fn(async () => ({ ok: true, channel: 'in_app' }));
    jest.doMock('../services/ops-digest', () => ({ deliverOpsDigest }));
    jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
    jest.doMock('../services/email/inbox-hygiene', () => ({
      hasAlignedAuth: jest.fn((auth) => String(auth || '').includes('dkim=pass')),
    }));

    const { sweepEstimateReplyDeclines } = require('../services/estimate-reply-decline-sweep');
    const { conn, updates } = makeSweepDb();
    const res = await sweepEstimateReplyDeclines({ conn, now, env: {} });

    expect(res.mode).toBe('shadow');
    expect(res.matched).toBe(1);
    expect(updates).toHaveLength(1);
    expect(updates[0].table).toBe('estimates');
    expect(updates[0].payload.status).toBeUndefined();
    expect(updates[0].payload.estimate_data.bindings[0]).toContain('replyAutoCloseShadow');
    expect(deliverOpsDigest).toHaveBeenCalledTimes(1);
    expect(deliverOpsDigest.mock.calls[0][0].text).toContain('[SHADOW would close] EST-2026-7777');
  });

  test('shadow mode is idempotent and does not re-emit already shadowed emails', async () => {
    const deliverOpsDigest = jest.fn(async () => ({ ok: true }));
    jest.doMock('../services/ops-digest', () => ({ deliverOpsDigest }));
    jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
    jest.doMock('../services/email/inbox-hygiene', () => ({
      hasAlignedAuth: jest.fn((auth) => String(auth || '').includes('dkim=pass')),
    }));

    const { sweepEstimateReplyDeclines } = require('../services/estimate-reply-decline-sweep');
    const { conn, updates } = makeSweepDb({ alreadyShadowed: true });
    const res = await sweepEstimateReplyDeclines({ conn, now, env: {} });
    expect(res.matched).toBe(0);
    expect(updates).toHaveLength(0);
    expect(deliverOpsDigest).not.toHaveBeenCalled();
  });

  test('live mode (gate true) declines estimate + marks lead lost with zero customer comms, and aborts on concurrent acceptance or deposit', async () => {
    const deliverOpsDigest = jest.fn(async () => ({ ok: true }));
    jest.doMock('../services/ops-digest', () => ({ deliverOpsDigest }));
    jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
    jest.doMock('../services/email/inbox-hygiene', () => ({
      hasAlignedAuth: jest.fn((auth) => String(auth || '').includes('dkim=pass')),
    }));

    const { sweepEstimateReplyDeclines } = require('../services/estimate-reply-decline-sweep');

    // Happy path
    const liveRun = makeSweepDb({ liveLockedStatus: 'viewed' });
    const res = await sweepEstimateReplyDeclines({ conn: liveRun.conn, now, env: { GATE_ESTIMATE_REPLY_AUTO_CLOSE: 'true' } });
    expect(res.mode).toBe('live');
    expect(res.matched).toBe(1);
    const estUp = liveRun.updates.find((u) => u.table === 'estimates');
    const leadUp = liveRun.updates.find((u) => u.table === 'leads');
    expect(estUp.payload).toMatchObject({
      status: 'declined',
      disposition: 'declined_competitor',
      disposition_source: 'customer',
      decline_reason: 'Went with competitor',
    });
    expect(leadUp.payload.status).toBe('lost');
    expect(deliverOpsDigest).toHaveBeenCalledTimes(1);
    expect(deliverOpsDigest.mock.calls[0][0].text).toContain('[CLOSED] EST-2026-7777');

    // Concurrent acceptance wins (status already accepted at FOR UPDATE)
    deliverOpsDigest.mockClear();
    const raceRun = makeSweepDb({ liveLockedStatus: 'accepted' });
    const raceRes = await sweepEstimateReplyDeclines({ conn: raceRun.conn, now, env: { GATE_ESTIMATE_REPLY_AUTO_CLOSE: 'true' } });
    expect(raceRes.matched).toBe(0);
    expect(raceRun.updates).toHaveLength(0);
    expect(deliverOpsDigest).not.toHaveBeenCalled();

    // Active deposit blocks live auto-close (zero refunds!)
    const depRun = makeSweepDb({ hasDeposit: true });
    const depRes = await sweepEstimateReplyDeclines({ conn: depRun.conn, now, env: { GATE_ESTIMATE_REPLY_AUTO_CLOSE: 'true' } });
    expect(depRes.matched).toBe(0);
    expect(depRun.updates).toHaveLength(0);

    // Existing active customer (add-on quote) is blocked from auto-close
    const activeCustRun = makeSweepDb({ pipelineStage: 'active_customer' });
    const activeCustRes = await sweepEstimateReplyDeclines({ conn: activeCustRun.conn, now, env: { GATE_ESTIMATE_REPLY_AUTO_CLOSE: 'true' } });
    expect(activeCustRes.matched).toBe(0);
    expect(activeCustRun.updates).toHaveLength(0);

    // Truncated snippet never overrides full body_html containing a veto question
    const htmlVetoRun = makeSweepDb({
      inboundOverride: {
        body_text: '',
        snippet: 'Please close my estimate.',
        body_html: '<p>Please close my estimate. Actually, can you quote quarterly?</p>',
      },
    });
    const htmlVetoRes = await sweepEstimateReplyDeclines({ conn: htmlVetoRun.conn, now, env: { GATE_ESTIMATE_REPLY_AUTO_CLOSE: 'true' } });
    expect(htmlVetoRes.matched).toBe(0);

    // Another active/accepted estimate prevents marking the linked lead lost
    deliverOpsDigest.mockClear();
    const otherEstRun = makeSweepDb({ hasOtherActiveEstimate: true });
    const otherEstRes = await sweepEstimateReplyDeclines({ conn: otherEstRun.conn, now, env: { GATE_ESTIMATE_REPLY_AUTO_CLOSE: 'true' } });
    expect(otherEstRes.matched).toBe(1);
    expect(otherEstRun.updates.find((u) => u.table === 'estimates')).toBeDefined();
    expect(otherEstRun.updates.find((u) => u.table === 'leads')).toBeUndefined();
  });
});
