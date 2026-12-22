'use strict';

/**
 * PR 2 — Admin -> Leads -> Follow-Up Workspace & automatic 90-Day Win-Back
 * (owner 2026-11-29 /grill-me Decisions 1, 2, 4, 5, 7, 10, 11, 12; $0/mo extra).
 * Synthetic fixtures only.
 */

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/email-division/eligibility', () => ({
  checkStaffDnc: jest.fn(async () => null),
  REASONS: { STAFF_DNC: 'STAFF_DNC' },
}));
jest.mock('../services/short-url', () => ({
  createShortCode: jest.fn(async () => ({
    code: 'wb-code-1',
    shortUrl: 'https://portal.wavespestcontrol.com/l/wb-code-1',
  })),
}));
jest.mock('../services/email-template-library', () => ({
  sendTemplate: jest.fn(async () => ({ sent: true, emailMessageId: 'em-1' })),
  thrownSendDeliveryOutcome: jest.fn((err) => (err && err.providerHandoffStarted ? 'uncertain' : 'not_sent')),
}));
jest.mock('../services/new-lead-drip-stops', () => ({
  newLeadDripStop: jest.fn(async () => null),
}));

const db = require('../models/db');
const { checkStaffDnc } = require('../services/email-division/eligibility');
const EmailTemplateLibrary = require('../services/email-template-library');
const { newLeadDripStop } = require('../services/new-lead-drip-stops');
const { leadFollowupWinbackLive } = require('../config/feature-gates');
const winbackMigration = require('../models/migrations/20261201020000_lead_followup_winback_sends');
const {
  getFollowUpQueue,
  dismissFollowUpItem,
  approveAndSendWinback,
  classifyTrack,
  buildSuggestedInquirySms,
  MAX_WINBACK_BATCH,
} = require('../services/lead-followup-queue');

const LEAD_PEST = '11111111-1111-4111-8111-111111111111';
const LEAD_LAWN = '22222222-2222-4222-8222-222222222222';
const LEAD_TERMITE = '33333333-3333-4333-8333-333333333333';
const EST_DRAFT = '44444444-4444-4444-8444-444444444444';
const CLAIM_ID = '55555555-5555-4555-8555-555555555555';

function chain({ result = [], first = null, returning = [] } = {}) {
  const q = {};
  [
    'where', 'whereRaw', 'whereIn', 'whereNot', 'whereNotIn', 'whereNull', 'whereNotNull',
    'whereNotExists', 'orWhere', 'orWhereRaw', 'join', 'leftJoin', 'on', 'orOn',
    'orderBy', 'limit', 'select', 'insert', 'onConflict', 'merge', 'forUpdate', 'max', 'count',
  ].forEach((m) => { q[m] = jest.fn(() => q); });
  q.first = jest.fn(async () => first);
  q.returning = jest.fn(async () => returning);
  q.update = jest.fn(async () => 1);
  q.then = (resolve, reject) => Promise.resolve(result).then(resolve, reject);
  q.catch = (reject) => Promise.resolve(result).catch(reject);
  return q;
}

function setDbQueues(queues, { existingTables = ['lead_followup_dismissals', 'lead_followup_winback_sends', 'new_lead_drip_hot_clicks'] } = {}) {
  const map = new Map(Object.entries(queues).map(([k, v]) => [k, [...v]]));
  db.mockImplementation((table) => {
    const base = String(table).split(/\s+/)[0];
    const q = map.get(base);
    if (!q || !q.length) throw new Error(`Unexpected db table: ${table}`);
    return q.shift();
  });
  db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  db.fn = { now: jest.fn(() => 'NOW()') };
  db.schema = {
    hasTable: jest.fn(async (name) => existingTables.includes(name)),
  };
  db.transaction = jest.fn(async (fn) => {
    const trx = (table) => db(table);
    trx.raw = db.raw;
    trx.schema = db.schema;
    return fn(trx);
  });
}

let savedGate;
beforeEach(() => {
  savedGate = process.env.GATE_NEW_LEAD_FOLLOWUP_WINBACK;
  delete process.env.GATE_NEW_LEAD_FOLLOWUP_WINBACK;
  jest.clearAllMocks();
  checkStaffDnc.mockResolvedValue(null);
  newLeadDripStop.mockResolvedValue(null);
  EmailTemplateLibrary.sendTemplate.mockResolvedValue({ sent: true, emailMessageId: 'em-1' });
  EmailTemplateLibrary.thrownSendDeliveryOutcome.mockImplementation((err) => (err && err.providerHandoffStarted ? 'uncertain' : 'not_sent'));
});
afterEach(() => {
  if (savedGate === undefined) delete process.env.GATE_NEW_LEAD_FOLLOWUP_WINBACK;
  else process.env.GATE_NEW_LEAD_FOLLOWUP_WINBACK = savedGate;
});

