'use strict';

/**
 * Regulatory email alert hygiene (owner ruling 2026-12-15):
 * - Stale (>14d received_at) regulatory emails never fire urgent bells.
 * - Real compliance agencies (Sunbiz, FDACS, FL DOR, CFO, IRS, SSA, etc.) alert immediately.
 * - Non-urgent gov broadcasts (DHS TPS bulletins, county purchasing RFBs, non-allowlisted
 *   .gov mailing lists) settle quietly to regulatory_digest_only for Monday's summary and
 *   are NEVER unsubscribed; compliance deadlines (license renewal, hearing, tax filing)
 *   still alert immediately even from GovDelivery/DHS.
 */

jest.mock('googleapis', () => ({ google: {} }));
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/notification-triggers', () => ({
  triggerNotification: jest.fn(async () => ({ bellWritten: true, push: { sent: 1 } })),
}));
jest.mock('../services/email/gmail-client', () => ({
  trashMessage: jest.fn(async () => {}),
  archiveMessage: jest.fn(async () => {}),
  modifyLabels: jest.fn(async () => {}),
  ensureLabel: jest.fn(async () => 'Label_Quarantine'),
  getThread: jest.fn(async () => ({ messages: [] })),
  getAuthClient: jest.fn(async () => null),
  getMessageLabels: jest.fn(async () => ['INBOX']),
  listAllMessages: jest.fn(async () => ({ messages: [], truncated: false })),
}));
jest.mock('../services/email/auto-unsubscribe', () => ({
  autoUnsubscribe: jest.fn(async () => ({ method: 'list_header_one_click', confirmed: true })),
}));

const db = require('../models/db');
const { triggerNotification } = require('../services/notification-triggers');
const { autoUnsubscribe } = require('../services/email/auto-unsubscribe');
const {
  handleRegulatoryEmail,
  sweepPendingRegulatoryAlerts,
  isStaleRegulatoryEmail,
  regulatoryDigestOnlyReason,
  REGULATORY_ALERT_STALE_SKIPPED,
  REGULATORY_DIGEST_ONLY,
} = require('../services/email/email-actions');
const { mergePreservedDigestMeta } = require('../services/email/regulatory-email-rules');
const { isGovernmentDomain } = require('../services/email/spam-blocker');
const {
  collectWeeklyGovDigestSummary,
  collectMorningDigestActionSections,
  collectUrgentVendorAndAccountItems,
} = require('../services/email/inbox-hygiene');

const CHAIN_METHODS = [
  'where', 'orWhere', 'whereRaw', 'orWhereRaw', 'whereNot', 'whereNotIn',
  'whereIn', 'whereNull', 'whereNotNull', 'orWhereNotIn', 'orWhereNull',
  'orderBy', 'limit', 'select', 'count',
];

function setupDb({ first = {}, select = {}, raw = [] } = {}) {
  const state = { updates: [], rawCalls: [] };
  const firstQ = Object.fromEntries(Object.entries(first).map(([k, v]) => [k, [...v]]));
  const selectQ = Object.fromEntries(Object.entries(select).map(([k, v]) => [k, [...v]]));
  const rawQ = [...raw];
  db.raw = jest.fn((sql, bindings) => {
    state.rawCalls.push({ sql, bindings });
    return Object.assign(Promise.resolve({ rows: rawQ.length ? rawQ.shift() : [] }), { __rawSql: sql, __bindings: bindings });
  });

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
    b.update = jest.fn(async (patch) => {
      state.updates.push({ table, patch });
      return 1;
    });
    b.then = (resolve, reject) => {
      const q = selectQ[table];
      return Promise.resolve(q && q.length ? q.shift() : []).then(resolve, reject);
    };
    return b;
  });
  return state;
}

const NOW = new Date('2026-12-15T05:40:00Z');

afterEach(() => {
  jest.clearAllMocks();
});

