/**
 * Email agent spam-only safety guards (owner ruling 2026-12-01):
 * - marketing_newsletter emails are never auto-archived or auto-unsubscribed;
 * - automated spam quarantine requires confidence >= 0.90;
 * - authenticated replies on threads Waves started never get quarantined,
 *   trashed by stale spam_auto blocks, or auto-blocked;
 * - authenticated account/verification/directory/interview emails never get
 *   quarantined on an AI spam guess, while spoofed phishing still quarantines;
 * - explicit staff "Mark as Spam" picks (staff_label: true) still quarantine.
 */

jest.mock('googleapis', () => ({ google: {} }));
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/email/gmail-client', () => ({
  trashMessage: jest.fn(),
  archiveMessage: jest.fn(),
  modifyLabels: jest.fn(),
  ensureLabel: jest.fn(async () => 'Label_Quarantine'),
  getAuthClient: jest.fn(async () => null),
  getMessageLabels: jest.fn(async () => ['INBOX']),
  listAllMessages: jest.fn(async () => ({ messages: [], truncated: false })),
}));
jest.mock('../services/email/auto-unsubscribe', () => ({
  autoUnsubscribe: jest.fn(async () => ({ method: 'list_header_one_click', confirmed: true })),
}));

const db = require('../models/db');
const gmailClient = require('../services/email/gmail-client');
const { autoUnsubscribe } = require('../services/email/auto-unsubscribe');
const {
  executeAutoAction,
  handleSpam,
  SPAM_MIN_CONFIDENCE,
  isTransactionalOrAccountEmail,
} = require('../services/email/email-actions');
const {
  isBlocked,
  blockSpamSender,
  hasWavesOutboundToSenderInThread,
} = require('../services/email/spam-blocker');

const CHAIN_METHODS = [
  'where', 'orWhere', 'whereRaw', 'orWhereRaw', 'whereNot', 'whereNotIn',
  'whereIn', 'whereNull', 'whereNotNull', 'orWhereNotIn', 'orWhereNull',
  'orderBy', 'limit',
];

function setupDb({ first = {}, select = {} } = {}) {
  const state = { updates: [], inserts: [], deletes: [], increments: [], selects: [] };
  const firstQ = Object.fromEntries(Object.entries(first).map(([k, v]) => [k, [...v]]));
  const selectQ = Object.fromEntries(Object.entries(select).map(([k, v]) => [k, [...v]]));

  db.mockImplementation((table) => {
    const b = {};
    for (const m of CHAIN_METHODS) {
      b[m] = jest.fn((...args) => {
        if (typeof args[0] === 'function') args[0].call(b, b);
        return b;
      });
    }
    b.first = jest.fn(async () => {
      const q = firstQ[table];
      return q && q.length ? q.shift() : null;
    });
    b.select = jest.fn((...cols) => {
      state.selects.push({ table, cols });
      return b;
    });
    b.then = (resolve, reject) => {
      const q = selectQ[table];
      return Promise.resolve(q && q.length ? q.shift() : []).then(resolve, reject);
    };
    b.update = jest.fn(async (patch) => {
      state.updates.push({ table, patch });
      return 1;
    });
    b.insert = jest.fn((row) => {
      state.inserts.push({ table, row });
      return Promise.resolve([row]);
    });
    b.del = jest.fn(async () => {
      state.deletes.push(table);
      return 1;
    });
    b.increment = jest.fn(async (col, amt) => {
      state.increments.push({ table, col, amt });
      return 1;
    });
    return b;
  });
  return state;
}

const AUTH_FOR = (domain) => `mx.google.com; dkim=pass header.d=${domain}; spf=pass smtp.mailfrom=sender@${domain}`;

afterEach(() => {
  jest.clearAllMocks();
});

describe('Problem 1 fix: marketing_newsletter never auto-archives or auto-unsubscribes', () => {
  test('keeps non-customer newsletters in inbox without archiving or unsubscribing', async () => {
    const state = setupDb();
    await executeAutoAction({
      id: 'e-news-1',
      gmail_id: 'g-news-1',
      from_address: 'alerts@neighbor-board.example',
      subject: 'A neighbor needs a pest control pro',
      list_unsubscribe: '<https://neighbor-board.example/unsub>',
      authentication_results: AUTH_FOR('neighbor-board.example'),
    }, { category: 'marketing_newsletter', confidence: 0.95 });

    expect(gmailClient.archiveMessage).not.toHaveBeenCalled();
    expect(autoUnsubscribe).not.toHaveBeenCalled();
    const patch = state.updates.find((u) => u.table === 'emails')?.patch;
    expect(patch).toMatchObject({ is_archived: false, auto_action: 'newsletter_kept' });
  });
});