describe('GATE_NEW_LEAD_FOLLOWUP_WINBACK dark gate', () => {
  test('is strict === "true" and dark by default', () => {
    expect(leadFollowupWinbackLive()).toBe(false);
    process.env.GATE_NEW_LEAD_FOLLOWUP_WINBACK = '1';
    expect(leadFollowupWinbackLive()).toBe(false);
    process.env.GATE_NEW_LEAD_FOLLOWUP_WINBACK = 'true';
    expect(leadFollowupWinbackLive()).toBe(true);
  });

  test('hard-blocks approveAndSendWinback with 409 WINBACK_GATE_DISABLED while gate is dark', async () => {
    await expect(approveAndSendWinback({ leadIds: [LEAD_PEST] }))
      .rejects.toMatchObject({ status: 409, code: 'WINBACK_GATE_DISABLED' });
    expect(db).not.toHaveBeenCalled();
    expect(EmailTemplateLibrary.sendTemplate).not.toHaveBeenCalled();
  });
});

describe('winback migration', () => {
  test('creates tables, constraints, partial unique indexes, and seeds lead.followup_winback template', async () => {
    const rawCalls = [];
    const createdTables = [];
    const makeTableBuilder = () => ({
      uuid: jest.fn(() => { const c = { primary: () => c, defaultTo: () => c, notNullable: () => c, nullable: () => c, references: () => c, inTable: () => c, onDelete: () => c }; return c; }),
      text: jest.fn(() => { const c = { notNullable: () => c, nullable: () => c, defaultTo: () => c }; return c; }),
      string: jest.fn(() => { const c = { notNullable: () => c, nullable: () => c, defaultTo: () => c }; return c; }),
      timestamp: jest.fn(() => { const c = { notNullable: () => c, nullable: () => c, defaultTo: () => c }; return c; }),
      index: jest.fn(),
      unique: jest.fn(),
    });
    const knex = jest.fn(() => chain({ first: null, returning: [{ id: 'tmpl-1', active_version_id: null }] }));
    knex.raw = jest.fn(async (sql) => { rawCalls.push(sql); });
    knex.fn = { now: jest.fn(() => 'NOW()') };
    knex.schema = {
      hasTable: jest.fn(async (t) => ['email_templates', 'email_template_versions', 'email_preference_groups', 'email_template_fixtures'].includes(t)),
      createTable: jest.fn(async (name, cb) => { createdTables.push(name); cb(makeTableBuilder()); }),
      dropTableIfExists: jest.fn(async () => {}),
    };

    await winbackMigration.up(knex);
    expect(createdTables).toEqual(['lead_followup_winback_sends', 'lead_followup_dismissals']);
    expect(rawCalls.some((s) => s.includes('lead_followup_winback_active_lead_uidx'))).toBe(true);
    expect(rawCalls.some((s) => s.includes('lead_followup_winback_active_email_uidx'))).toBe(true);
    expect(winbackMigration._TEMPLATE.key).toBe('lead.followup_winback');
    expect(winbackMigration._TEMPLATE.blocks.map((b) => b.content || '').join(' ')).toContain('Waves Pest Control');
    expect(winbackMigration._TEMPLATE.blocks.map((b) => b.content || '').join(' ')).not.toMatch(/free inspection|adam|\$\d+/i);
  });
});

describe('brand copy & service classification', () => {
  test('suggested inquiry SMS says "Waves" only (never "Waves Pest Control" or owner name)', () => {
    const sms = buildSuggestedInquirySms({ first_name: 'Pat', service_interest: 'General pest' }, 'pest');
    expect(sms).toContain("Hi Pat, it's Waves");
    expect(sms).not.toMatch(/Waves Pest Control|Adam/i);
    expect(classifyTrack({ service_key: 'wdo_inspection' })).toBe('termite_wdo');
    expect(classifyTrack({ service_interest: 'Lawn care' })).toBe('lawn_ts');
  });
});