describe('Regulatory email 14-day age limit', () => {
  test('skips urgent alert for an 8-month-old Sunbiz reminder and marks regulatory_alert_stale_skipped', async () => {
    const state = setupDb();
    const staleEmail = {
      id: 'em-sunbiz-april',
      from_name: 'Florida Division of Corporations',
      from_address: 'notices@dos.myflorida.com',
      subject: '2026 Florida Annual Report Reminder - L24000068475',
      received_at: '2026-04-11T10:00:00Z',
      auto_action: null,
    };

    expect(isStaleRegulatoryEmail(staleEmail, NOW)).toBe(true);
    await handleRegulatoryEmail(staleEmail, { category: 'regulatory', summary: 'Annual report due May 1.' }, { now: NOW });

    expect(triggerNotification).not.toHaveBeenCalled();
    expect(state.updates).toHaveLength(1);
    expect(state.updates[0].patch.auto_action).toBe(REGULATORY_ALERT_STALE_SKIPPED);
  });

  test('alerts immediately for a fresh (<14d) Sunbiz or FDACS notice', async () => {
    const state = setupDb();
    const freshEmail = {
      id: 'em-sunbiz-fresh',
      from_name: 'Sunbiz',
      from_address: 'noreply@sunbiz.org',
      subject: '2027 Annual Report Reminder',
      received_at: '2026-12-14T14:00:00Z',
      list_unsubscribe: '<https://sunbiz.org/unsub>',
      auto_action: null,
    };

    expect(isStaleRegulatoryEmail(freshEmail, NOW)).toBe(false);
    await handleRegulatoryEmail(freshEmail, { category: 'regulatory', summary: 'Annual report due.' }, { now: NOW });

    expect(triggerNotification).toHaveBeenCalledTimes(1);
    expect(state.updates[0].patch.auto_action).toBe('regulatory_alerted');
  });

  test('sweepPendingRegulatoryAlerts settles previously-staged stale rows without ringing', async () => {
    const state = setupDb({
      select: {
        emails: [[{
          id: 'em-stale-pending',
          from_address: 'noreply@sunbiz.org',
          subject: 'Old annual report notice',
          received_at: '2026-04-11T10:00:00Z',
          auto_action: 'regulatory_alert_pending',
          extracted_data: JSON.stringify({ category: 'regulatory', summary: 'Old notice.' }),
        }]],
      },
    });

    const stats = await sweepPendingRegulatoryAlerts({ now: NOW });
    expect(stats).toEqual({ scanned: 1, succeeded: 1, failed: 0 });
    expect(triggerNotification).not.toHaveBeenCalled();
    expect(state.updates[0].patch.auto_action).toBe(REGULATORY_ALERT_STALE_SKIPPED);
  });
});

