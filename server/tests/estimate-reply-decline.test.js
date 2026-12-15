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

    const willPass = classifyEstimateReplyDecline({
      ...safeEmailBase,
      bodyText: 'We will pass on this, thank you.',
    });
    expect(willPass.action).toBe('close');
    expect(willPass.disposition).toBe('declined_by_customer');
  });

  test('refuses curly-apostrophe negations, spouse forwards, bare acceptances, questions, conditionals, and partial-scope replies', () => {
    const traps = [
      'Please don\u2019t close my estimate.',
      'Please don\'t close my estimate.',
      'Please keep this quote open. We went with another provider last year.',
      'We went with another company for lawn and want Waves for pest.',
      'I will pass your quote to my husband.',
      'We\u2019ll pass this along to our HOA board.',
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
    expect(classifyEstimateReplyDecline({ ...baseDecline, bodyText: `Please close my estimate. ${'extra '.repeat(10)}` }).action).toBe('none');
    expect(classifyEstimateReplyDecline({ ...baseDecline, bodyText: `Please close my estimate. ${'Thank you so much for your patience. '.repeat(8)}` }).action).toBe('no_hold');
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

  test('extractSenderProse strips quoted reply blocks, HTML blockquotes, smart quotes, and parses HTML fallback', () => {
    const quoted = 'Please close my estimate.\n\nOn Mon, Dec 14, 2026 Waves wrote:\n> Should we close your file out?';
    expect(extractSenderProse(quoted)).toBe('Please close my estimate.');
    expect(extractSenderProse('Please don\u2019t close my estimate.')).toBe("Please don't close my estimate.");
    expect(extractSenderProse('', '<p>We went with another company.</p>')).toBe('We went with another company.');
    expect(extractSenderProse('', '<blockquote><p>Please close my estimate.</p></blockquote>')).toBe('');
    const nestedQuoteHtml = '<p>Thanks.</p><blockquote><blockquote>Old message</blockquote>Please close my estimate.</blockquote>';
    expect(extractSenderProse('', nestedQuoteHtml)).toBe('Thanks.');
    expect(classifyEstimateReplyDecline({ ...safeEmailBase, bodyText: '', bodyHtml: '<blockquote><p>Please close my estimate.</p></blockquote>' }).action).toBe('none');
    expect(classifyEstimateReplyDecline({ ...safeEmailBase, bodyText: '', bodyHtml: nestedQuoteHtml }).action).toBe('none');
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

  function makeConn({ smsRows = [], emailRows = [], hasOtherOpenEstimate = false } = {}) {
    return jest.fn((table) => {
      const q = {};
      const chain = () => q;
      ['join', 'where', 'whereNot', 'whereIn', 'andWhere', 'orWhere', 'whereNull', 'whereRaw', 'orderBy', 'limit'].forEach((m) => {
        q[m] = jest.fn(chain);
      });
      if (table === 'estimate_deposits') q.first = jest.fn(async () => null);
      else if (table === 'customers') q.first = jest.fn(async () => null);
      else if (table === 'estimates') q.first = jest.fn(async () => (hasOtherOpenEstimate ? { id: 'est-other' } : null));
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
      smsRows: [{ id: 's2', body: 'Stop', created_at: '2026-12-03T14:01:00Z' }],
    });
    expect(await shouldPauseEstimateExpiry(stopConn, baseEst, { explicitExpiry: true, now })).toBe(false);

    const priceConn = makeConn({
      smsRows: [{ id: 's3', body: 'Too expensive', created_at: '2026-12-03T14:00:00Z' }],
    });
    expect(await shouldPauseEstimateExpiry(priceConn, baseEst, { explicitExpiry: true, now })).toBe(false);
  });

  test('STILL extends expiry on curly-apostrophe "Please don’t close my estimate" and "I will pass your quote to my husband"', async () => {
    const dontCloseConn = makeConn({
      emailRows: [{
        id: 'e-dont',
        received_at: '2026-12-06T22:00:00Z',
        from_address: 'alex.demo@example.test',
        subject: 'Re: Should I close out your pest control estimate, Alex?',
        body_text: 'Please don\u2019t close my estimate.',
        authentication_results: 'dkim=pass header.d=example.test',
      }],
    });
    expect(await shouldPauseEstimateExpiry(dontCloseConn, baseEst, { explicitExpiry: true, now })).toBe(true);

    const husbandConn = makeConn({
      smsRows: [{ id: 's-hub', body: 'I will pass your quote to my husband', created_at: '2026-12-06T22:00:00Z' }],
    });
    expect(await shouldPauseEstimateExpiry(husbandConn, baseEst, { explicitExpiry: true, now })).toBe(true);

    // Snippet-only email (both body_text and body_html empty) preserves expiry hold
    const snippetOnlyConn = makeConn({
      emailRows: [{
        id: 'e-snip',
        received_at: '2026-12-06T22:00:00Z',
        from_address: 'alex.demo@example.test',
        subject: 'Re: Your Waves estimate',
        body_text: '',
        body_html: '',
        snippet: 'Please close my estimate.',
        authentication_results: 'dkim=pass header.d=example.test',
      }],
    });
    expect(await shouldPauseEstimateExpiry(snippetOnlyConn, baseEst, { explicitExpiry: true, now })).toBe(true);

    // Nested blockquote in HTML-only reply must NOT drop expiry hold
    const nestedQuoteConn = makeConn({
      emailRows: [{
        id: 'e-nested-bq',
        received_at: '2026-12-06T22:00:00Z',
        from_address: 'alex.demo@example.test',
        subject: 'Re: Should I close out your pest control estimate, Alex?',
        body_text: '',
        body_html: '<p>Thanks.</p><blockquote><blockquote>Old message</blockquote>Please close my estimate.</blockquote>',
        authentication_results: 'dkim=pass header.d=example.test',
      }],
    });
    expect(await shouldPauseEstimateExpiry(nestedQuoteConn, baseEst, { explicitExpiry: true, now })).toBe(true);

    // Email explicitly naming a DIFFERENT estimate slug must NOT cancel this estimate's SMS hold
    const wrongSlugConn = makeConn({
      smsRows: [{ id: 's1', body: 'Can we start next week?', created_at: '2026-12-02T14:00:00Z' }],
      emailRows: [{
        id: 'e-old-slug',
        received_at: '2026-12-06T22:00:00Z',
        from_address: 'alex.demo@example.test',
        subject: 'Re: Estimate EST-2026-0001',
        body_text: 'Please close my estimate.',
        authentication_results: 'dkim=pass header.d=example.test',
      }],
    });
    expect(await shouldPauseEstimateExpiry(wrongSlugConn, baseEst, { explicitExpiry: true, now })).toBe(true);

    // Unrelated newsletter Unsubscribe email must NOT cancel an existing SMS expiry hold
    const newsletterConn = makeConn({
      smsRows: [{ id: 's1', body: 'Can we start next week?', created_at: '2026-12-02T14:00:00Z' }],
      emailRows: [{
        id: 'e-news',
        received_at: '2026-12-06T22:00:00Z',
        from_address: 'alex.demo@example.test',
        subject: 'Re: December Pest Insider',
        body_text: 'Unsubscribe',
        authentication_results: 'dkim=pass header.d=example.test',
      }],
    });
    expect(await shouldPauseEstimateExpiry(newsletterConn, baseEst, { explicitExpiry: true, now })).toBe(true);

    // Unscoped decline email does NOT drop another open estimate's existing SMS hold
    const multiOpenConn = makeConn({
      hasOtherOpenEstimate: true,
      smsRows: [{ id: 's1', body: 'Question about lawn timing?', created_at: '2026-12-02T14:00:00Z' }],
      emailRows: [{
        id: 'e-other-decline',
        received_at: '2026-12-06T22:00:00Z',
        from_address: 'alex.demo@example.test',
        subject: 'Re: Should I close out your pest control estimate, Alex?',
        body_text: 'Please close my estimate.',
        authentication_results: 'dkim=pass header.d=example.test',
      }],
    });
    expect(await shouldPauseEstimateExpiry(multiOpenConn, baseEst, { explicitExpiry: true, now })).toBe(true);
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
    expires_at: '2026-12-11T16:24:00.000Z',
    monthly_total: '42.00',
    onetime_total: '99.00',
    estimate_data: {},
    breakup_message_id: 'em-send-1',
    breakup_subject: 'Should I close out your pest control estimate, Jordan?',
    breakup_recipient_email: 'jordan.sample@example.test',
    breakup_trigger_event_id: 'estimate_followup_engage_expiring_engaged:est-demo-1:2026-12-11T16:24:00.000Z',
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
    liveLockedCategory = 'RESIDENTIAL',
    liveLockedExpiresAt = '2026-12-11T16:24:00.000Z',
    liveLockedEstimateData = {},
    hasDeposit = false,
    openCount = 1,
    alreadyShadowed = false,
    hasOtherActiveEstimate = false,
    pipelineStage = 'quoted',
    waveguardTier = null,
    billingMode = null,
    conflictBreakup = false,
    breakupRecipientEmail = 'jordan.sample@example.test',
    inboundOverride = null,
    newerEmailInTrx = false,
    pendingLiveDigestRows = [],
  } = {}) {
    const updates = [];
    const estCandidate = {
      ...candidateRow,
      breakup_recipient_email: breakupRecipientEmail,
      estimate_data: alreadyShadowed ? { replyAutoCloseShadow: { emailId: 'email-demo-1' } } : {},
    };
    const inboundRow = inboundOverride ? { ...inboundDecline, ...inboundOverride } : inboundDecline;

    const conn = jest.fn((table) => {
      const q = {};
      let isCount = false;
      let sawWhereNot = false;
      let sawStrictlyAfter = false;
      let pendingDigestField = null;
      const chain = () => q;
      ['join', 'andWhere', 'orWhere', 'orWhereRaw', 'whereIn', 'whereNotIn', 'whereNull', 'whereNotNull', 'orderBy', 'limit', 'forUpdate'].forEach((m) => {
        q[m] = jest.fn(chain);
      });
      q.where = jest.fn((a, b) => {
        if (a === 'received_at' && b === '>') sawStrictlyAfter = true;
        return q;
      });
      q.whereRaw = jest.fn((sql, bindings) => {
        if (String(sql).includes('digestPending')) pendingDigestField = bindings?.[0] || null;
        return q;
      });
      q.whereNot = jest.fn(() => { sawWhereNot = true; return q; });
      q.count = jest.fn(() => { isCount = true; return q; });
      q.select = jest.fn(async () => {
        if (table === 'estimates as e') return [estCandidate];
        if (table === 'estimates' && pendingDigestField === 'replyAutoClose') return pendingLiveDigestRows;
        return [];
      });
      q.first = jest.fn(async () => {
        if (table === 'emails') return sawStrictlyAfter ? (newerEmailInTrx ? { id: 'email-newer' } : null) : inboundRow;
        if (table === 'email_messages') return conflictBreakup ? { id: 'em-sibling-conflict' } : null;
        if (table === 'estimate_deposits') return hasDeposit ? { id: 'dep-1' } : null;
        if (table === 'scheduled_services') return null;
        if (table === 'messages') return null;
        if (table === 'customers') {
          return isCount
            ? { c: '1' }
            : { email: 'jordan.sample@example.test', phone: '(941) 555-0192', monthly_rate: null, waveguard_tier: waveguardTier, billing_mode: billingMode, pipeline_stage: pipelineStage };
        }
        if (table === 'estimates') {
          if (isCount) return { c: String(openCount) };
          if (sawWhereNot) return hasOtherActiveEstimate ? { id: 'est-other-1' } : null;
          return {
            id: candidateRow.id, status: liveLockedStatus, archived_at: null, accepted_at: null, declined_at: null,
            expires_at: liveLockedExpiresAt, customer_id: candidateRow.customer_id, customer_email: candidateRow.customer_email,
            customer_phone: candidateRow.customer_phone, category: liveLockedCategory, estimate_data: liveLockedEstimateData,
          };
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

  test('shadow mode (gate off) stamps audit with digestPending, clears via in_app or raiseAdminAlert fallback, and retains pending on write failure', async () => {
    const deliverOpsDigest = jest.fn(async () => ({ ok: true, channel: 'in_app', id: 'notif-1' }));
    const notifyAdmin = jest.fn(async () => ({ id: 'bell-fallback-1' }));
    jest.doMock('../services/ops-digest', () => ({ deliverOpsDigest }));
    jest.doMock('../services/notification-service', () => ({ notifyAdmin }));
    jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
    jest.doMock('../services/email/inbox-hygiene', () => ({
      hasAlignedAuth: jest.fn((auth) => String(auth || '').includes('dkim=pass')),
    }));

    const { sweepEstimateReplyDeclines } = require('../services/estimate-reply-decline-sweep');
    const okRun = makeSweepDb();
    const res = await sweepEstimateReplyDeclines({ conn: okRun.conn, now, env: {} });
    expect(res.mode).toBe('shadow');
    expect(res.matched).toBe(1);
    expect(okRun.updates[0].payload.status).toBeUndefined();
    expect(okRun.updates[0].payload.estimate_data.bindings[0]).toContain('"digestPending":true');
    expect(okRun.updates[1].payload.estimate_data.bindings[2]).toContain('"digestPending":false');
    expect(deliverOpsDigest).toHaveBeenCalledTimes(1);
    expect(deliverOpsDigest.mock.calls[0][0].text).toContain('[SHADOW would close] EST-2026-7777');

    // When in-app digest gate is off, raiseAdminAlert fallback validates via composeAdminAlert, delivers bell, and clears digestPending
    deliverOpsDigest.mockResolvedValueOnce({ ok: true, channel: 'email' });
    const fallbackRun = makeSweepDb();
    await sweepEstimateReplyDeclines({ conn: fallbackRun.conn, now, env: {} });
    expect(notifyAdmin).toHaveBeenCalledTimes(1);
    expect(fallbackRun.updates).toHaveLength(2);

    // When deliverOpsDigest returns suppressed (id: null) and raiseAdminAlert returns suppressed (no id), digestPending stays true
    deliverOpsDigest.mockResolvedValueOnce({ ok: true, channel: 'in_app', id: null });
    notifyAdmin.mockResolvedValueOnce({ suppressed: true });
    const retryRun = makeSweepDb();
    await sweepEstimateReplyDeclines({ conn: retryRun.conn, now, env: {} });
    expect(retryRun.updates).toHaveLength(1);
    expect(retryRun.updates[0].payload.estimate_data.bindings[0]).toContain('"digestPending":true');

    // Pending live closure digest still drains even after gate returns to shadow (env: {})
    deliverOpsDigest.mockClear();
    const drainRun = makeSweepDb({
      alreadyShadowed: true,
      pendingLiveDigestRows: [{
        id: 'est-prev-live', estimate_slug: 'EST-2026-7700', customer_name: 'Sam Sample',
        monthly_total: '45.00', onetime_total: '0',
        estimate_data: { replyAutoClose: { digestPending: true, declineReason: 'Went with competitor' } },
      }],
    });
    await sweepEstimateReplyDeclines({ conn: drainRun.conn, now, env: {} });
    expect(deliverOpsDigest).toHaveBeenCalledTimes(1);
    expect(deliverOpsDigest.mock.calls[0][0].text).toContain('[CLOSED] EST-2026-7700');
  });

  test('shadow mode is idempotent and does not re-emit already shadowed emails', async () => {
    const deliverOpsDigest = jest.fn(async () => ({ ok: true, channel: 'in_app', id: 'n1' }));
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

  test('live mode enforces every safety guard: WaveGuard tier, sibling breakup conflict, recipient snapshot, commercial recheck, deposit, and other active estimate', async () => {
    const deliverOpsDigest = jest.fn(async () => ({ ok: true, channel: 'in_app', id: 'n2' }));
    jest.doMock('../services/ops-digest', () => ({ deliverOpsDigest }));
    jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
    jest.doMock('../services/email/inbox-hygiene', () => ({
      hasAlignedAuth: jest.fn((auth) => String(auth || '').includes('dkim=pass')),
    }));

    const { sweepEstimateReplyDeclines } = require('../services/estimate-reply-decline-sweep');
    const liveEnv = { GATE_ESTIMATE_REPLY_AUTO_CLOSE: 'true' };

    // Happy path
    const liveRun = makeSweepDb({ liveLockedStatus: 'viewed' });
    const res = await sweepEstimateReplyDeclines({ conn: liveRun.conn, now, env: liveEnv });
    expect(res.mode).toBe('live');
    expect(res.matched).toBe(1);
    const estUp = liveRun.updates.find((u) => u.table === 'estimates').payload;
    expect(estUp.status).toBe('declined');
    expect(estUp.disposition.__raw).toContain('COALESCE(disposition');
    expect(estUp.disposition.bindings).toEqual(['declined_competitor', 'declined_competitor']);
    expect(estUp.decline_reason.__raw).toContain('COALESCE(decline_reason');
    expect(estUp.decline_reason.bindings).toEqual(['Went with competitor']);
    expect(liveRun.updates.find((u) => u.table === 'leads').payload.status).toBe('lost');

    // Pending linkage invalidation aborts live close
    const linkRun = makeSweepDb({ liveLockedEstimateData: { estimatorEngine: { invalidation_pending_at: '2026-12-10T10:00:00Z' } } });
    expect((await sweepEstimateReplyDeclines({ conn: linkRun.conn, now, env: liveEnv })).matched).toBe(0);

    // Lead-less call estimate carrying nested estimatorEngine.callLogId still runs staleCallLinkageReason and aborts on missing/quarantined call
    const nestedCallRun = makeSweepDb({ liveLockedEstimateData: { estimatorEngine: { callLogId: 'call-missing-1' } } });
    expect((await sweepEstimateReplyDeclines({ conn: nestedCallRun.conn, now, env: liveEnv })).matched).toBe(0);

    // Concurrent acceptance wins
    expect((await sweepEstimateReplyDeclines({ conn: makeSweepDb({ liveLockedStatus: 'accepted' }).conn, now, env: liveEnv })).matched).toBe(0);
    // Locked row edited to COMMERCIAL aborts live commit
    expect((await sweepEstimateReplyDeclines({ conn: makeSweepDb({ liveLockedCategory: 'COMMERCIAL' }).conn, now, env: liveEnv })).matched).toBe(0);
    // Active deposit blocks live auto-close (zero refunds)
    expect((await sweepEstimateReplyDeclines({ conn: makeSweepDb({ hasDeposit: true }).conn, now, env: liveEnv })).matched).toBe(0);
    // WaveGuard tier member with $0 monthly_rate is protected
    expect((await sweepEstimateReplyDeclines({ conn: makeSweepDb({ waveguardTier: 'Gold' }).conn, now, env: liveEnv })).matched).toBe(0);
    // Explicit monthly_membership lane with $0 rate & no tier is protected (resolveBillingLane().mode)
    expect((await sweepEstimateReplyDeclines({ conn: makeSweepDb({ billingMode: 'monthly_membership' }).conn, now, env: liveEnv })).matched).toBe(0);
    // Extended estimate deadline (expires_at moved past breakup trigger suffix) aborts live close
    expect((await sweepEstimateReplyDeclines({ conn: makeSweepDb({ liveLockedExpiresAt: '2026-12-20T16:24:00.000Z' }).conn, now, env: liveEnv })).matched).toBe(0);
    // Existing active_customer add-on quote is protected
    expect((await sweepEstimateReplyDeclines({ conn: makeSweepDb({ pipelineStage: 'active_customer' }).conn, now, env: liveEnv })).matched).toBe(0);
    // Conflicting sibling breakup email with same subject blocks auto-close
    expect((await sweepEstimateReplyDeclines({ conn: makeSweepDb({ conflictBreakup: true }).conn, now, env: liveEnv })).matched).toBe(0);
    // Recipient snapshot mismatch blocks auto-close
    expect((await sweepEstimateReplyDeclines({ conn: makeSweepDb({ breakupRecipientEmail: 'other@example.test' }).conn, now, env: liveEnv })).matched).toBe(0);
    // Truncated snippet never overrides full body_html containing a veto question
    const htmlVeto = makeSweepDb({
      inboundOverride: { body_text: '', snippet: 'Please close my estimate.', body_html: '<p>Please close my estimate. Actually, can you quote quarterly?</p>' },
    });
    expect((await sweepEstimateReplyDeclines({ conn: htmlVeto.conn, now, env: liveEnv })).matched).toBe(0);
    // Another active/accepted estimate leaves linked lead untouched
    const otherEst = makeSweepDb({ hasOtherActiveEstimate: true });
    expect((await sweepEstimateReplyDeclines({ conn: otherEst.conn, now, env: liveEnv })).matched).toBe(1);
    expect(otherEst.updates.find((u) => u.table === 'leads')).toBeUndefined();
  });
});