describe('getFollowUpQueue ranking & filtering', () => {
  test('ranks Tech #2 Pest first across buckets, excludes Termite/WDO from quiet callers & winback, and reports dark gate', async () => {
    const now = new Date('2026-11-30T18:00:00Z');
    setDbQueues({
      lead_followup_dismissals: [
        chain({ result: [] }),
        chain({ result: [] }),
        chain({ result: [] }),
        chain({ result: [] }),
        chain({ first: null }), // dismissedWinbackBlock inside winbackEmailBlockReason
      ],
      new_lead_drip_hot_clicks: [chain({
        result: [
          {
            hot_click_id: 'hc-1', cta_kind: 'quote', clicked_at: new Date('2026-11-30T15:00:00Z'),
            nudge_scheduled_for: new Date('2026-12-01T15:00:00Z'), nudge_sent_at: null,
            lead_id: LEAD_PEST, customer_id: null, first_name: 'Pat', last_name: 'Pest',
            phone: '+19415550100', email: 'pat@example.invalid', service_interest: 'General pest',
            service_key: 'pest', extracted_data: null, city: 'Bradenton',
          },
        ],
      })],
      leads: [
        // Stale drafts bucket (lawn newer than pest -> pest must still rank first!)
        chain({
          result: [
            {
              lead_id: LEAD_LAWN, customer_id: null, estimate_id: EST_DRAFT, first_name: 'Sam', last_name: 'Yard',
              phone: '+19415550101', email: 'sam@example.invalid', service_interest: 'Lawn care', service_key: 'lawn',
              extracted_data: null, city: 'Sarasota', draft_created_at: new Date('2026-11-28T15:00:00Z'),
              annual_total: 800, onetime_total: 0,
            },
            {
              lead_id: LEAD_PEST, customer_id: null, estimate_id: EST_DRAFT, first_name: 'Pat', last_name: 'Pest',
              phone: '+19415550100', email: 'pat@example.invalid', service_interest: 'Ants', service_key: 'pest',
              extracted_data: null, city: 'Bradenton', draft_created_at: new Date('2026-11-27T15:00:00Z'),
              annual_total: 440, onetime_total: 0,
            },
          ],
        }),
        // Quiet callers bucket (phone-only lawn included, Termite excluded)
        chain({
          result: [
            {
              lead_id: LEAD_TERMITE, customer_id: null, first_name: 'Tim', last_name: 'Termite',
              phone: '+19415550102', email: '', first_contact_channel: 'call', service_interest: 'Termite WDO',
              service_key: 'wdo_inspection', extracted_data: null, city: 'Venice', created_at: new Date('2026-11-25T15:00:00Z'),
            },
            {
              lead_id: LEAD_PEST, customer_id: null, first_name: 'Pat', last_name: 'Pest',
              phone: '+19415550100', email: '', first_contact_channel: 'call', service_interest: 'General pest',
              service_key: 'pest', extracted_data: null, city: 'Bradenton', created_at: new Date('2026-11-25T15:00:00Z'),
            },
          ],
        }),
        // Winback bucket (1 eligible pest lead, 1 termite excluded)
        chain({
          result: [
            {
              id: LEAD_TERMITE, customer_id: null, estimate_id: null, first_name: 'Tim', last_name: 'Termite',
              phone: '+19415550102', email: 'tim@example.invalid', status: 'unresponsive', lost_reason: 'no_response',
              converted_at: null, is_commercial: false, service_interest: 'Termite inspection', service_key: 'termite',
              extracted_data: null, city: 'Venice', created_at: new Date('2026-10-15T15:00:00Z'),
            },
            {
              id: LEAD_PEST, customer_id: null, estimate_id: null, first_name: 'Pat', last_name: 'Pest',
              phone: '+19415550100', email: 'pat@example.invalid', status: 'unresponsive', lost_reason: 'no_response',
              converted_at: null, is_commercial: false, service_interest: 'General pest', service_key: 'pest',
              extracted_data: null, city: 'Bradenton', created_at: new Date('2026-10-15T15:00:00Z'),
            },
          ],
        }),
      ],
      email_suppressions: [chain({ first: null })],
      newsletter_subscribers: [chain({ first: null })],
      notification_prefs: [chain({ first: null })],
      customers: [chain({ result: [] })],
      estimates: [chain({ first: null })],
      lead_followup_winback_sends: [
        chain({ first: { cnt: '0' } }), // weekly cap count in loadWinbackBucket
        chain({ first: null }), // 90d cooldown check
      ],
    });

    const queue = await getFollowUpQueue({ now });
    expect(queue.winbackGateLive).toBe(false);
    expect(queue.hotClicks.map((i) => i.leadId)).toEqual([LEAD_PEST]);
    expect(queue.staleDrafts.map((i) => i.leadId)).toEqual([LEAD_PEST, LEAD_LAWN]);
    expect(queue.quietCallers.map((i) => i.leadId)).toEqual([LEAD_PEST]);
    expect(queue.quietCallers[0].phoneOnly).toBe(true);
    expect(queue.winback.map((i) => i.leadId)).toEqual([LEAD_PEST]);
    expect(queue.counts.winbackWeeklyRemaining).toBe(MAX_WINBACK_BATCH);
  });

  test('scopes Hot Clicks dismissals by timestamp so a newer click after dismissal reappears', async () => {
    const now = new Date('2026-11-30T18:00:00Z');
    const makeBucketDismissalChain = () => {
      let bucket = null;
      const q = chain({ result: [] });
      q.where = jest.fn((arg) => {
        if (arg && typeof arg === 'object' && arg.bucket) bucket = arg.bucket;
        return q;
      });
      q.then = (resolve, reject) => Promise.resolve(
        bucket === 'hot_click'
          ? [
            { lead_id: LEAD_PEST, created_at: new Date('2026-11-30T12:00:00Z') },
            { lead_id: LEAD_LAWN, created_at: new Date('2026-11-30T16:00:00Z') },
          ]
          : [],
      ).then(resolve, reject);
      return q;
    };
    setDbQueues({
      lead_followup_dismissals: [
        makeBucketDismissalChain(),
        makeBucketDismissalChain(),
        makeBucketDismissalChain(),
        makeBucketDismissalChain(),
      ],
      new_lead_drip_hot_clicks: [chain({
        result: [
          // Newer click AFTER 12:00 dismissal -> MUST reappear
          {
            hot_click_id: 'hc-new', cta_kind: 'quote', clicked_at: new Date('2026-11-30T15:00:00Z'),
            nudge_scheduled_for: null, nudge_sent_at: null,
            lead_id: LEAD_PEST, customer_id: null, first_name: 'Pat', last_name: 'Pest',
            phone: '+19415550100', email: 'pat@example.invalid', service_interest: 'General pest',
            service_key: 'pest', extracted_data: null, city: 'Bradenton',
          },
          // Older click BEFORE 16:00 dismissal -> stays hidden
          {
            hot_click_id: 'hc-old', cta_kind: 'quote', clicked_at: new Date('2026-11-30T14:00:00Z'),
            nudge_scheduled_for: null, nudge_sent_at: null,
            lead_id: LEAD_LAWN, customer_id: null, first_name: 'Sam', last_name: 'Yard',
            phone: '+19415550101', email: 'sam@example.invalid', service_interest: 'Lawn care',
            service_key: 'lawn', extracted_data: null, city: 'Sarasota',
          },
        ],
      })],
      leads: [chain({ result: [] }), chain({ result: [] }), chain({ result: [] })],
      lead_followup_winback_sends: [chain({ first: { cnt: '0' } })],
    });
    const queue = await getFollowUpQueue({ now });
    expect(queue.hotClicks.map((i) => i.leadId)).toEqual([LEAD_PEST]);
  });

  test('omits persisted Hot Clicks when newLeadDripStop reports completion (e.g. quote sent or replied)', async () => {
    const now = new Date('2026-11-30T18:00:00Z');
    newLeadDripStop.mockResolvedValueOnce({ cancelReason: 'new_lead_estimate', reason: 'quote sent' });
    setDbQueues({
      lead_followup_dismissals: [chain({ result: [] }), chain({ result: [] }), chain({ result: [] }), chain({ result: [] })],
      new_lead_drip_hot_clicks: [chain({
        result: [{
          hot_click_id: 'hc-quoted', enrollment_id: '66666666-6666-4666-8666-666666666666',
          cta_kind: 'quote', clicked_at: new Date('2026-11-30T15:00:00Z'),
          nudge_scheduled_for: null, nudge_sent_at: null,
          enrollment_status: 'active', enrollment_customer_id: null,
          enrollment_email: 'pat@example.invalid', enrolled_at: new Date('2026-11-28T15:00:00Z'),
          enrollment_metadata: { lead_id: LEAD_PEST },
          lead_id: LEAD_PEST, customer_id: null, first_name: 'Pat', last_name: 'Pest',
          phone: '+19415550100', email: 'pat@example.invalid', service_interest: 'General pest',
          service_key: 'pest', extracted_data: null, city: 'Bradenton',
        }],
      })],
      leads: [chain({ result: [] }), chain({ result: [] }), chain({ result: [] })],
      lead_followup_winback_sends: [chain({ first: { cnt: '0' } })],
    });
    const queue = await getFollowUpQueue({ now });
    expect(queue.hotClicks).toEqual([]);
  });
});