describe('Regulatory agency allowlist vs weekly gov broadcast digest', () => {
  test('treats myfloridacfo.com and govdelivery.com as protected government domains', () => {
    expect(isGovernmentDomain('myfloridacfo.com')).toBe(true);
    expect(isGovernmentDomain('public.govdelivery.com')).toBe(true);
  });

  test('routes DHS E-Verify general TPS bulletin to regulatory_digest_only without unsubscribing', async () => {
    const state = setupDb();
    const dhsBulletin = {
      id: 'em-dhs-tps',
      from_address: 'E-Verify.USCIS@messages.dhs.gov',
      subject: 'Secretary of Homeland Security Announces Termination of Temporary Protected Status for Country X, EADs Expire Feb. 12, 2027',
      body_text: 'After reviewing country conditions, DHS announced TPS updates for EAD holders.',
      received_at: '2026-12-14T20:52:00Z',
      list_unsubscribe: '<https://messages.dhs.gov/unsub>',
      has_attachments: false,
      auto_action: null,
    };

    expect(regulatoryDigestOnlyReason(dhsBulletin, { category: 'regulatory', is_urgent: false })).toBe('gov broadcast bulletin');
    await handleRegulatoryEmail(dhsBulletin, { category: 'regulatory', is_urgent: false }, { now: NOW });

    expect(triggerNotification).not.toHaveBeenCalled();
    expect(autoUnsubscribe).not.toHaveBeenCalled();
    expect(state.updates[0].patch.auto_action).toBe(REGULATORY_DIGEST_ONLY);
  });

  test('still alerts immediately when GovDelivery or DHS email contains compliance deadlines or TNC/NOI', async () => {
    const complianceCases = [
      {
        id: 'em-dhs-tnc',
        from_address: 'E-Verify.USCIS@messages.dhs.gov',
        subject: 'Action Required: Tentative Nonconfirmation (TNC) Case Number 202612345',
        body_text: 'Please respond within 8 federal government work days.',
      },
      {
        id: 'em-govdel-license',
        from_address: 'alerts@public.govdelivery.com',
        subject: 'License renewal due Friday',
        body_text: 'Submit your renewal packet before the deadline.',
      },
      {
        id: 'em-govdel-hearing',
        from_address: 'alerts@public.govdelivery.com',
        subject: 'Notice of hearing',
        body_text: 'Your hearing is scheduled for next Tuesday.',
      },
      {
        id: 'em-govdel-tax',
        from_address: 'alerts@public.govdelivery.com',
        subject: 'Tax filing due tomorrow',
        body_text: 'Complete your quarterly filing.',
      },
      {
        id: 'em-govdel-past-due',
        from_address: 'alerts@public.govdelivery.com',
        subject: 'Annual report past due',
        body_text: 'Please file by tomorrow to avoid dissolution.',
      },
      {
        id: 'em-govdel-monday-due',
        from_address: 'alerts@public.govdelivery.com',
        subject: 'Response due Monday',
        body_text: 'Response deadline tomorrow for account review.',
      },
      {
        id: 'em-govdel-numeric-date',
        from_address: 'alerts@public.govdelivery.com',
        subject: 'Registration due 12/15',
        body_text: 'Complete your state registration.',
        list_unsubscribe: '<https://public.govdelivery.com/unsub>',
      },
      {
        id: 'em-govdel-named-date',
        from_address: 'alerts@public.govdelivery.com',
        subject: 'Registration due December 15',
        body_text: 'Complete your state registration.',
        list_unsubscribe: '<https://public.govdelivery.com/unsub>',
      },
      {
        id: 'em-govdel-expires',
        from_address: 'alerts@public.govdelivery.com',
        subject: 'Your registration expires tomorrow',
        body_text: 'Respond by Friday to keep your registration active.',
        list_unsubscribe: '<https://public.govdelivery.com/unsub>',
      },
      {
        id: 'em-purchasing-award',
        from_address: 'bcc-purchasing@charlottecountyfl.gov',
        subject: 'Bid awarded to Waves Pest Control',
        body_text: 'Please review the attached contract paperwork.',
      },
    ];

    for (const c of complianceCases) {
      setupDb();
      const email = { ...c, received_at: '2026-12-14T20:52:00Z', has_attachments: false, auto_action: null };
      expect(regulatoryDigestOnlyReason(email, { category: 'regulatory', is_urgent: false })).toBeNull();
      await handleRegulatoryEmail(email, { category: 'regulatory', is_urgent: false }, { now: NOW });
      expect(triggerNotification).toHaveBeenCalledTimes(1);
      jest.clearAllMocks();
    }
  });

  test('allows urgent reclassification of a fresh regulatory_digest_only email to fire an owner alert', async () => {
    const state = setupDb();
    const email = {
      id: 'em-reclass-urgent',
      from_address: 'alerts@public.govdelivery.com',
      subject: 'Update on state registry',
      body_text: 'See details.',
      received_at: '2026-12-14T18:00:00Z',
      auto_action: REGULATORY_DIGEST_ONLY,
    };

    // Non-urgent replay stays quiet
    await handleRegulatoryEmail(email, { category: 'regulatory', is_urgent: false }, { now: NOW });
    expect(triggerNotification).not.toHaveBeenCalled();

    // Urgent reclassification fires the owner alert and settles to regulatory_alerted
    await handleRegulatoryEmail(email, { category: 'regulatory', is_urgent: true, summary: 'Urgent update.' }, { now: NOW });
    expect(triggerNotification).toHaveBeenCalledTimes(1);
    expect(state.updates[0].patch.auto_action).toBe('regulatory_alerted');
  });

  test('routes county purchasing RFB solicitation to regulatory_digest_only while alerting on county violation notice', async () => {
    const state = setupDb();
    const rfb = {
      id: 'em-county-rfb',
      from_address: 'bcc-purchasing@charlottecountyfl.gov',
      subject: 'Charlotte County Purchasing Request for Bid 27-162',
      body_text: '',
      received_at: '2026-12-11T16:56:00Z',
      has_attachments: false,
      auto_action: null,
    };

    expect(regulatoryDigestOnlyReason(rfb, { category: 'regulatory', is_urgent: false })).toBe('gov purchasing solicitation');
    expect(regulatoryDigestOnlyReason({
      ...rfb,
      subject: 'RFP #1234 Grounds Services',
    }, { category: 'regulatory', is_urgent: false })).toBe('gov purchasing solicitation');
    expect(regulatoryDigestOnlyReason({
      ...rfb,
      subject: 'RFB 27-162',
    }, { category: 'regulatory', is_urgent: false })).toBe('gov purchasing solicitation');
    await handleRegulatoryEmail(rfb, { category: 'regulatory', is_urgent: false }, { now: NOW });
    expect(triggerNotification).not.toHaveBeenCalled();
    expect(state.updates[0].patch.auto_action).toBe(REGULATORY_DIGEST_ONLY);
    expect(state.updates[0].patch.extracted_data.__rawSql).toContain('regulatory_digest_routed_at');
    expect(state.updates[0].patch.extracted_data.__bindings[0]).toBe(NOW.toISOString());

    const violation = {
      id: 'em-county-viol',
      from_address: 'code@charlottecountyfl.gov',
      subject: 'Notice of Violation — Permit Compliance Required',
      body_text: 'Inspection scheduled for your permit.',
      received_at: '2026-12-14T16:00:00Z',
      has_attachments: false,
      auto_action: null,
    };
    expect(regulatoryDigestOnlyReason(violation, { category: 'regulatory', is_urgent: false })).toBeNull();
    await handleRegulatoryEmail(violation, { category: 'regulatory', is_urgent: false }, { now: NOW });
    expect(triggerNotification).toHaveBeenCalledTimes(1);
  });

  test('routes non-allowlisted .gov newsletter blast to regulatory_digest_only but always alerts on allowlisted FDACS/DOR/IRS', async () => {
    const blast = {
      id: 'em-parks-blast',
      from_address: 'events@localparks.gov',
      subject: 'Winter Trail Map & Community Events',
      body_text: 'Join us for family nature walks this month.',
      list_unsubscribe: '<https://localparks.gov/unsub>',
      received_at: '2026-12-14T12:00:00Z',
      has_attachments: false,
    };
    expect(regulatoryDigestOnlyReason(blast, { category: 'regulatory', is_urgent: false })).toBe('non-allowlisted gov broadcast');

    for (const addr of ['notices@fdacs.gov', 'webmaster@floridarevenue.com', 'alerts@irs.gov', 'noreply@ssa.gov', 'info@sunbiz.org', 'notices@myfloridacfo.com']) {
      expect(regulatoryDigestOnlyReason({ ...blast, from_address: addr }, { category: 'regulatory', is_urgent: false })).toBeNull();
    }
  });
});