describe('Problem 2 fix: spam confidence floor, outbound threads, and transactional guard', () => {
  test('keeps low-confidence automated spam (< 0.90) in inbox without quarantining', async () => {
    const state = setupDb();
    await handleSpam({
      id: 'e-low-1',
      gmail_id: 'g-low-1',
      from_address: 'editor@localmag.example',
      subject: 'Local Feature Follow-up',
      authentication_results: AUTH_FOR('localmag.example'),
    }, { category: 'spam', confidence: SPAM_MIN_CONFIDENCE - 0.15 });

    expect(gmailClient.ensureLabel).not.toHaveBeenCalled();
    expect(gmailClient.modifyLabels).not.toHaveBeenCalled();
    const patch = state.updates.find((u) => u.table === 'emails')?.patch;
    expect(patch).toMatchObject({ is_archived: false, auto_action: 'spam_low_confidence_kept' });
  });

  test('quarantines high-confidence (>= 0.90) cold spam normally', async () => {
    const state = setupDb();
    await handleSpam({
      id: 'e-cold-1',
      gmail_id: 'g-cold-1',
      from_address: 'sales@cold-seo-agency.example',
      subject: 'Ideas to improve your website search visibility',
      authentication_results: AUTH_FOR('cold-seo-agency.example'),
    }, { category: 'spam', confidence: 0.96 });

    expect(gmailClient.ensureLabel).toHaveBeenCalledWith('Quarantine');
    expect(gmailClient.modifyLabels).toHaveBeenCalledWith('g-cold-1', ['Label_Quarantine'], ['INBOX']);
    const patch = state.updates.find((u) => u.table === 'emails')?.patch;
    expect(patch.auto_action).toBe('spam_quarantined');
  });

  test('honors explicit staff_label spam pick even on transactional-looking subject', async () => {
    const state = setupDb();
    await handleSpam({
      id: 'e-staff-1',
      gmail_id: 'g-staff-1',
      from_address: 'promo@directory.example',
      subject: 'Verify your business on Directory',
      authentication_results: AUTH_FOR('directory.example'),
    }, { category: 'spam', confidence: 1, staff_label: true });

    expect(gmailClient.ensureLabel).toHaveBeenCalledWith('Quarantine');
    const patch = state.updates.find((u) => u.table === 'emails')?.patch;
    expect(patch.auto_action).toBe('spam_quarantined');
  });

  test('skips quarantine for authenticated reply on an outbound thread Waves started', async () => {
    const state = setupDb({
      select: {
        emails: [[{ to_address: 'rep@localchamber.example', cc_address: null, bcc_address: null }]],
      },
    });
    await handleSpam({
      id: 'e-thread-1',
      gmail_id: 'g-thread-1',
      gmail_thread_id: 'thread-chamber-1',
      from_address: 'rep@localchamber.example',
      subject: 'Re: Chamber membership inquiry',
      received_at: new Date('2026-11-29T22:06:00Z'),
      authentication_results: AUTH_FOR('localchamber.example'),
    }, { category: 'spam', confidence: 0.98 });

    expect(gmailClient.ensureLabel).not.toHaveBeenCalled();
    const patch = state.updates.find((u) => u.table === 'emails')?.patch;
    expect(patch).toMatchObject({ is_archived: false, auto_action: 'spam_skipped_outbound_thread' });
  });

  test('does NOT skip quarantine for spoofed (unauthenticated) reply claiming an outbound thread', async () => {
    const state = setupDb({
      select: {
        emails: [[{ to_address: 'rep@localchamber.example', cc_address: null, bcc_address: null }]],
      },
    });
    await handleSpam({
      id: 'e-spoof-thread',
      gmail_id: 'g-spoof-thread',
      gmail_thread_id: 'thread-chamber-1',
      from_address: 'rep@localchamber.example',
      subject: 'Re: Chamber membership inquiry',
      authentication_results: 'mx.google.com; spf=fail smtp.mailfrom=evil.example; dkim=none',
    }, { category: 'spam', confidence: 0.98 });

    expect(gmailClient.ensureLabel).toHaveBeenCalledWith('Quarantine');
    const patch = state.updates.find((u) => u.table === 'emails')?.patch;
    expect(patch.auto_action).toBe('spam_quarantined');
  });

  test('skips quarantine for authenticated directory verification / live-listing / interview emails', async () => {
    const safeSubjects = [
      'Verify your business on List Your Business',
      'Your business "Waves Pest Control Lakewood Ranch" is now live',
      'Confirm Waves Pest Control Lakewood Ranch on ExampleDir',
      'Your Waves Pest Control Sarasota — Pest Control is now live on ExampleDir',
      'Your ExampleDir account for Waves Pest Control Lakewood Ranch',
      'Your ExampleDir account is ready — Waves Pest Control Sarasota',
      'Your ExampleDir code: 979645',
      'You’ve claimed Waves Pest Control Lakewood Ranch on ExampleDir',
      'Got it — your Waves Pest Control Parrish claim is in',
      'Business Profile Updated – exampledir.com',
      'Local Magazine Interview Update',
    ];
    for (const subject of safeSubjects) {
      expect(isTransactionalOrAccountEmail({ subject })).toBe(true);
    }

    const coldSpamSubjects = [
      'Ideas to improve your website search visibility',
      'capital for Waves Pest Control Bradenton',
      'Need to Upgrade Your Existing App? | www.palmettoflpestcontrol.com',
      'Website Redesign',
      'New Google Review For Waves Pest Control',
    ];
    for (const subject of coldSpamSubjects) {
      expect(isTransactionalOrAccountEmail({ subject })).toBe(false);
    }

    const state = setupDb();
    await handleSpam({
      id: 'e-dir-1',
      gmail_id: 'g-dir-1',
      from_address: 'info@directory.example',
      subject: 'Verify your business on Directory',
      authentication_results: AUTH_FOR('directory.example'),
    }, { category: 'spam', confidence: 0.95 });

    expect(gmailClient.ensureLabel).not.toHaveBeenCalled();
    const patch = state.updates.find((u) => u.table === 'emails')?.patch;
    expect(patch).toMatchObject({ is_archived: false, auto_action: 'spam_skipped_transactional' });
  });

  test('still quarantines unauthenticated phishing using a verification subject', async () => {
    const state = setupDb();
    await handleSpam({
      id: 'e-phish-1',
      gmail_id: 'g-phish-1',
      from_address: 'security@bank.example',
      subject: 'Verify your account immediately',
      authentication_results: 'mx.google.com; spf=fail smtp.mailfrom=phish.example; dkim=none',
    }, { category: 'spam', confidence: 0.97 });

    expect(gmailClient.ensureLabel).toHaveBeenCalledWith('Quarantine');
    const patch = state.updates.find((u) => u.table === 'emails')?.patch;
    expect(patch.auto_action).toBe('spam_quarantined');
  });
});