describe('Win-Back checks side by side', () => {
  // Every other lookup finds nothing, so the staff do-not-contact check alone decides how long a lead takes and whether it passes.
  function winbackConn(leads) {
    const conn = (table) => {
      const q = chain();
      // Only the Win-Back read takes 120 rows; the other lists of the page stay empty.
      if (table === 'leads as l') q.limit = jest.fn((count) => (count === 120 ? chain({ result: leads }) : q));
      return q;
    };
    conn.raw = jest.fn((sql) => sql);
    conn.schema = { hasTable: jest.fn(async () => true) };
    return conn;
  }
  const lead = (number, email) => ({
    id: `lead-${number}`, first_name: 'Synthetic', last_name: `Lead ${number}`, phone: `+1941555010${number}`, email,
    status: 'new', service_interest: 'pest control', created_at: new Date(Date.parse('2026-11-20T15:00:00Z') - number * 60000),
  });

  test('picks the same leads in the same order when a later check ends first', async () => {
    const leads = [
      lead(0, 'shared@example.invalid'), // slow, and still the one who gets the email
      lead(1, ' Shared@Example.invalid'), // same address, its check ends first
      lead(2, 'blocked-once@example.invalid'), // blocked
      lead(3, 'blocked-once@example.invalid'), // same address, passes: takes the place of the blocked one
      lead(4, 'single@example.invalid'),
      lead(5, 'shared@example.invalid'), // same address, checked in the next group
      lead(6, 'last@example.invalid'),
    ];
    const slow = { '+19415550100': 30, '+19415550104': 15 };
    let running = 0;
    let mostAtOnce = 0;
    checkStaffDnc.mockImplementation(async ({ customer }) => {
      running += 1;
      mostAtOnce = Math.max(mostAtOnce, running);
      await new Promise((resolve) => { setTimeout(resolve, slow[customer.phone] || 0); });
      running -= 1;
      return customer.phone === '+19415550102' ? 'STAFF_DNC' : null;
    });

    const queue = await getFollowUpQueue({ now: new Date('2026-12-15T15:00:00Z'), conn: winbackConn(leads) });

    expect(queue.winback.map((item) => [item.leadId, item.email])).toEqual([
      ['lead-0', 'shared@example.invalid'],
      ['lead-3', 'blocked-once@example.invalid'],
      ['lead-4', 'single@example.invalid'],
      ['lead-6', 'last@example.invalid'],
    ]);
    expect(queue.counts.winbackTotalPool).toBe(4);
    expect(mostAtOnce).toBe(5);
  });

  test('skips the Win-Back read and its checks for the Leads screens, which do not show that list', async () => {
    checkStaffDnc.mockClear();
    const queue = await getFollowUpQueue({ includeWinback: false, conn: winbackConn([lead(1, 'one@example.invalid')]) });

    expect(queue.winback).toEqual([]);
    expect(queue.counts).toMatchObject({ winback: 0, total: 0 });
    expect(checkStaffDnc).not.toHaveBeenCalled();
  });
});