describe('Morning digest Monday weekly gov summary', () => {
  test('includes Monday weekly gov summary without flipping hasActionItems', async () => {
    const mondayMorning = new Date('2026-12-14T12:00:00Z');
    setupDb({
      raw: [[]],
      select: {
        emails: [
          [], // urgentOps
          [{ c: '0' }], // quarantine count
          [{ id: 'g1', from_address: 'E-Verify.USCIS@messages.dhs.gov', from_name: 'E-Verify', subject: 'TPS update', received_at: '2026-12-13T15:00:00Z' }],
        ],
      },
    });

    const out = await collectMorningDigestActionSections(mondayMorning);
    expect(out.hasActionItems).toBe(false);
    expect(out.weeklyGovDigest.total).toBe(1);
    expect(out.text).toContain('Gov broadcasts (weekly): E-Verify ("TPS update").');
  });

  test('skips weekly gov query on non-Monday days unless forced and excludes digest-only regulatory rows from urgentOps', async () => {
    const tuesday = new Date('2026-12-15T12:00:00Z');
    setupDb();
    expect(await collectWeeklyGovDigestSummary(tuesday)).toEqual({ total: 0, items: [] });

    setupDb({
      select: {
        emails: [[{ id: 'r1', from_address: 'bcc-purchasing@charlottecountyfl.gov', subject: 'RFB', classification: 'regulatory', auto_action: 'regulatory_digest_only', extracted_data: JSON.stringify({ is_urgent: true }) }]],
      },
    });
    expect(await collectUrgentVendorAndAccountItems(tuesday)).toEqual([]);
  });

  test('mergePreservedDigestMeta preserves valid routing timestamps and strips model-supplied spoofed keys', () => {
    const preserved = mergePreservedDigestMeta(
      JSON.stringify({ regulatory_digest_routed_at: '2026-12-13T15:00:00.000Z', regulatory_digest_reason: 'gov broadcast bulletin' }),
      { category: 'regulatory', summary: 'Updated summary', regulatory_digest_routed_at: 'not-a-date' },
    );
    expect(preserved).toEqual({
      category: 'regulatory',
      summary: 'Updated summary',
      regulatory_digest_routed_at: '2026-12-13T15:00:00.000Z',
      regulatory_digest_reason: 'gov broadcast bulletin',
    });

    const malformed = mergePreservedDigestMeta(
      JSON.stringify({ regulatory_digest_routed_at: 'invalid-ts' }),
      { category: 'regulatory', regulatory_digest_routed_at: 'also-invalid' },
    );
    expect(malformed).toEqual({ category: 'regulatory' });
  });
});