describe('spam-blocker outbound thread protection', () => {
  test('isBlocked unwinds a stale spam_auto block when Waves started the thread', async () => {
    const state = setupDb({
      first: {
        blocked_email_senders: [
          { id: 'blk-chamber', email_address: 'rep@localchamber.example', reason: 'spam_auto', gmail_filter_id: null },
          null,
          { id: 'blk-chamber', email_address: 'rep@localchamber.example', reason: 'spam_auto', gmail_filter_id: null },
        ],
      },
      select: {
        emails: [
          [{ to_address: 'rep@localchamber.example', cc_address: null, bcc_address: null }],
          [],
        ],
      },
    });

    const blocked = await isBlocked('rep@localchamber.example', {
      gmailId: 'g-reply-1',
      gmailThreadId: 'thread-chamber-1',
      authResults: AUTH_FOR('localchamber.example'),
      receivedAt: new Date('2026-11-29T22:06:00Z'),
    });

    expect(blocked).toBe(false);
    expect(state.deletes).toContain('blocked_email_senders');
  });

  test('isBlocked keeps an overlapping MANUAL domain block enforced even on an outbound thread with a stale spam_auto exact block', async () => {
    const state = setupDb({
      first: {
        blocked_email_senders: [
          { id: 'blk-auto-exact', email_address: 'rep@spamdomain.example', reason: 'spam_auto', gmail_filter_id: null },
          { id: 'blk-manual-domain', email_address: null, domain: 'spamdomain.example', reason: 'Manual block', gmail_filter_id: null },
        ],
      },
      select: {
        emails: [
          [{ to_address: 'rep@spamdomain.example', cc_address: null, bcc_address: null }],
        ],
      },
    });

    const blocked = await isBlocked('rep@spamdomain.example', {
      gmailId: 'g-reply-overlap',
      gmailThreadId: 'thread-overlap-1',
      authResults: AUTH_FOR('spamdomain.example'),
      receivedAt: new Date('2026-11-29T22:06:00Z'),
    });

    expect(blocked).toBe(true);
    expect(state.deletes).toHaveLength(0);
    expect(gmailClient.modifyLabels).not.toHaveBeenCalled();
    expect(state.increments).toHaveLength(1);
  });

  test('isBlocked keeps a MANUAL block enforced even on an outbound thread', async () => {
    const state = setupDb({
      first: {
        blocked_email_senders: [
          { id: 'blk-manual', email_address: 'rep@localchamber.example', reason: 'manual', gmail_filter_id: null },
        ],
      },
    });

    const blocked = await isBlocked('rep@localchamber.example', {
      gmailId: 'g-reply-2',
      gmailThreadId: 'thread-chamber-1',
      authResults: AUTH_FOR('localchamber.example'),
    });

    expect(blocked).toBe(true);
    expect(state.deletes).toHaveLength(0);
    expect(state.increments).toHaveLength(1);
  });

  test('blockSpamSender refuses to auto-block an authenticated sender on a Waves-initiated thread', async () => {
    const state = setupDb({
      select: {
        emails: [[{ to_address: 'colleague@partner.example', cc_address: null, bcc_address: null }]],
      },
    });

    await blockSpamSender({
      id: 'e-partner-reply',
      gmail_thread_id: 'thread-partner-1',
      from_address: 'other@partner.example',
      received_at: new Date('2026-11-29T22:06:00Z'),
      authentication_results: AUTH_FOR('partner.example'),
    });

    expect(state.inserts).toHaveLength(0);
  });

  test('hasWavesOutboundToSenderInThread matches colleague on non-shared domain but not unrelated Gmail user', async () => {
    setupDb({
      select: {
        emails: [
          [{ to_address: 'alice@gmail.com', cc_address: null, bcc_address: null }],
        ],
      },
    });
    await expect(hasWavesOutboundToSenderInThread({
      gmailThreadId: 't-shared',
      fromAddress: 'bob@gmail.com',
      authResults: AUTH_FOR('gmail.com'),
    })).resolves.toBe(false);
  });

  test('sweepQuarantine selects thread/auth/received_at so deferred blocking skips Waves-initiated threads', async () => {
    const { sweepQuarantine } = require('../services/email/inbox-hygiene');
    const state = setupDb({
      select: {
        emails: [
          [], // stuck spam_trashing
          [], // stale spam_reclassifying
          [], // stranded cancels
          [], // stale spam_trashed_blocking
          [], // block_pending retry
          [], // ambiguous quarantine
          [{
            id: 'e-quar-thread',
            gmail_id: 'g-quar-thread',
            gmail_thread_id: 'thread-waves-99',
            from_address: 'rep@partner.example',
            received_at: new Date('2026-11-29T12:00:00Z'),
            authentication_results: AUTH_FOR('partner.example'),
          }], // aged quarantined rows
          [{ to_address: 'rep@partner.example', cc_address: null, bcc_address: null }], // prior Waves SENT in thread
        ],
      },
    });
    gmailClient.getMessageLabels.mockResolvedValueOnce(['Label_Quarantine']);

    const result = await sweepQuarantine(new Date('2026-12-01T12:00:00Z'));

    expect(result.trashed).toBe(1);
    expect(state.inserts.filter((i) => i.table === 'blocked_email_senders')).toHaveLength(0);
    const threadAwareSelects = state.selects.filter(
      (s) => s.table === 'emails'
        && s.cols.includes('gmail_thread_id')
        && s.cols.includes('authentication_results')
        && s.cols.includes('received_at')
    );
    expect(threadAwareSelects).toHaveLength(3);
  });
});