describe('dismissFollowUpItem & approveAndSendWinback', () => {
  test('dismisses hot_click and resolves open new_lead_drip_hot_clicks row', async () => {
    const dismissChain = chain();
    const resolveChain = chain();
    setDbQueues({
      lead_followup_dismissals: [dismissChain],
      new_lead_drip_hot_clicks: [resolveChain],
    });
    const res = await dismissFollowUpItem({ leadId: LEAD_PEST, bucket: 'hot_click', actor: 'Adam' });
    expect(res.ok).toBe(true);
    expect(dismissChain.insert).toHaveBeenCalledTimes(1);
    expect(resolveChain.update).toHaveBeenCalledWith(expect.objectContaining({ resolved_reason: 'admin_dismissed' }));
  });

  test('rejects batch over MAX_WINBACK_BATCH', async () => {
    process.env.GATE_NEW_LEAD_FOLLOWUP_WINBACK = 'true';
    const tooMany = Array.from({ length: MAX_WINBACK_BATCH + 1 }, (_, i) => (
      `11111111-1111-4111-8111-${String(i).padStart(12, '0')}`
    ));
    await expect(approveAndSendWinback({ leadIds: tooMany })).rejects.toMatchObject({ status: 400 });
  });

  test('claims atomically, dispatches marketing_nurture email, stamps sent, and logs activity when gate is ON', async () => {
    process.env.GATE_NEW_LEAD_FOLLOWUP_WINBACK = 'true';
    const sendRowUpdate = chain();
    const activityInsert = chain();
    const now = new Date('2026-11-30T18:00:00Z');
    const created30dAgo = new Date('2026-10-31T18:00:00Z');
    setDbQueues({
      leads: [chain({
        first: {
          id: LEAD_PEST, customer_id: null, estimate_id: null, first_name: 'Pat', last_name: 'Pest',
          phone: '+19415550100', email: 'pat@example.invalid', status: 'unresponsive', lost_reason: 'no_response',
          converted_at: null, is_commercial: false, service_interest: 'General pest', service_key: 'pest',
          extracted_data: null, created_at: created30dAgo,
        },
      })],
      lead_followup_dismissals: [chain({ first: null })],
      email_suppressions: [chain({ first: null })],
      newsletter_subscribers: [chain({ first: null })],
      notification_prefs: [chain({ first: null })],
      customers: [chain({ result: [] })],
      estimates: [chain({ first: null })],
      lead_followup_winback_sends: [
        chain({ first: { cnt: '0' } }), // weekly cap count under advisory lock
        chain({ first: null }), // 90d cooldown check
        chain({ returning: [{ id: CLAIM_ID, lead_id: LEAD_PEST }] }), // claim insert
        sendRowUpdate, // settle sent
      ],
      lead_activities: [activityInsert],
    });

    const summary = await approveAndSendWinback({ leadIds: [LEAD_PEST], actor: 'Adam', now });
    expect(checkStaffDnc).toHaveBeenCalledWith(expect.objectContaining({
      customer: { phone: '+19415550100' },
      database: expect.anything(),
    }));
    expect(summary.sent).toBe(1);
    expect(EmailTemplateLibrary.sendTemplate).toHaveBeenCalledWith(expect.objectContaining({
      templateKey: 'lead.followup_winback',
      to: 'pat@example.invalid',
      suppressionGroupKey: 'marketing_nurture',
      recipientType: 'lead',
      recipientId: LEAD_PEST,
      suppressProviderErrorLog: true,
      withProviderHandoff: expect.any(Function),
    }));
    expect(sendRowUpdate.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'sent' }));
    expect(activityInsert.insert).toHaveBeenCalledWith(expect.objectContaining({
      lead_id: LEAD_PEST,
      activity_type: 'email_sent',
    }));
  });

  test('withProviderHandoff re-reads fresh lead at provider boundary and releases claim if lead converted mid-flight', async () => {
    process.env.GATE_NEW_LEAD_FOLLOWUP_WINBACK = 'true';
    const now = new Date('2026-11-30T18:00:00Z');
    const created30dAgo = new Date('2026-10-31T18:00:00Z');
    const releaseUpdate = chain();
    let capturedBoundaryErr = null;
    EmailTemplateLibrary.sendTemplate.mockImplementationOnce(async ({ withProviderHandoff }) => {
      await withProviderHandoff(async (_db, providerBoundaryCheck) => {
        try {
          await providerBoundaryCheck();
        } catch (err) {
          capturedBoundaryErr = err;
        }
      });
      return { sent: false, boundaryBlocked: true };
    });

    setDbQueues({
      leads: [
        // Claim-time read: eligible open lead
        chain({
          first: {
            id: LEAD_PEST, customer_id: null, estimate_id: null, first_name: 'Pat', last_name: 'Pest',
            phone: '+19415550100', email: 'pat@example.invalid', status: 'unresponsive', lost_reason: 'no_response',
            converted_at: null, is_commercial: false, service_interest: 'General pest', service_key: 'pest',
            extracted_data: null, created_at: created30dAgo,
          },
        }),
        // Provider-boundary re-read: lead just converted!
        chain({
          first: {
            id: LEAD_PEST, customer_id: null, estimate_id: null, first_name: 'Pat', last_name: 'Pest',
            phone: '+19415550100', email: 'pat@example.invalid', status: 'won', lost_reason: null,
            converted_at: new Date('2026-11-30T19:00:00Z'), is_commercial: false, service_interest: 'General pest',
            service_key: 'pest', extracted_data: null, created_at: created30dAgo,
          },
        }),
      ],
      lead_followup_dismissals: [chain({ first: null })],
      email_suppressions: [chain({ first: null })],
      newsletter_subscribers: [chain({ first: null })],
      notification_prefs: [chain({ first: null })],
      customers: [chain({ result: [] })],
      estimates: [chain({ first: null })],
      lead_followup_winback_sends: [
        chain({ first: { cnt: '0' } }), // weekly cap count under advisory lock
        chain({ first: null }), // claim-time 90d cooldown check
        chain({ returning: [{ id: CLAIM_ID, lead_id: LEAD_PEST }] }), // atomic claim insert
        releaseUpdate, // settle released after boundary veto
      ],
    });

    const summary = await approveAndSendWinback({ leadIds: [LEAD_PEST], actor: 'Adam', now });
    expect(capturedBoundaryErr).toMatchObject({ providerBoundaryBlocked: true, reason: 'converted' });
    expect(summary.sent).toBe(0);
    expect(summary.skipped).toBe(1);
    expect(summary.results[0]).toMatchObject({ leadId: LEAD_PEST, status: 'skipped', reason: 'converted' });
    expect(releaseUpdate.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'released',
      error_message: 'converted',
    }));
  });

  test('preserves active claim (never flips to failed_retryable) when SendGrid handoff outcome is uncertain', async () => {
    process.env.GATE_NEW_LEAD_FOLLOWUP_WINBACK = 'true';
    const now = new Date('2026-11-30T18:00:00Z');
    const created30dAgo = new Date('2026-10-31T18:00:00Z');
    const claimNoteUpdate = chain();
    const timeoutErr = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET', providerHandoffStarted: true });
    EmailTemplateLibrary.sendTemplate.mockRejectedValueOnce(timeoutErr);

    setDbQueues({
      leads: [chain({
        first: {
          id: LEAD_PEST, customer_id: null, estimate_id: null, first_name: 'Pat', last_name: 'Pest',
          phone: '+19415550100', email: 'pat@example.invalid', status: 'unresponsive', lost_reason: 'no_response',
          converted_at: null, is_commercial: false, service_interest: 'General pest', service_key: 'pest',
          extracted_data: null, created_at: created30dAgo,
        },
      })],
      lead_followup_dismissals: [chain({ first: null })],
      email_suppressions: [chain({ first: null })],
      newsletter_subscribers: [chain({ first: null })],
      notification_prefs: [chain({ first: null })],
      customers: [chain({ result: [] })],
      estimates: [chain({ first: null })],
      lead_followup_winback_sends: [
        chain({ first: { cnt: '0' } }),
        chain({ first: null }),
        chain({ returning: [{ id: CLAIM_ID, lead_id: LEAD_PEST }] }),
        claimNoteUpdate,
      ],
    });

    const summary = await approveAndSendWinback({ leadIds: [LEAD_PEST], actor: 'Adam', now });
    expect(summary.failed).toBe(1);
    expect(summary.results[0]).toMatchObject({ leadId: LEAD_PEST, status: 'failed', reason: 'uncertain_provider_handoff' });
    const updateArg = claimNoteUpdate.update.mock.calls[0][0];
    expect(updateArg.status).toBeUndefined();
    expect(updateArg.error_message).toContain('uncertain_provider_handoff');
  });

  test('revalidates status allowlist, 14-90d age bounds, dismissals, and STAFF_DNC under claim lock', async () => {
    process.env.GATE_NEW_LEAD_FOLLOWUP_WINBACK = 'true';
    const now = new Date('2026-11-30T18:00:00Z');
    const created30dAgo = new Date('2026-10-31T18:00:00Z');
    const created5dAgo = new Date('2026-11-25T18:00:00Z');

    // 1. Duplicate status rejected
    setDbQueues({
      lead_followup_winback_sends: [chain({ first: { cnt: '0' } })],
      leads: [chain({
        first: {
          id: LEAD_PEST, customer_id: null, estimate_id: null, first_name: 'Pat', last_name: 'Pest',
          phone: '+19415550100', email: 'pat@example.invalid', status: 'duplicate', lost_reason: null,
          converted_at: null, is_commercial: false, service_interest: 'General pest', service_key: 'pest',
          extracted_data: null, created_at: created30dAgo,
        },
      })],
    });
    const rDup = await approveAndSendWinback({ leadIds: [LEAD_PEST], actor: 'Adam', now });
    expect(rDup.results[0]).toMatchObject({ status: 'skipped', reason: 'ineligible_status' });

    // 2. Too recent (<14d) rejected
    setDbQueues({
      lead_followup_winback_sends: [chain({ first: { cnt: '0' } })],
      leads: [chain({
        first: {
          id: LEAD_PEST, customer_id: null, estimate_id: null, first_name: 'Pat', last_name: 'Pest',
          phone: '+19415550100', email: 'pat@example.invalid', status: 'new', lost_reason: null,
          converted_at: null, is_commercial: false, service_interest: 'General pest', service_key: 'pest',
          extracted_data: null, created_at: created5dAgo,
        },
      })],
    });
    const rRecent = await approveAndSendWinback({ leadIds: [LEAD_PEST], actor: 'Adam', now });
    expect(rRecent.results[0]).toMatchObject({ status: 'skipped', reason: 'too_recent' });

    // 3. STAFF_DNC blocked using actual REASONS.STAFF_DNC return value
    checkStaffDnc.mockResolvedValueOnce('STAFF_DNC');
    setDbQueues({
      lead_followup_winback_sends: [chain({ first: { cnt: '0' } })],
      leads: [chain({
        first: {
          id: LEAD_PEST, customer_id: null, estimate_id: null, first_name: 'Pat', last_name: 'Pest',
          phone: '+19415550100', email: 'pat@example.invalid', status: 'unresponsive', lost_reason: 'no_response',
          converted_at: null, is_commercial: false, service_interest: 'General pest', service_key: 'pest',
          extracted_data: null, created_at: created30dAgo,
        },
      })],
      lead_followup_dismissals: [chain({ first: null })],
    });
    const rDnc = await approveAndSendWinback({ leadIds: [LEAD_PEST], actor: 'Adam', now });
    expect(rDnc.results[0]).toMatchObject({ status: 'skipped', reason: 'staff_dnc' });

    // 4. Rolling 7-day 20/wk cap enforced atomically across batches
    setDbQueues({
      lead_followup_winback_sends: [chain({ first: { cnt: String(MAX_WINBACK_BATCH) } })],
    });
    const rCap = await approveAndSendWinback({ leadIds: [LEAD_PEST], actor: 'Adam', now });
    expect(rCap.results[0]).toMatchObject({ status: 'skipped', reason: 'weekly_cap_reached' });

    // 5. Unlinked lead (customer_id = null) still honors email-matched notification_prefs opt-out
    setDbQueues({
      lead_followup_winback_sends: [chain({ first: { cnt: '0' } })],
      leads: [chain({
        first: {
          id: LEAD_PEST, customer_id: null, estimate_id: null, first_name: 'Pat', last_name: 'Pest',
          phone: '+19415550100', email: 'pat@example.invalid', status: 'unresponsive', lost_reason: 'no_response',
          converted_at: null, is_commercial: false, service_interest: 'General pest', service_key: 'pest',
          extracted_data: null, created_at: created30dAgo,
        },
      })],
      lead_followup_dismissals: [chain({ first: null })],
      email_suppressions: [chain({ first: null })],
      newsletter_subscribers: [chain({ first: null })],
      notification_prefs: [chain({ first: { customer_id: '77777777-7777-4777-8777-777777777777' } })],
    });
    const rPrefs = await approveAndSendWinback({ leadIds: [LEAD_PEST], actor: 'Adam', now });
    expect(rPrefs.results[0]).toMatchObject({ status: 'skipped', reason: 'prefs_opted_out' });

    // 6. Unlinked lead (customer_id = null) sharing email with an active customer is blocked as existing_customer
    setDbQueues({
      lead_followup_winback_sends: [chain({ first: { cnt: '0' } })],
      leads: [chain({
        first: {
          id: LEAD_PEST, customer_id: null, estimate_id: null, first_name: 'Pat', last_name: 'Pest',
          phone: '+19415550100', email: 'pat@example.invalid', status: 'unresponsive', lost_reason: 'no_response',
          converted_at: null, is_commercial: false, service_interest: 'General pest', service_key: 'pest',
          extracted_data: null, created_at: created30dAgo,
        },
      })],
      lead_followup_dismissals: [chain({ first: null })],
      email_suppressions: [chain({ first: null })],
      newsletter_subscribers: [chain({ first: null })],
      notification_prefs: [chain({ first: null })],
      customers: [chain({
        result: [{
          id: '88888888-8888-4888-8888-888888888888',
          deleted_at: null,
          pipeline_stage: 'active_customer',
          email: 'pat@example.invalid',
          phone: '+19415550199',
        }],
      })],
    });
    const rActiveCust = await approveAndSendWinback({ leadIds: [LEAD_PEST], actor: 'Adam', now });
    expect(rActiveCust.results[0]).toMatchObject({ status: 'skipped', reason: 'existing_customer' });
  });
});
