/**
 * Engagement engine — pins the contract:
 *   - view-event rules match on session boundaries (return_visit_hot only
 *     on the SECOND visit, dark_then_return past the dark gap, high intent
 *     at 3+ sessions) and enqueue durable jobs after the fire delay;
 *   - already-sent rules never re-enqueue;
 *   - the processor re-validates at send time: category (pest/lawn v1),
 *     conversion, reply-pause, active-view hold (defer), the 4-send cap,
 *     12h spacing (ALL rules, hot included — owner 2026-07-21), prefs opt-out;
 *   - gate off = jobs consumed as 'shadow' with the would-send logged —
 *     never claimed, never sent, no post-flip backlog;
 *   - sends claim through the shared ledger and release on failure.
 */

jest.mock('../models/db', () => {
  const mockDb = jest.fn();
  mockDb.raw = jest.fn((expr) => expr);
  mockDb.fn = { now: jest.fn(() => 'NOW()') };
  return mockDb;
});
jest.mock('../config/feature-gates', () => ({
  // Every gate on — except the pricing-authority send gate (#3750), whose
  // verdict these unstamped fixtures don't model.
  isEnabled: jest.fn((key) => key !== 'sendRequiresServerPricing'),
  // The gone-quiet consultation offer's own gate — off unless a test turns
  // it on, so every other suite here runs the single-pass path unchanged.
  estimateEmailConsultationOfferLive: jest.fn(() => false),
  // GATE_ESTIMATE_FOLLOWUP_SERVICE_NAME: off unless a test turns it on.
  estimateFollowupServiceNameLive: jest.fn(() => false),
}));
// The emailed service name has its own suite (estimate-emailed-service-name.test.js);
// here only WHERE the engine calls it and what it changes in the payload are pinned.
jest.mock('../services/estimate-emailed-service-name', () => ({
  emailedServiceName: jest.fn(async () => null),
}));
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));
jest.mock('../services/estimate-service-lines', () => {
  const actual = jest.requireActual('../services/estimate-service-lines');
  return {
    inferEstimateServiceLines: jest.fn(() => [{ key: 'pest' }]),
    oneTimeServicesFromData: actual.oneTimeServicesFromData,
    serviceKeysFromText: actual.serviceKeysFromText,
    parseEstimateData: jest.fn((raw) => {
      if (!raw) return null;
      if (typeof raw === 'string') { try { return JSON.parse(raw); } catch { return null; } }
      return typeof raw === 'object' ? raw : null;
    }),
  };
});
jest.mock('../services/estimate-conversion-guard', () => ({
  customerConvertedSince: jest.fn(async () => ({ converted: false })),
}));
jest.mock('../services/estimate-lead-linkage', () => ({
  leadIdForEstimate: jest.fn(async () => null),
}));
jest.mock('../services/estimate-conversion-since', () => ({
  leadConvertedSince: jest.fn(async () => ({ converted: false })),
  phoneConvertedSince: jest.fn(async () => ({ converted: false })),
}));
// The owner-side hot-view bell rides the multi_view_high_intent match but is
// its own gated module with its own suite (estimate-hot-view-alert.test.js);
// inert here so this suite keeps pinning the email lane alone.
jest.mock('../services/estimate-hot-view-alert', () => ({
  maybeRaiseHotViewAlert: jest.fn(async () => ({ raised: false, reason: 'mocked' })),
}));
jest.mock('../services/estimate-engagement-sessions', () => ({
  sessionsForEstimate: jest.fn(async () => []),
  SESSION_GAP_MINUTES: 30,
}));
jest.mock('../services/estimate-follow-up', () => ({
  _private: {
    claimFollowupSend: jest.fn(async () => true),
    releaseFollowupSend: jest.fn(async () => {}),
    sendDualChannel: jest.fn(async () => true),
    estimateEmailPayload: jest.fn((est, firstName, url) => ({ first_name: firstName, estimate_url: url })),
    mintStageLinks: jest.fn(async () => ({ smsUrl: 'url', emailUrl: 'url' })),
    hasRepliedRecently: jest.fn(async () => false),
    estimateMidCheckout: jest.fn(async () => false),
    wasRecentlyOpened: jest.fn(() => false),
    bumpFollowupCounters: jest.fn(async () => {}),
    repairFollowupCounters: jest.fn(async () => null),
  },
}));
// gone_quiet's own consultation-offer link (owner ruling 2026-09-26) — its
// own suites (estimate-email-consultation-offer*.test.js) pin the steps
// themselves; this suite pins WHERE the engine runs them (the probe only
// after every check passes, then a second pass from the top on post-probe
// state; after the claim the link's mint, then its offer check, the
// estimate row and the opt-out together right before the send), for the
// RIGHT rule only, with the offer's gate on only, and that the result
// threads into the payload.
jest.mock('../services/estimate-email-consultation-offer', () => ({
  probeGoneQuietConsultation: jest.fn(async () => null),
  mintGoneQuietConsultationUrl: jest.fn(async () => ''),
  goneQuietConsultationStillValid: jest.fn(async () => true),
  PROBE_BUDGET_MS: 3000,
  FINAL_CHECK_SNAPSHOT: { isolationLevel: 'repeatable read', readOnly: true },
}));

const db = require('../models/db');
const { isEnabled, estimateEmailConsultationOfferLive, estimateFollowupServiceNameLive } = require('../config/feature-gates');
const { emailedServiceName } = require('../services/estimate-emailed-service-name');
const logger = require('../services/logger');
const { inferEstimateServiceLines } = require('../services/estimate-service-lines');
const { customerConvertedSince } = require('../services/estimate-conversion-guard');
const { sessionsForEstimate } = require('../services/estimate-engagement-sessions');
const { leadIdForEstimate } = require('../services/estimate-lead-linkage');
const { leadConvertedSince, phoneConvertedSince } = require('../services/estimate-conversion-since');
const followupShared = require('../services/estimate-follow-up')._private;
const {
  probeGoneQuietConsultation, mintGoneQuietConsultationUrl, goneQuietConsultationStillValid,
} = require('../services/estimate-email-consultation-offer');
const Engine = require('../services/estimate-engagement-engine');

// Builder stub — chain methods return the builder; awaiting resolves by
// mode. insert/update/del recorded in writes.
const writes = [];
// object-form where() args, per table (reads carry no other record).
const reads = [];
function makeBuilder(table, cfg = {}) {
  const b = {};
  for (const m of [
    'join', 'whereIn', 'whereNotNull', 'whereNull', 'where', 'whereNot', 'select',
    'orderBy', 'orderByRaw', 'leftJoin', 'limit', 'whereNotExists', 'whereRaw', 'onConflict', 'ignore',
    'returning', 'as', 'distinctOn',
  ]) {
    b[m] = jest.fn(() => b);
  }
  b.where = jest.fn((arg) => {
    if (arg && typeof arg === 'object') reads.push({ table, where: arg });
    return b;
  });
  b.first = jest.fn(() => { b._mode = 'first'; return b; });
  b.insert = jest.fn((payload) => {
    b._mode = 'insert';
    writes.push({ table, op: 'insert', payload });
    return b;
  });
  b.update = jest.fn((payload) => {
    b._mode = 'update';
    writes.push({ table, op: 'update', payload });
    return b;
  });
  b.then = (resolve, reject) => {
    if (b._mode === 'update' && cfg.updateError) {
      return Promise.reject(new Error(cfg.updateError)).then(resolve, reject);
    }
    const value =
      b._mode === 'insert' ? (cfg.insert ?? [{ id: 'job-1' }])
        : b._mode === 'update' ? (cfg.update ?? 1)
          : b._mode === 'first' ? cfg.first
            : (cfg.rows ?? []);
    return Promise.resolve(value).then(resolve, reject);
  };
  return b;
}

let queues;
function enqueue(table, cfg) {
  (queues[table] = queues[table] || []).push(cfg);
}

// enqueueJob is a single raw INSERT ... SELECT (atomic lifecycle guard).
// Calls land here; results come from jobInsertResults (default = queued).
const rawJobs = [];
let jobInsertResults;
// Lost-claim bookkeeping repairs (raw UPDATE ... FROM estimate_followup_sends).
const rawRepairs = [];

const NOW = new Date('2026-06-10T15:00:00Z');
const H = 3600000;
const MIN = 60000;

const RULE_ROWS = [
  { rule_key: 'return_visit_hot', enabled: true, trigger_type: 'view_event', priority: 10, template_key: 'estimate.engage_return_visit', params: {} },
  { rule_key: 'dark_then_return', enabled: true, trigger_type: 'view_event', priority: 15, template_key: 'estimate.engage_return_after_dark', params: {} },
  { rule_key: 'multi_view_high_intent', enabled: true, trigger_type: 'view_event', priority: 20, template_key: 'estimate.engage_high_intent', params: {} },
];

function session(startIso, endIso) {
  return { startedAt: new Date(startIso), endedAt: new Date(endIso || startIso), viewCount: 1 };
}

function baseEstimate(overrides = {}) {
  return {
    id: 'est-1',
    status: 'viewed',
    archived_at: null,
    customer_id: 'cust-1',
    customer_name: 'Taylor Doe',
    customer_email: 'taylor@example.com',
    token: 'tok-xyz',
    sent_at: new Date(NOW.getTime() - 100 * H),
    follow_up_count: 0,
    last_follow_up_at: null,
    expires_at: new Date(NOW.getTime() + 5 * 86400000),
    viewed_at: new Date(NOW.getTime() - 80 * H),
    last_viewed_at: new Date(NOW.getTime() - 80 * H),
    ...overrides,
  };
}

function pendingJob(overrides = {}) {
  return {
    id: 'job-1',
    estimate_id: 'est-1',
    rule_key: 'viewed_gone_quiet_72h',
    due_at: new Date(NOW.getTime() - 5 * MIN),
    trigger: '{}',
    status: 'pending',
    attempts: 0,
    ...overrides,
  };
}

const QUIET_RULE = { rule_key: 'viewed_gone_quiet_72h', enabled: true, trigger_type: 'time_sweep', priority: 50, template_key: 'estimate.engage_gone_quiet', params: {} };
const HOT_RULE = RULE_ROWS[0];

beforeEach(() => {
  jest.clearAllMocks();
  writes.length = 0;
  reads.length = 0;
  rawJobs.length = 0;
  rawRepairs.length = 0;
  jobInsertResults = [];
  queues = {};
  db.mockImplementation((rawTable) => {
    const table = String(rawTable).split(' as ')[0]; // normalize aliased scans
    return makeBuilder(table, (queues[table] || []).shift() || {});
  });
  // The final guards' snapshot transaction reads through the same queues.
  db.transaction = jest.fn(async (fn) => fn(db));
  db.raw.mockImplementation((sql, bindings) => {
    if (typeof sql === 'string' && sql.includes('INSERT INTO estimate_followup_jobs')) {
      rawJobs.push({ sql, bindings });
      return Promise.resolve({ rows: jobInsertResults.shift() ?? [{ id: 'job-1' }] });
    }
    if (typeof sql === 'string' && sql.includes('UPDATE estimates SET')) {
      rawRepairs.push({ sql, bindings });
      return Promise.resolve({ rowCount: 1 });
    }
    return sql;
  });
  isEnabled.mockImplementation((key) => key !== 'sendRequiresServerPricing');
  inferEstimateServiceLines.mockReturnValue([{ key: 'pest' }]);
  customerConvertedSince.mockResolvedValue({ converted: false });
  leadIdForEstimate.mockResolvedValue(null);
  leadConvertedSince.mockResolvedValue({ converted: false });
  phoneConvertedSince.mockResolvedValue({ converted: false });
  followupShared.claimFollowupSend.mockResolvedValue(true);
  followupShared.sendDualChannel.mockResolvedValue(true);
  followupShared.hasRepliedRecently.mockResolvedValue(false);
  followupShared.estimateMidCheckout.mockResolvedValue(false);
  followupShared.bumpFollowupCounters.mockResolvedValue(undefined);
  followupShared.repairFollowupCounters.mockResolvedValue(null);
  probeGoneQuietConsultation.mockResolvedValue(null);
  mintGoneQuietConsultationUrl.mockResolvedValue('');
  goneQuietConsultationStillValid.mockResolvedValue(true);
  estimateEmailConsultationOfferLive.mockReturnValue(false);
  estimateFollowupServiceNameLive.mockReturnValue(false);
  emailedServiceName.mockResolvedValue(null);
});

describe('onEstimateViewed (view-event rules)', () => {
  function enqueueViewRules() {
    enqueue('estimate_followup_rules', { rows: RULE_ROWS });
  }

  test('second visit ≥15min later within 48h queues return_visit_hot after the fire delay', async () => {
    enqueueViewRules();
    sessionsForEstimate.mockResolvedValue([
      session('2026-06-10T12:00:00Z', '2026-06-10T12:10:00Z'),
      session('2026-06-10T14:55:00Z'),
    ]);

    await Engine.onEstimateViewed(baseEstimate(), NOW);

    expect(rawJobs).toHaveLength(1);
    expect(rawJobs[0].sql).toContain('NOT EXISTS');
    const [estimateId, ruleKey, dueAt] = rawJobs[0].bindings;
    expect(estimateId).toBe('est-1');
    expect(ruleKey).toBe('return_visit_hot');
    // due ≈ evaluation time + 15min fire delay
    expect(dueAt).toBeInstanceOf(Date);
  });

  test('a 20-min return (inside the 30-min session gap) still queues return_visit_hot', async () => {
    enqueueViewRules();
    // The default 30-min gap folds the 14:30 reopen into one session — the
    // hot rule sessionizes at its OWN 15-min threshold and sees two visits
    // (codex 2736 r7: the advertised window was unreachable otherwise).
    sessionsForEstimate.mockImplementation(async (id, opts = {}) => (
      opts.gapMinutes === 15
        ? [session('2026-06-10T14:00:00Z', '2026-06-10T14:10:00Z'), session('2026-06-10T14:30:00Z')]
        : [session('2026-06-10T14:00:00Z', '2026-06-10T14:30:00Z')]
    ));

    await Engine.onEstimateViewed(baseEstimate(), NOW);

    expect(sessionsForEstimate).toHaveBeenCalledWith('est-1', { gapMinutes: 15 });
    expect(rawJobs.map((j) => j.bindings[1])).toEqual(['return_visit_hot']);
  });

  test('a return after 4 days dark queues dark_then_return, NOT return_visit_hot', async () => {
    enqueueViewRules();
    sessionsForEstimate.mockResolvedValue([
      session('2026-06-06T12:00:00Z', '2026-06-06T12:10:00Z'),
      session('2026-06-10T14:55:00Z'),
    ]);

    await Engine.onEstimateViewed(baseEstimate(), NOW);

    expect(rawJobs.map((j) => j.bindings[1])).toEqual(['dark_then_return']);
  });

  test('three sessions inside 72h queue multi_view_high_intent', async () => {
    enqueueViewRules();
    sessionsForEstimate.mockResolvedValue([
      session('2026-06-09T12:00:00Z', '2026-06-09T12:05:00Z'),
      session('2026-06-10T09:00:00Z', '2026-06-10T09:05:00Z'),
      session('2026-06-10T14:55:00Z'),
    ]);
    // high intent is the only match (3 sessions ≠ exactly 2; last gap < 3d)

    await Engine.onEstimateViewed(baseEstimate(), NOW);

    expect(rawJobs.map((j) => j.bindings[1])).toEqual(['multi_view_high_intent']);
    // The owner-side hot-view bell rides the SAME match: called once with the
    // estimate, the sessions, the live rule row, and the hook's clock. Its
    // own gate/dedupe live in estimate-hot-view-alert (own suite).
    const { maybeRaiseHotViewAlert } = require('../services/estimate-hot-view-alert');
    expect(maybeRaiseHotViewAlert).toHaveBeenCalledTimes(1);
    expect(maybeRaiseHotViewAlert).toHaveBeenCalledWith(expect.objectContaining({
      estimate: expect.objectContaining({ id: 'est-1' }),
      sessions: expect.any(Array),
      rule: expect.objectContaining({ rule_key: 'multi_view_high_intent' }),
      now: NOW,
    }));
  });

  test('the hot-view bell hook does not fire when multi_view_high_intent does not match', async () => {
    enqueueViewRules();
    sessionsForEstimate.mockResolvedValue([
      session('2026-06-06T12:00:00Z', '2026-06-06T12:10:00Z'),
      session('2026-06-10T14:55:00Z'),
    ]);

    await Engine.onEstimateViewed(baseEstimate(), NOW);

    const { maybeRaiseHotViewAlert } = require('../services/estimate-hot-view-alert');
    expect(maybeRaiseHotViewAlert).not.toHaveBeenCalled();
  });

  test('a phone-only estimate still raises the owner hot-view bell but queues no customer email job (pre-push codex P1)', async () => {
    enqueueViewRules();
    sessionsForEstimate.mockResolvedValue([
      session('2026-06-09T12:00:00Z', '2026-06-09T12:05:00Z'),
      session('2026-06-10T09:00:00Z', '2026-06-10T09:05:00Z'),
      session('2026-06-10T14:55:00Z'),
    ]);

    await Engine.onEstimateViewed(baseEstimate({ customer_email: null }), NOW);

    expect(rawJobs).toEqual([]);
    const { maybeRaiseHotViewAlert } = require('../services/estimate-hot-view-alert');
    expect(maybeRaiseHotViewAlert).toHaveBeenCalledTimes(1);
  });

  test('prior send or terminal job suppresses the enqueue inside ONE statement', async () => {
    enqueueViewRules();
    sessionsForEstimate.mockResolvedValue([
      session('2026-06-10T12:00:00Z', '2026-06-10T12:10:00Z'),
      session('2026-06-10T14:55:00Z'),
    ]);
    jobInsertResults.push([]); // NOT EXISTS guard (send or terminal job) blocked it

    await Engine.onEstimateViewed(baseEstimate(), NOW);

    // The statement itself carries both guards — atomic with the insert.
    expect(rawJobs).toHaveLength(1);
    expect(rawJobs[0].sql).toContain('FROM estimate_followup_jobs');
    expect(rawJobs[0].sql).toContain('FROM estimate_followup_sends');
    expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('queued'));
  });

  test('gate off at enqueue stamps the job enqueued_dark', async () => {
    isEnabled.mockReturnValue(false);
    enqueueViewRules();
    sessionsForEstimate.mockResolvedValue([
      session('2026-06-10T12:00:00Z', '2026-06-10T12:10:00Z'),
      session('2026-06-10T14:55:00Z'),
    ]);

    await Engine.onEstimateViewed(baseEstimate(), NOW);

    expect(rawJobs).toHaveLength(1);
    expect(JSON.parse(rawJobs[0].bindings[3])).toEqual(expect.objectContaining({ enqueued_dark: true }));
  });

  test('terminal/archived estimates never evaluate (an email-less one evaluates for the owner bell but never queues — see the phone-only test)', async () => {
    await Engine.onEstimateViewed(baseEstimate({ status: 'accepted' }));
    await Engine.onEstimateViewed(baseEstimate({ archived_at: new Date() }));
    expect(db).not.toHaveBeenCalled();
  });

  test('an engagement-opted-out estimate never evaluates (#3391: zero-comms publish-without-delivery mints)', async () => {
    await Engine.onEstimateViewed(baseEstimate({
      estimate_data: JSON.stringify({ noEngagementAutomation: true }),
    }));
    // Object-form estimate_data (jsonb hydration) opts out identically.
    await Engine.onEstimateViewed(baseEstimate({
      estimate_data: { noEngagementAutomation: true },
    }));
    expect(db).not.toHaveBeenCalled();
  });
});

describe('processDueJobs', () => {
  // Happy-path queue for one due job on the gone-quiet rule.
  function enqueueProcessorHappyPath({ job = pendingJob(), est = baseEstimate(), rules = [QUIET_RULE, HOT_RULE] } = {}) {
    enqueue('estimate_followup_jobs', { rows: [job] });     // due scan
    enqueue('estimate_followup_rules', { rows: rules });
    enqueue('estimates', { first: est });                   // fresh re-read
    enqueue('notification_prefs', { first: { email_enabled: true } });
    // job status update + estimate bump resolve via builder defaults
  }
  const EXPIRING_RULE = { rule_key: 'expiring_engaged', enabled: true, trigger_type: 'time_sweep', priority: 40, template_key: 'estimate.engage_expiring', params: {} };

  test('pricing gate (#3750): an unverified delivered row is not claimed or emailed; the job is re-dated, not skipped, so an engine re-save gets its reminder', async () => {
    isEnabled.mockImplementation(() => true); // every gate on, the pricing gate included
    enqueueProcessorHappyPath({ est: baseEstimate({ pricing_authority: 'CLIENT_FALLBACK' }) });

    const result = await Engine.processDueJobs(NOW);

    expect(result).toEqual({ sent: 0, shadow: 0 });
    expect(followupShared.claimFollowupSend).not.toHaveBeenCalled();
    expect(followupShared.sendDualChannel).not.toHaveBeenCalled();
    const jobUpdate = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    expect(jobUpdate.payload).toEqual(expect.objectContaining({ due_at: expect.any(Date) }));
    expect(jobUpdate.payload).not.toHaveProperty('status');
    expect(jobUpdate.payload.due_at.getTime()).toBe(NOW.getTime() + 6 * 60 * 60 * 1000);
  });

  test('gate on: an engine-verified row proceeds to the send as before', async () => {
    isEnabled.mockImplementation(() => true);
    enqueueProcessorHappyPath({ est: baseEstimate({ pricing_authority: 'SERVER' }) });

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(1);
    expect(followupShared.sendDualChannel).toHaveBeenCalled();
  });
  describe('GATE_ESTIMATE_FOLLOWUP_SERVICE_NAME (owner 2026-11-21)', () => {
    // The `extra` argument the engine hands estimateEmailPayload for one send.
    async function sendOnce() {
      enqueueProcessorHappyPath();
      const result = await Engine.processDueJobs(NOW);
      expect(result.sent).toBe(1);
      return followupShared.estimateEmailPayload.mock.calls.pop()[3];
    }

    test('gate off: no delivery-email read and today\'s payload', async () => {
      emailedServiceName.mockResolvedValue('lawn care and pest control');
      const extra = await sendOnce();
      expect(emailedServiceName).not.toHaveBeenCalled();
      expect(extra.service_label).toBe('pest control');
    });

    test('gate on with proof: only service_label differs', async () => {
      const before = await sendOnce();
      estimateFollowupServiceNameLive.mockReturnValue(true);
      emailedServiceName.mockResolvedValue('lawn care and pest control');
      const after = await sendOnce();
      // The engine hands the reader today's label; the reader decides whether that label may be replaced.
      expect(emailedServiceName).toHaveBeenCalledWith(expect.objectContaining({ id: 'est-1' }), 'pest control');
      expect(after.service_label).toBe('lawn care and pest control');
      expect({ ...after, service_label: before.service_label }).toEqual(before);
    });

    test('gate on without proof: identical to today', async () => {
      const before = await sendOnce();
      estimateFollowupServiceNameLive.mockReturnValue(true);
      emailedServiceName.mockResolvedValue(null);
      const after = await sendOnce();
      expect(emailedServiceName).toHaveBeenCalledTimes(1);
      expect(after).toEqual(before);
    });
  });

  test('sends the email, claims the ledger, marks the job done', async () => {
    enqueueProcessorHappyPath();

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(1);
    // Only the engine's emails take the since-estimate reply window (GATE_ESTIMATE_REPLY_PAUSE_SINCE_ESTIMATE); the
    // reader decides whether it applies. safetyGate never passes the flag.
    expect(followupShared.hasRepliedRecently).toHaveBeenCalledWith(expect.objectContaining({ id: 'est-1' }), 14, { sinceEstimate: true });
    expect(followupShared.claimFollowupSend).toHaveBeenCalledWith(
      'est-1', 'viewed_gone_quiet_72h', 'estimate.engage_gone_quiet', expect.any(Object),
      { blockLegacyFlags: [], blockRuleKeys: [] },
    );
    expect(followupShared.sendDualChannel).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'est-1' }),
      expect.objectContaining({
        email: expect.objectContaining({ templateKey: 'estimate.engage_gone_quiet' }),
      }),
      {}, // the outcome object the engine reads a mid-checkout hold from
    );
    // Non-expiring stages keep the plain per-(stage, estimate) key.
    expect(followupShared.sendDualChannel.mock.calls[0][1].email.idempotencySuffix).toBeUndefined();
    // PR 3: the payload's extra carries the per-category copy slots (pest
    // pack here — inferEstimateServiceLines is mocked to [{key:'pest'}]).
    expect(followupShared.estimateEmailPayload).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'est-1' }), 'Taylor', 'url',
      expect.objectContaining({
        service_label: 'pest control',
        category_headline: expect.any(String),
        category_hook: expect.any(String),
        category_benefit: expect.stringContaining('money-back guarantee'),
        category_question: expect.any(String),
        estimate_accept_url: expect.any(String),
        estimate_not_ready_url: expect.any(String),
      }),
    );
    // The accept variant is a SEPARATE tracked link with the intent param
    // on the destination (email-only — no orphan SMS short code).
    expect(followupShared.mintStageLinks).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'est-1' }),
      'estimate_engage_viewed_gone_quiet_72h_accept',
      { query: 'intent=accept', emailOnly: true },
    );
    // The not-ready variant is ALSO a separate tracked link minted from the
    // canonical full URL before shortening (never mutating a /l/:code URL).
    expect(followupShared.mintStageLinks).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'est-1' }),
      'estimate_engage_viewed_gone_quiet_72h_not_ready',
      { query: 'action=not-ready', emailOnly: true },
    );
    // Non-expiring rules carry no deadline variable.
    expect(followupShared.estimateEmailPayload.mock.calls[0][3].expires_date).toBeUndefined();
    const jobUpdate = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    expect(jobUpdate.payload).toEqual(expect.objectContaining({ status: 'done' }));
    expect(followupShared.bumpFollowupCounters).toHaveBeenCalledWith('est-1', 'viewed_gone_quiet_72h');
  });

  describe('gone_quiet consultation-offer link (owner ruling 2026-09-26)', () => {
    const CONTEXT = { estimateId: 'est-1', leadId: 'lead-1', probedAddress: { line1: '123 Palm St' } };
    const OFFER_URL = 'https://portal.wavespestcontrol.com/l/abc123';
    // One ordered log: the engine's table reads (makeBuilder's where()) plus
    // the steps these mocks mark.
    const step = (name, value) => async () => { reads.push({ step: name }); return value; };
    const order = () => reads.map((r) => r.step || r.table)
      .filter((n) => ['estimates', 'notification_prefs', 'probe', 'claim', 'mint', 'recheck', 'send'].includes(n));
    // A probed job's SECOND pass re-reads the estimate and the opt-out.
    const enqueueSecondPass = (est = baseEstimate()) => {
      enqueue('estimates', { first: est });
      enqueue('notification_prefs', { first: { email_enabled: true } });
    };
    // The last read before an offer-carrying send.
    const enqueueLastRead = (est = baseEstimate(), prefs = { email_enabled: true }) => {
      enqueue('estimates', { first: est });
      enqueue('notification_prefs', { first: prefs });
    };
    const lastJobUpdate = () => writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();

    beforeEach(() => {
      estimateEmailConsultationOfferLive.mockReturnValue(true);
    });

    test('probed only after every check passes, then judged again from the top on post-probe state; after the claim the mint, then the final checks together, then the send (Codex #4918 r7–r16)', async () => {
      probeGoneQuietConsultation.mockImplementation(step('probe', CONTEXT));
      followupShared.claimFollowupSend.mockImplementation(step('claim', true));
      mintGoneQuietConsultationUrl.mockImplementation(step('mint', OFFER_URL));
      goneQuietConsultationStillValid.mockImplementation(step('recheck', true));
      followupShared.sendDualChannel.mockImplementation(step('send', true));
      // Reassigned to a new contact while the probe ran: the second pass,
      // the send and the link's final re-judge all use the post-probe row.
      const reassigned = baseEstimate({ customer_name: 'Jordan Reyes', customer_email: 'jordan@example.com' });
      enqueueProcessorHappyPath();
      enqueueSecondPass(reassigned);
      enqueueLastRead(reassigned);

      const result = await Engine.processDueJobs(NOW);

      expect(result.sent).toBe(1);
      expect(order()).toEqual([
        'estimates', 'notification_prefs', 'probe', // pass 1: every check, then the probe
        'estimates', 'notification_prefs', 'claim', // pass 2: every check again, post-probe
        'mint', 'estimates', 'notification_prefs', 'recheck', 'send', // the link, then the final guards in one snapshot, then the send
      ]);
      expect(probeGoneQuietConsultation).toHaveBeenCalledTimes(1);
      expect(probeGoneQuietConsultation).toHaveBeenCalledWith('est-1');
      // Every final guard reads ONE read-only REPEATABLE READ snapshot, and the
      // offer check reads it too (Codex #4918 r21).
      expect(db.transaction).toHaveBeenCalledTimes(1);
      expect(db.transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'repeatable read', readOnly: true });
      expect(goneQuietConsultationStillValid).toHaveBeenCalledWith(CONTEXT, 'jordan@example.com', db);
      expect(followupShared.sendDualChannel.mock.calls[0][0]).toEqual(expect.objectContaining({ customer_email: 'jordan@example.com' }));
      expect(followupShared.estimateEmailPayload.mock.calls[0][1]).toBe('Jordan');
      expect(followupShared.estimateEmailPayload.mock.calls[0][3]).toEqual(expect.objectContaining({ consultation_url: OFFER_URL }));
    });

    test('checkout is read INSIDE the final snapshot: a hold seen there releases the claim, defers, and nothing is sent', async () => {
      probeGoneQuietConsultation.mockResolvedValue(CONTEXT);
      mintGoneQuietConsultationUrl.mockResolvedValue(OFFER_URL);
      goneQuietConsultationStillValid.mockResolvedValue(true);
      // Idle on pass 1 and pass 2; the customer is booking by the snapshot.
      followupShared.estimateMidCheckout
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true);
      enqueueProcessorHappyPath();
      enqueueSecondPass();
      enqueueLastRead();

      const result = await Engine.processDueJobs(NOW);

      expect(result.sent).toBe(0);
      // The third read took the snapshot's connection (db stands in for the
      // transaction handle here) and the estimate's group; no fourth read
      // ran after the snapshot.
      expect(followupShared.estimateMidCheckout).toHaveBeenCalledTimes(3);
      expect(followupShared.estimateMidCheckout).toHaveBeenLastCalledWith('est-1', { conn: db, groupId: undefined });
      expect(db.transaction).toHaveBeenCalledTimes(1);
      expect(followupShared.releaseFollowupSend).toHaveBeenCalledWith('est-1', 'viewed_gone_quiet_72h');
      expect(followupShared.sendDualChannel).not.toHaveBeenCalled();
      expect(lastJobUpdate().payload).toEqual(expect.objectContaining({ due_at: expect.any(Date) }));
      expect(lastJobUpdate().payload).not.toHaveProperty('status');
    });

    test.each([
      ['reopened recently (the gone-quiet clock restarts)', () => baseEstimate({ last_viewed_at: new Date(NOW.getTime() - 2 * MIN) }), null],
      ['the send budget is spent', () => baseEstimate({ follow_up_count: 99 }), null],
      ['the customer replied recently', () => baseEstimate(), () => followupShared.hasRepliedRecently.mockResolvedValue(true)],
    ])('a job the checks skip or defer (%s) is never probed — no slot probe, no lock time (Codex #4918 r14)', async (_label, est, arrange) => {
      if (arrange) arrange();
      enqueueProcessorHappyPath({ est: est() });

      const result = await Engine.processDueJobs(NOW);

      expect(result.sent).toBe(0);
      expect(probeGoneQuietConsultation).not.toHaveBeenCalled();
      expect(followupShared.claimFollowupSend).not.toHaveBeenCalled();
    });

    test('a customer back on the estimate DURING the probe is caught by the second pass — deferred, nothing claimed, nothing minted', async () => {
      probeGoneQuietConsultation.mockResolvedValue(CONTEXT);
      enqueueProcessorHappyPath();
      enqueueSecondPass(baseEstimate({ last_viewed_at: new Date(NOW.getTime() - 2 * MIN) }));

      const result = await Engine.processDueJobs(NOW);

      expect(result.sent).toBe(0);
      expect(probeGoneQuietConsultation).toHaveBeenCalledTimes(1);
      expect(followupShared.claimFollowupSend).not.toHaveBeenCalled();
      expect(mintGoneQuietConsultationUrl).not.toHaveBeenCalled();
      expect(lastJobUpdate().payload).toEqual(expect.objectContaining({ due_at: expect.any(Date) }));
      expect(lastJobUpdate().payload).not.toHaveProperty('status');
    });

    test('the offer gate off → no probe and no second pass: the job runs exactly as before the offer existed', async () => {
      estimateEmailConsultationOfferLive.mockReturnValue(false);
      enqueueProcessorHappyPath();

      const result = await Engine.processDueJobs(NOW);

      expect(result.sent).toBe(1);
      expect(probeGoneQuietConsultation).not.toHaveBeenCalled();
      expect(reads.filter((r) => r.table === 'estimates')).toHaveLength(1);
      expect(followupShared.estimateEmailPayload.mock.calls[0][3]).toEqual(expect.objectContaining({ consultation_url: '' }));
    });

    test('no offer from the probe → the second pass sends without the mint or the final checks; consultation_url ""', async () => {
      enqueueProcessorHappyPath();
      enqueueSecondPass();

      const result = await Engine.processDueJobs(NOW);

      expect(result.sent).toBe(1);
      expect(probeGoneQuietConsultation).toHaveBeenCalledTimes(1);
      expect(mintGoneQuietConsultationUrl).not.toHaveBeenCalled();
      expect(reads.filter((r) => r.table === 'estimates')).toHaveLength(2);
      expect(followupShared.estimateEmailPayload.mock.calls[0][3]).toEqual(expect.objectContaining({ consultation_url: '' }));
    });

    test('a probe starts only if the batch budget still covers its full 3 s ceiling — otherwise the send goes out without the offer, one pass, no probe (Codex #4918 r16)', async () => {
      const now = jest.spyOn(Date, 'now');
      now.mockReturnValueOnce(0).mockReturnValueOnce(8000); // the first probe takes 8 s: 8 s + a 3 s ceiling > 10 s
      try {
        enqueue('estimate_followup_jobs', { rows: [pendingJob(), pendingJob({ id: 'job-2', estimate_id: 'est-2' })] });
        enqueue('estimate_followup_rules', { rows: [QUIET_RULE, HOT_RULE] });
        enqueue('estimates', { first: baseEstimate() }); // job-1, pass 1
        enqueue('notification_prefs', { first: { email_enabled: true } });
        enqueue('estimates', { first: baseEstimate() }); // job-1, pass 2 (its probe found no offer)
        enqueue('notification_prefs', { first: { email_enabled: true } });
        enqueue('estimates', { first: baseEstimate({ id: 'est-2' }) }); // job-2, its only pass
        enqueue('notification_prefs', { first: { email_enabled: true } });

        const result = await Engine.processDueJobs(NOW);

        expect(result.sent).toBe(2);
        expect(probeGoneQuietConsultation).toHaveBeenCalledTimes(1);
        expect(probeGoneQuietConsultation).toHaveBeenCalledWith('est-1');
        expect(reads.filter((r) => r.table === 'estimates')).toHaveLength(3);
        expect(followupShared.estimateEmailPayload.mock.calls[1][3]).toEqual(expect.objectContaining({ consultation_url: '' }));
      } finally {
        now.mockRestore();
      }
    });

    test('a lost claim never mints the link — the mint runs only after the claim is won', async () => {
      probeGoneQuietConsultation.mockResolvedValue(CONTEXT);
      followupShared.claimFollowupSend.mockResolvedValue(false);
      enqueueProcessorHappyPath();
      enqueueSecondPass();

      const result = await Engine.processDueJobs(NOW);

      expect(result.sent).toBe(0);
      expect(mintGoneQuietConsultationUrl).not.toHaveBeenCalled();
    });

    test('eligibility lost between the probe and the send (the final offer check fails) → the email still sends, without the link', async () => {
      probeGoneQuietConsultation.mockResolvedValue(CONTEXT);
      mintGoneQuietConsultationUrl.mockResolvedValue(OFFER_URL);
      goneQuietConsultationStillValid.mockResolvedValue(false);
      enqueueProcessorHappyPath();
      enqueueSecondPass();
      enqueueLastRead();

      const result = await Engine.processDueJobs(NOW);

      expect(result.sent).toBe(1);
      expect(followupShared.estimateEmailPayload.mock.calls[0][3]).toEqual(expect.objectContaining({ consultation_url: '' }));
    });

    test('the probe throwing (a regression in its own fail-closed contract) hits the existing poison-guard retry before any claim, never a broken send', async () => {
      probeGoneQuietConsultation.mockRejectedValue(new Error('should never happen'));
      enqueueProcessorHappyPath();

      const result = await Engine.processDueJobs(NOW);

      expect(result).toEqual({ sent: 0, shadow: 0 });
      expect(followupShared.claimFollowupSend).not.toHaveBeenCalled();
      expect(followupShared.releaseFollowupSend).not.toHaveBeenCalled();
      expect(followupShared.sendDualChannel).not.toHaveBeenCalled();
      expect(lastJobUpdate().payload.status).toBeUndefined(); // still pending, bounded retry
      expect(lastJobUpdate().payload.attempts).toBeDefined();
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('should never happen'));
    });

    test('shadow jobs never probe — a job that cannot send costs no slot probe', async () => {
      isEnabled.mockImplementation(() => false); // engine gate off → every job is shadow
      enqueueProcessorHappyPath();

      const result = await Engine.processDueJobs(NOW);

      expect(result.shadow).toBe(1);
      expect(probeGoneQuietConsultation).not.toHaveBeenCalled();
    });

    test('every other rule never probes or mints, and its payload never gets consultation_url', async () => {
      enqueueProcessorHappyPath({
        job: pendingJob({ rule_key: 'return_visit_hot' }),
        est: baseEstimate({ last_viewed_at: new Date(NOW.getTime() - 5 * MIN) }),
      });

      const result = await Engine.processDueJobs(NOW);

      expect(result.sent).toBe(1);
      expect(probeGoneQuietConsultation).not.toHaveBeenCalled();
      expect(mintGoneQuietConsultationUrl).not.toHaveBeenCalled();
      expect(followupShared.estimateEmailPayload.mock.calls[0][3]).not.toHaveProperty('consultation_url');
    });

    test('delivery_unopened_24h (24-48h unopened quote email) probes with production time_sweep predicate and cancels if opened during probe (Phase 1)', async () => {
      const UNOPENED_RULE = {
        ...QUIET_RULE,
        rule_key: 'delivery_unopened_24h',
        template_key: 'estimate.engage_unopened',
        trigger_type: 'time_sweep',
        params: { eligibleCategories: ['pest'], minAgeHours: 24, maxAgeHours: 168, minSpacingHours: 20, maxTouches: 3 },
      };
      probeGoneQuietConsultation.mockResolvedValue(CONTEXT);
      mintGoneQuietConsultationUrl.mockResolvedValue(OFFER_URL);
      goneQuietConsultationStillValid.mockResolvedValue(true);
      const unopenedEst = baseEstimate({
        status: 'sent',
        viewed_at: null,
        last_viewed_at: null,
        view_count: 0,
        sent_at: new Date(NOW.getTime() - 30 * H),
      });
      enqueue('estimate_followup_jobs', { rows: [pendingJob({ rule_key: 'delivery_unopened_24h', trigger: 'time_sweep' })] });
      enqueue('estimate_followup_rules', { rows: [UNOPENED_RULE, QUIET_RULE] });
      enqueue('estimates', { first: unopenedEst });
      enqueue('notification_prefs', { first: { email_enabled: true } });
      enqueueSecondPass(unopenedEst);
      enqueueLastRead(unopenedEst);

      const result = await Engine.processDueJobs(NOW);

      expect(result.sent).toBe(1);
      expect(probeGoneQuietConsultation).toHaveBeenCalledWith('est-1');
      expect(followupShared.estimateEmailPayload.mock.calls[0][3]).toEqual(expect.objectContaining({ consultation_url: OFFER_URL }));

      // If the customer opens the estimate during the probe, pass 2 cancels instead of sending
      probeGoneQuietConsultation.mockClear();
      followupShared.sendDualChannel.mockClear();
      const openedDuringProbe = { ...unopenedEst, status: 'viewed', viewed_at: NOW, last_viewed_at: NOW, view_count: 1 };
      enqueue('estimate_followup_jobs', { rows: [pendingJob({ id: 'job-2', rule_key: 'delivery_unopened_24h', trigger: 'time_sweep' })] });
      enqueue('estimate_followup_rules', { rows: [UNOPENED_RULE, QUIET_RULE] });
      enqueue('estimates', { first: unopenedEst });
      enqueue('notification_prefs', { first: { email_enabled: true } });
      enqueueSecondPass(openedDuringProbe);

      const afterOpen = await Engine.processDueJobs(NOW);
      expect(afterOpen.sent).toBe(0);
      expect(followupShared.sendDualChannel).not.toHaveBeenCalled();
    });

    // The mint sits between the second pass's reads and the send — the
    // offer check, the estimate row and the opt-out are judged once more,
    // together, last.
    describe('the final checks before the send (after the mint)', () => {
      const offerPath = (lastEst, lastPrefs) => {
        probeGoneQuietConsultation.mockResolvedValue(CONTEXT);
        mintGoneQuietConsultationUrl.mockResolvedValue(OFFER_URL);
        enqueueProcessorHappyPath();
        enqueueSecondPass();
        enqueueLastRead(lastEst, lastPrefs);
      };
      const expectRetried = (result) => {
        expect(result.sent).toBe(0);
        expect(followupShared.sendDualChannel).not.toHaveBeenCalled();
        expect(followupShared.releaseFollowupSend).toHaveBeenCalledWith('est-1', 'viewed_gone_quiet_72h');
        expect(lastJobUpdate().payload).toEqual(expect.objectContaining({ due_at: expect.any(Date) }));
        expect(lastJobUpdate().payload).not.toHaveProperty('status'); // retried on fresh state, never consumed
      };

      test.each([
        ['the recipient changed (Codex #4918 r13)', { customer_email: 'new-owner@example.com' }],
        ['the estimate moved to another customer', { customer_id: 'cust-2', customer_name: 'Jordan Reyes' }],
        ['the estimate was accepted — the top-of-loop checks then decide it on fresh state', { status: 'accepted' }],
        ['a price, address or service edit (the email would carry the old copy)', { address: '9 Other Rd, Bradenton, FL 34205' }],
        ['a follow-up counter moved (a concurrent send, e.g. a manual follow-up — the cap and spacing checks must see it) (Codex #4918 r16)', { follow_up_count: 1, last_follow_up_at: new Date(NOW.getTime() - 20 * H) }],
      ])('%s after the checks → claim given back, the whole job retried, nothing sent', async (_label, overrides) => {
        offerPath(baseEstimate(overrides));

        expectRetried(await Engine.processDueJobs(NOW));
      });

      test('the customer opted out of email after the checks → claim given back, retried (the top-of-loop opt-out check then skips it) (Codex #4918 r14)', async () => {
        offerPath(baseEstimate(), { email_enabled: false });

        expectRetried(await Engine.processDueJobs(NOW));
      });

      test('an updated_at bump alone is not a change — the send goes, with the link', async () => {
        offerPath(baseEstimate({ updated_at: new Date(NOW.getTime()) }));

        const result = await Engine.processDueJobs(NOW);

        expect(result.sent).toBe(1);
        expect(followupShared.releaseFollowupSend).not.toHaveBeenCalled();
        expect(followupShared.estimateEmailPayload.mock.calls[0][3]).toEqual(expect.objectContaining({ consultation_url: OFFER_URL }));
      });

      test('the job\'s own counter heal, already overlaid on its snapshot, is not a change — the send goes', async () => {
        const healed = { follow_up_count: 1, last_follow_up_at: new Date(NOW.getTime() - 20 * H) };
        followupShared.repairFollowupCounters.mockResolvedValue(healed);
        offerPath(baseEstimate(healed));

        const result = await Engine.processDueJobs(NOW);

        expect(result.sent).toBe(1);
        expect(followupShared.releaseFollowupSend).not.toHaveBeenCalled();
      });
    });
  });

  test('an engagement-opted-out estimate skips at the SEND choke point — covers jobs enqueued before the marker', async () => {
    enqueueProcessorHappyPath({
      est: baseEstimate({ estimate_data: JSON.stringify({ noEngagementAutomation: true }) }),
    });

    const result = await Engine.processDueJobs(NOW);

    expect(result).toEqual({ sent: 0, shadow: 0 });
    expect(followupShared.claimFollowupSend).not.toHaveBeenCalled();
    expect(followupShared.sendDualChannel).not.toHaveBeenCalled();
    const jobUpdate = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    expect(jobUpdate.payload).toEqual(expect.objectContaining({ status: 'skipped', outcome_reason: 'engagement-opted-out' }));
  });

  test('gate off = shadow: job consumed, would-send logged, nothing claimed', async () => {
    isEnabled.mockReturnValue(false);
    enqueueProcessorHappyPath();

    const result = await Engine.processDueJobs(NOW);

    expect(result).toEqual({ sent: 0, shadow: 1 });
    expect(followupShared.claimFollowupSend).not.toHaveBeenCalled();
    expect(followupShared.sendDualChannel).not.toHaveBeenCalled();
    const jobUpdate = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    expect(jobUpdate.payload).toEqual(expect.objectContaining({ status: 'shadow' }));
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('shadow: would send viewed_gone_quiet_72h'));
  });

  test('gate off: a spacing defer CONSUMES the job as shadow — nothing pending survives to a flip', async () => {
    isEnabled.mockReturnValue(false);
    enqueueProcessorHappyPath({
      est: baseEstimate({ follow_up_count: 1, last_follow_up_at: new Date(NOW.getTime() - 1 * H) }),
    });

    const result = await Engine.processDueJobs(NOW);

    expect(result).toEqual({ sent: 0, shadow: 1 });
    expect(followupShared.claimFollowupSend).not.toHaveBeenCalled();
    const jobUpdate = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    // Shadow, not a defer: a pending job due while dark must never send
    // after a mid-window gate flip (codex 2736 r8).
    expect(jobUpdate.payload).toEqual(expect.objectContaining({ status: 'shadow', outcome_reason: 'gate-off:spacing' }));
  });

  test('gate off: an unexpected error consumes as shadow too, never a pending retry', async () => {
    isEnabled.mockReturnValue(false);
    customerConvertedSince.mockRejectedValue(new Error('db hiccup'));
    enqueueProcessorHappyPath();

    const result = await Engine.processDueJobs(NOW);

    expect(result).toEqual({ sent: 0, shadow: 1 });
    const jobUpdate = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    expect(jobUpdate.payload).toEqual(expect.objectContaining({
      status: 'shadow',
      outcome_reason: expect.stringContaining('gate-off:error'),
    }));
  });

  test('an enqueued_dark job stays shadow even after the gate flips ON', async () => {
    isEnabled.mockReturnValue(true); // gate is on by fire time…
    enqueueProcessorHappyPath({
      job: pendingJob({ trigger: '{"enqueued_dark":true}' }), // …but the session happened dark
    });

    const result = await Engine.processDueJobs(NOW);

    expect(result).toEqual({ sent: 0, shadow: 1 });
    expect(followupShared.claimFollowupSend).not.toHaveBeenCalled();
    const jobUpdate = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    expect(jobUpdate.payload).toEqual(expect.objectContaining({ status: 'shadow', outcome_reason: 'enqueued-dark' }));
  });

  test('gate off: a FULL due batch keeps draining — no >batch leftovers survive to a flip', async () => {
    isEnabled.mockReturnValue(false);
    const batch = Array.from({ length: 50 }, (_, i) => pendingJob({ id: `job-${i}`, estimate_id: `est-${i}` }));
    enqueue('estimate_followup_jobs', { rows: batch }); // pass 1: full batch
    enqueue('estimate_followup_rules', { rows: [QUIET_RULE, HOT_RULE] });
    for (let i = 0; i < 50; i++) {
      enqueue('estimates', { first: baseEstimate({ id: `est-${i}` }) });
      enqueue('notification_prefs', { first: { email_enabled: true } });
    }
    // pass 2's due scan drains to empty via the builder default (rows: [])

    const result = await Engine.processDueJobs(NOW);

    expect(result).toEqual({ sent: 0, shadow: 50 });
    expect(followupShared.claimFollowupSend).not.toHaveBeenCalled();
  });

  test('v1 category scope: a termite estimate is skipped', async () => {
    inferEstimateServiceLines.mockReturnValue([{ key: 'termite' }]);
    enqueueProcessorHappyPath();

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(0);
    const jobUpdate = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    expect(jobUpdate.payload).toEqual(expect.objectContaining({ status: 'skipped', outcome_reason: 'category-ineligible' }));
  });

  test('pest+lawn bundles stay eligible', async () => {
    inferEstimateServiceLines.mockReturnValue([{ key: 'pest' }, { key: 'lawn' }]);
    enqueueProcessorHappyPath();

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(1);
  });

  test('the 4-send cap counts BOTH lanes via follow_up_count', async () => {
    // Four legacy sends, zero ledger rows — the cap must still trip.
    enqueueProcessorHappyPath({ est: baseEstimate({ follow_up_count: 4 }) });

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(0);
    const jobUpdate = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    expect(jobUpdate.payload).toEqual(expect.objectContaining({ status: 'skipped', outcome_reason: 'max-sends-cap' }));
  });

  test('a send 1h ago (either lane) defers a non-exempt rule to the spacing boundary', async () => {
    const lastSent = new Date(NOW.getTime() - 1 * H);
    enqueueProcessorHappyPath({ est: baseEstimate({ follow_up_count: 1, last_follow_up_at: lastSent }) });

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(0);
    expect(followupShared.claimFollowupSend).not.toHaveBeenCalled();
    const defer = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    expect(defer.payload.due_at.getTime()).toBe(lastSent.getTime() + 12 * H);
    expect(defer.payload.status).toBeUndefined(); // stays pending
  });

  test('return_visit_hot honors the 12h spacing too (owner 2026-07-21: no emails close together)', async () => {
    // The hot rule fires ~1 minute after the click, but never lands within
    // 12h of another send — the spacing defer reschedules it to the
    // boundary instead of skipping it.
    const lastSent = new Date(NOW.getTime() - 1 * H);
    enqueueProcessorHappyPath({
      job: pendingJob({ rule_key: 'return_visit_hot' }),
      est: baseEstimate({ follow_up_count: 1, last_follow_up_at: lastSent }),
    });

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(0);
    expect(followupShared.claimFollowupSend).not.toHaveBeenCalled();
    const defer = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    expect(defer.payload.due_at.getTime()).toBe(lastSent.getTime() + 12 * H);
    expect(defer.payload.status).toBeUndefined(); // stays pending
  });

  test('actively-viewing customers defer instead of getting emailed mid-read (held rules)', async () => {
    // expiring_engaged keeps the hold — it has no quiet-window gate of its
    // own, so an active view 5 minutes ago reaches the hold branch itself.
    // The exemption below is ONLY for the engaged-moment rules.
    enqueueProcessorHappyPath({
      job: pendingJob({ rule_key: 'expiring_engaged', template_key: 'estimate.engage_expiring' }),
      est: baseEstimate({
        last_viewed_at: new Date(NOW.getTime() - 5 * MIN),
        expires_at: new Date(NOW.getTime() + 86400000),
      }),
      rules: [EXPIRING_RULE],
    });

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(0);
    expect(followupShared.claimFollowupSend).not.toHaveBeenCalled();
    const defer = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    expect(defer.payload.status).toBeUndefined();
    expect(defer.payload.due_at).toBeInstanceOf(Date);
  });

  // return_visit_hot / dark_then_return / multi_view_high_intent
  // fire ~1 minute after a page view, and 8 of 176 emails since Aug 28 went out
  // 1-3 minutes before the customer accepted: a follow-up to someone who had
  // just signed up. A live visit-time hold or a card step touched in the last 20
  // minutes holds the email, even for the hold-exempt rules.
  test.each(['return_visit_hot', 'dark_then_return', 'multi_view_high_intent'])(
    '%s: a customer who is booking right now (live hold or card step) is deferred, never emailed',
    async (ruleKey) => {
      followupShared.estimateMidCheckout.mockResolvedValue(true);
      enqueueProcessorHappyPath({
        job: pendingJob({ rule_key: ruleKey }),
        est: baseEstimate({ last_viewed_at: new Date(NOW.getTime() - 1 * MIN) }),
        rules: RULE_ROWS,
      });

      const result = await Engine.processDueJobs(NOW);

      expect(result.sent).toBe(0);
      expect(followupShared.estimateMidCheckout).toHaveBeenCalledWith('est-1', { groupId: undefined });
      expect(followupShared.claimFollowupSend).not.toHaveBeenCalled();
      expect(followupShared.sendDualChannel).not.toHaveBeenCalled();
      // Held, not dropped: still pending, due again after the 15-minute defer.
      const defer = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
      expect(defer.payload.status).toBeUndefined();
      expect(defer.payload.due_at.getTime()).toBe(NOW.getTime() + 15 * MIN);
    },
  );

  test('checkout that starts AFTER the claim and link minting releases the claim and defers, never emails', async () => {
    // First look (before the claim): idle. Second look (right before dispatch):
    // the customer reserved a visit time or opened the card step in between.
    followupShared.estimateMidCheckout.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    enqueueProcessorHappyPath({
      job: pendingJob({ rule_key: 'return_visit_hot' }),
      est: baseEstimate({ last_viewed_at: new Date(NOW.getTime() - 1 * MIN) }),
      rules: RULE_ROWS,
    });

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(0);
    expect(followupShared.estimateMidCheckout).toHaveBeenCalledTimes(2);
    expect(followupShared.claimFollowupSend).toHaveBeenCalledTimes(1);
    expect(followupShared.releaseFollowupSend).toHaveBeenCalledWith('est-1', 'return_visit_hot');
    expect(followupShared.sendDualChannel).not.toHaveBeenCalled();
    expect(followupShared.bumpFollowupCounters).not.toHaveBeenCalled();
    // Held, not dropped: still pending, due again after the 15-minute defer.
    const defer = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    expect(defer.payload.status).toBeUndefined();
    expect(defer.payload.due_at.getTime()).toBe(NOW.getTime() + 15 * MIN);
  });

  test('a checkout hold found at the provider boundary releases the claim and defers the job, uncounted', async () => {
    // sendDualChannel reports the veto through the outcome object and returns false.
    followupShared.sendDualChannel.mockImplementationOnce(async (_est, _spec, outcome) => {
      outcome.midCheckout = true;
      return false;
    });
    enqueueProcessorHappyPath({
      job: pendingJob({ rule_key: 'return_visit_hot' }),
      est: baseEstimate({ last_viewed_at: new Date(NOW.getTime() - 1 * MIN) }),
      rules: RULE_ROWS,
    });

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(0);
    expect(followupShared.sendDualChannel).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.any(Object));
    expect(followupShared.releaseFollowupSend).toHaveBeenCalledWith('est-1', 'return_visit_hot');
    expect(followupShared.bumpFollowupCounters).not.toHaveBeenCalled();
    const defer = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    expect(defer.payload.status).toBeUndefined();
    expect(defer.payload.due_at.getTime()).toBe(NOW.getTime() + 15 * MIN);
    // Not a failed send: the attempt counter is not bumped.
    expect(JSON.stringify(defer.payload)).not.toMatch(/attempts/);
  });

  test('a final no from the boundary predicate (accepted, expired, deadline moved) skips the job and releases the claim', async () => {
    followupShared.sendDualChannel.mockImplementationOnce(async (_est, _spec, outcome) => {
      outcome.finalReason = 'terminal-status:accepted';
      return false;
    });
    enqueueProcessorHappyPath({
      job: pendingJob({ rule_key: 'return_visit_hot' }),
      est: baseEstimate({ last_viewed_at: new Date(NOW.getTime() - 1 * MIN) }),
      rules: RULE_ROWS,
    });

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(0);
    expect(followupShared.releaseFollowupSend).toHaveBeenCalledWith('est-1', 'return_visit_hot');
    expect(followupShared.bumpFollowupCounters).not.toHaveBeenCalled();
    const upd = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    expect(upd.payload).toEqual(expect.objectContaining({ status: 'skipped', outcome_reason: 'boundary:terminal-status:accepted' }));
  });

  test('once the customer is no longer booking, the same job sends', async () => {
    followupShared.estimateMidCheckout.mockResolvedValue(false);
    enqueueProcessorHappyPath({
      job: pendingJob({ rule_key: 'return_visit_hot' }),
      est: baseEstimate({ last_viewed_at: new Date(NOW.getTime() - 1 * MIN) }),
    });

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(1);
    expect(followupShared.claimFollowupSend).toHaveBeenCalled();
  });

  test('engaged-moment rules are hold-exempt — the email sends while they are still on the page (owner 2026-07-21)', async () => {
    enqueueProcessorHappyPath({
      job: pendingJob({ rule_key: 'return_visit_hot' }),
      est: baseEstimate({ last_viewed_at: new Date(NOW.getTime() - 5 * MIN) }),
    });

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(1);
    expect(followupShared.claimFollowupSend).toHaveBeenCalled();
  });

  test('converted customers skip', async () => {
    customerConvertedSince.mockResolvedValue({ converted: true, reason: 'paid-invoice' });
    enqueueProcessorHappyPath();

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(0);
    const jobUpdate = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    expect(jobUpdate.payload).toEqual(expect.objectContaining({ outcome_reason: 'converted:paid-invoice' }));
  });

  test('a guard-error conversion DEFERS the job — a DB hiccup never consumes it (codex 2736 r13)', async () => {
    customerConvertedSince.mockResolvedValue({ converted: true, reason: 'guard-error' });
    enqueueProcessorHappyPath();

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(0);
    const defer = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    expect(defer.payload.status).toBeUndefined(); // still pending
    expect(defer.payload.due_at).toBeInstanceOf(Date);
    expect(defer.payload.attempts).toBeDefined(); // bounded by the 5-try cap
  });

  test('an upcoming-assessment hold DEFERS the job without burning attempts so it resumes after the assessment completes', async () => {
    customerConvertedSince.mockResolvedValue({ converted: true, reason: 'upcoming-assessment' });
    enqueueProcessorHappyPath();

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(0);
    const defer = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    expect(defer.payload.status).toBeUndefined(); // still pending (not permanently skipped)
    expect(defer.payload.due_at).toBeInstanceOf(Date);
    expect(defer.payload.due_at.getTime()).toBeGreaterThan(NOW.getTime());
    expect(defer.payload.attempts).toBeUndefined();
  });

  test('guard-error retries are BOUNDED — the 5th failure fails the job closed (codex 2736 r14)', async () => {
    customerConvertedSince.mockResolvedValue({ converted: true, reason: 'guard-error' });
    enqueueProcessorHappyPath({ job: pendingJob({ attempts: 4 }) });

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(0);
    const jobUpdate = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    expect(jobUpdate.payload).toEqual(expect.objectContaining({ status: 'failed', outcome_reason: 'conversion-unverifiable' }));
  });

  test('lead-only estimates run the lead conversion chain before sending (codex 2736 r13)', async () => {
    const { leadIdForEstimate } = require('../services/estimate-lead-linkage');
    const { leadConvertedSince } = require('../services/estimate-conversion-since');
    leadIdForEstimate.mockResolvedValue('lead-1');
    leadConvertedSince.mockResolvedValue({ converted: true, reason: 'lead-won' });
    enqueueProcessorHappyPath({ est: baseEstimate({ customer_id: null }) });

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(0);
    expect(leadConvertedSince).toHaveBeenCalledWith('lead-1', expect.objectContaining({ id: 'est-1' }));
    const jobUpdate = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    expect(jobUpdate.payload).toEqual(expect.objectContaining({ status: 'skipped', outcome_reason: 'converted:lead-won' }));
  });

  test('send failure releases the claim and defers for retry', async () => {
    followupShared.sendDualChannel.mockResolvedValue(false);
    enqueueProcessorHappyPath();

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(0);
    expect(followupShared.releaseFollowupSend).toHaveBeenCalledWith('est-1', 'viewed_gone_quiet_72h');
    const defer = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    expect(defer.payload.status).toBeUndefined(); // deferred, not failed (attempt 1 of 5)
  });

  test('a customer return DEFERS the gone-quiet job to the new quiet boundary — never consumes the rule', async () => {
    const freshView = new Date(NOW.getTime() - 2 * H);
    enqueueProcessorHappyPath({
      est: baseEstimate({ last_viewed_at: freshView }),
    });

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(0);
    expect(followupShared.claimFollowupSend).not.toHaveBeenCalled();
    const defer = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    // Pending defer, NOT a terminal skip (codex 2736 r9): the one-lifecycle
    // enqueue guard would otherwise lose the gone-quiet reminder forever.
    expect(defer.payload.status).toBeUndefined();
    expect(defer.payload.due_at.getTime()).toBe(freshView.getTime() + 72 * H);
  });

  test('an unopened job goes stale once the estimate is viewed', async () => {
    const UNOPENED_RULE = { rule_key: 'delivery_unopened_24h', enabled: true, trigger_type: 'time_sweep', priority: 40, template_key: 'estimate.engage_unopened', params: {} };
    enqueue('estimate_followup_jobs', { rows: [pendingJob({ rule_key: 'delivery_unopened_24h' })] });
    enqueue('estimate_followup_rules', { rows: [UNOPENED_RULE] });
    enqueue('estimates', { first: baseEstimate({ status: 'viewed' }) });

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(0);
    const jobUpdate = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    expect(jobUpdate.payload).toEqual(expect.objectContaining({ status: 'skipped', outcome_reason: 'stale-condition' }));
  });

  test('a RESEND restarts the unopened timer — job defers to sent_at + minAge', async () => {
    const UNOPENED_RULE = { rule_key: 'delivery_unopened_24h', enabled: true, trigger_type: 'time_sweep', priority: 40, template_key: 'estimate.engage_unopened', params: {} };
    const freshSend = new Date(NOW.getTime() - 2 * H);
    enqueue('estimate_followup_jobs', { rows: [pendingJob({ rule_key: 'delivery_unopened_24h' })] });
    enqueue('estimate_followup_rules', { rows: [UNOPENED_RULE] });
    enqueue('estimates', { first: baseEstimate({ status: 'sent', viewed_at: null, last_viewed_at: null, sent_at: freshSend }) });

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(0);
    const defer = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    expect(defer.payload.status).toBeUndefined(); // still pending — NOT a terminal skip
    expect(defer.payload.due_at.getTime()).toBe(freshSend.getTime() + 24 * H);
  });

  test('an expiring send scopes its email idempotency to the CURRENT deadline (extension re-arm)', async () => {
    const EXPIRING_RULE = { rule_key: 'expiring_engaged', enabled: true, trigger_type: 'time_sweep', priority: 30, template_key: 'estimate.engage_expiring', params: {} };
    const expires = new Date(NOW.getTime() + 1 * 86400000);
    enqueue('estimate_followup_jobs', { rows: [pendingJob({ rule_key: 'expiring_engaged' })] });
    enqueue('estimate_followup_rules', { rows: [EXPIRING_RULE] });
    enqueue('estimates', { first: baseEstimate({ expires_at: expires }) });
    enqueue('estimate_followup_sends', { first: undefined }); // no sibling send
    enqueue('notification_prefs', { first: { email_enabled: true } });
    enqueue('estimates', { first: { expires_at: expires } }); // post-claim deadline re-read (unchanged)

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(1);
    // codex 2736 r10: a re-armed deadline must not dedupe against the OLD
    // deadline's email — the key carries the current expires_at lifecycle.
    expect(followupShared.sendDualChannel).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        email: expect.objectContaining({ idempotencySuffix: expires.toISOString() }),
      }),
      expect.any(Object),
    );
    // codex 2736 r12: the claim is PINNED to the deadline the copy was
    // validated against — a concurrent extension makes it a lost-claim skip
    // instead of a wrong-deadline email. r16: the ledger row is STAMPED
    // with that deadline so the sweep can clear it after a re-arm.
    expect(followupShared.claimFollowupSend).toHaveBeenCalledWith(
      'est-1', 'expiring_engaged', 'estimate.engage_expiring',
      expect.objectContaining({ deadline: expires.toISOString() }),
      expect.objectContaining({ requireExpiresAt: expires }),
    );
    // PR 3: expiring sends carry the ET-formatted deadline for the copy.
    expect(followupShared.estimateEmailPayload).toHaveBeenCalledWith(
      expect.anything(), expect.anything(), expect.anything(),
      expect.objectContaining({
        service_label: 'pest control',
        estimate_not_ready_url: expect.any(String),
        expires_date: expires.toLocaleDateString('en-US', {
          month: 'long', day: 'numeric', timeZone: 'America/New_York',
        }),
      }),
    );
    expect(followupShared.mintStageLinks).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'est-1' }),
      'estimate_engage_expiring_engaged_not_ready',
      { query: 'action=not-ready', emailOnly: true },
    );
  });

  test('an extension landing between claim and send ABORTS the expiring email (codex 2736 r13)', async () => {
    const EXPIRING_RULE = { rule_key: 'expiring_engaged', enabled: true, trigger_type: 'time_sweep', priority: 30, template_key: 'estimate.engage_expiring', params: {} };
    const expires = new Date(NOW.getTime() + 1 * 86400000);
    enqueue('estimate_followup_jobs', { rows: [pendingJob({ rule_key: 'expiring_engaged' })] });
    enqueue('estimate_followup_rules', { rows: [EXPIRING_RULE] });
    enqueue('estimates', { first: baseEstimate({ expires_at: expires }) });
    enqueue('estimate_followup_sends', { first: undefined });
    enqueue('notification_prefs', { first: { email_enabled: true } });
    // Post-claim re-read: the deadline MOVED (extension re-arm ran).
    enqueue('estimates', { first: { expires_at: new Date(expires.getTime() + 7 * 86400000) } });

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(0);
    expect(followupShared.sendDualChannel).not.toHaveBeenCalled();
    expect(followupShared.releaseFollowupSend).toHaveBeenCalledWith('est-1', 'expiring_engaged');
    const jobUpdate = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    expect(jobUpdate.payload).toEqual(expect.objectContaining({ status: 'skipped', outcome_reason: 'deadline-moved' }));
  });

  test('a sibling expiring send suppresses the other variant', async () => {
    const EXPIRING_RULE = { rule_key: 'expiring_engaged', enabled: true, trigger_type: 'time_sweep', priority: 30, template_key: 'estimate.engage_expiring', params: {} };
    enqueue('estimate_followup_jobs', { rows: [pendingJob({ rule_key: 'expiring_engaged' })] });
    enqueue('estimate_followup_rules', { rows: [EXPIRING_RULE] });
    enqueue('estimates', { first: baseEstimate({ expires_at: new Date(NOW.getTime() + 1 * 86400000) }) });
    enqueue('estimate_followup_sends', { first: { id: 'never-viewed-send' } }); // sibling already sent

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(0);
    expect(followupShared.claimFollowupSend).not.toHaveBeenCalled();
    const jobUpdate = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    expect(jobUpdate.payload).toEqual(expect.objectContaining({ status: 'skipped', outcome_reason: 'sibling-sent' }));
  });

  test('a legacy-lane unviewed claim suppresses the engine unopened email', async () => {
    const UNOPENED_RULE = { rule_key: 'delivery_unopened_24h', enabled: true, trigger_type: 'time_sweep', priority: 40, template_key: 'estimate.engage_unopened', params: {} };
    enqueue('estimate_followup_jobs', { rows: [pendingJob({ rule_key: 'delivery_unopened_24h' })] });
    enqueue('estimate_followup_rules', { rows: [UNOPENED_RULE] });
    enqueue('estimates', { first: baseEstimate({ status: 'sent', viewed_at: null, last_viewed_at: null, followup_unviewed_sent: true }) });

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(0);
    const jobUpdate = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    expect(jobUpdate.payload).toEqual(expect.objectContaining({ status: 'skipped', outcome_reason: 'stale-condition' }));
  });

  test('a resend resets the gone-quiet clock — job defers to sent_at + minQuiet', async () => {
    const freshSend = new Date(NOW.getTime() - 1 * H);
    enqueueProcessorHappyPath({
      est: baseEstimate({ sent_at: freshSend }),
    });

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(0);
    const defer = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    expect(defer.payload.status).toBeUndefined();
    expect(defer.payload.due_at.getTime()).toBe(freshSend.getTime() + 72 * H);
  });

  test('a lapsed expires_at skips BEFORE the daily sweep flips status', async () => {
    enqueueProcessorHappyPath({
      est: baseEstimate({ expires_at: new Date(NOW.getTime() - 1 * H) }),
    });

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(0);
    expect(followupShared.claimFollowupSend).not.toHaveBeenCalled();
    const jobUpdate = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    expect(jobUpdate.payload).toEqual(expect.objectContaining({ status: 'skipped', outcome_reason: 'link-expired' }));
  });

  test('a row past its own offer deadline skips link-expired, and a far-future group-link viewability window does NOT rescue it (owner ruling on #4309 r7)', async () => {
    enqueueProcessorHappyPath({
      est: baseEstimate({
        // expires_at IS this property's own offer deadline now — lapsed.
        expires_at: new Date(NOW.getTime() - 2 * 86400000),
        estimate_data: {
          proposal: { enabled: true, validThrough: '2026-06-08' },
          // Navigation state only: the delivered group link stays reachable
          // for months. It must never make an expired offer sendable.
          groupLinkViewableThrough: new Date(NOW.getTime() + 90 * 86400000).toISOString(),
        },
      }),
    });

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(0);
    expect(followupShared.claimFollowupSend).not.toHaveBeenCalled();
    const jobUpdate = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    expect(jobUpdate.payload).toEqual(expect.objectContaining({ status: 'skipped', outcome_reason: 'link-expired' }));
  });

  test('a legacy-lane expiring claim suppresses the engine expiring email', async () => {
    const EXPIRING_RULE = { rule_key: 'expiring_engaged', enabled: true, trigger_type: 'time_sweep', priority: 30, template_key: 'estimate.engage_expiring', params: {} };
    enqueue('estimate_followup_jobs', { rows: [pendingJob({ rule_key: 'expiring_engaged' })] });
    enqueue('estimate_followup_rules', { rows: [EXPIRING_RULE] });
    enqueue('estimates', { first: baseEstimate({ expires_at: new Date(NOW.getTime() + 1 * 86400000), followup_expiring_sent: true }) });

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(0);
    const jobUpdate = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    expect(jobUpdate.payload).toEqual(expect.objectContaining({ status: 'skipped', outcome_reason: 'stale-condition' }));
  });

  test('a bookkeeping failure AFTER a successful send never releases the claim', async () => {
    followupShared.bumpFollowupCounters.mockRejectedValue(new Error('bump failed mid-transaction'));
    enqueueProcessorHappyPath();

    await Engine.processDueJobs(NOW);

    expect(followupShared.sendDualChannel).toHaveBeenCalledTimes(1);
    // The email went out — the ledger row must survive, or a retry re-emails.
    expect(followupShared.releaseFollowupSend).not.toHaveBeenCalled();
  });

  test('counters heal BEFORE the guardrails judge them — a lost bump still trips the cap', async () => {
    // In-memory row says 3 sends; the heal reveals a 4th whose bump died.
    followupShared.repairFollowupCounters.mockResolvedValue({ follow_up_count: 4, last_follow_up_at: new Date(NOW.getTime() - 20 * H) });
    enqueueProcessorHappyPath({ est: baseEstimate({ follow_up_count: 3 }) });

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(0);
    expect(followupShared.repairFollowupCounters).toHaveBeenCalledWith('est-1');
    const jobUpdate = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    expect(jobUpdate.payload).toEqual(expect.objectContaining({ status: 'skipped', outcome_reason: 'max-sends-cap' }));
  });

  test('rule priority breaks due_at ties — the expiring email wins the budget', async () => {
    const EXPIRING_RULE = { rule_key: 'expiring_engaged', enabled: true, trigger_type: 'time_sweep', priority: 30, template_key: 'estimate.engage_expiring', params: {} };
    const due = new Date(NOW.getTime() - 5 * MIN);
    enqueue('estimate_followup_jobs', {
      rows: [
        pendingJob({ id: 'job-quiet', rule_key: 'viewed_gone_quiet_72h', estimate_id: 'est-1', due_at: due }),
        pendingJob({ id: 'job-exp', rule_key: 'expiring_engaged', estimate_id: 'est-2', due_at: due }),
      ],
    });
    enqueue('estimate_followup_rules', { rows: [QUIET_RULE, EXPIRING_RULE, HOT_RULE] });
    // Processed order after the priority sort: expiring (30) then quiet (50).
    const est2Expires = new Date(NOW.getTime() + 1 * 86400000);
    enqueue('estimates', { first: baseEstimate({ id: 'est-2', expires_at: est2Expires }) });
    enqueue('estimate_followup_sends', { first: undefined }); // expiring sibling check
    enqueue('notification_prefs', { first: { email_enabled: true } });
    enqueue('estimates', { first: { expires_at: est2Expires } }); // post-claim deadline re-read (unchanged)
    enqueue('estimates', { first: baseEstimate({ id: 'est-1' }) });
    enqueue('notification_prefs', { first: { email_enabled: true } });

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(2);
    expect(followupShared.claimFollowupSend.mock.calls[0][1]).toBe('expiring_engaged');
    expect(followupShared.claimFollowupSend.mock.calls[1][1]).toBe('viewed_gone_quiet_72h');
  });

  test('an unexpected per-job error defers the job out of the due batch (poison guard)', async () => {
    customerConvertedSince.mockRejectedValue(new Error('db hiccup'));
    enqueueProcessorHappyPath();

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(0);
    const defer = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    expect(defer.payload.status).toBeUndefined(); // still pending, but...
    expect(defer.payload.due_at).toBeInstanceOf(Date);
    expect(defer.payload.due_at.getTime()).toBeGreaterThan(NOW.getTime()); // ...bumped out of the batch
    expect(defer.payload.attempts).toBeDefined(); // attempt counted toward the 5-try cap
  });

  test('inactive estimate (accepted since enqueue) skips', async () => {
    enqueue('estimate_followup_jobs', { rows: [pendingJob()] });
    enqueue('estimate_followup_rules', { rows: [QUIET_RULE] });
    enqueue('estimates', { first: baseEstimate({ status: 'accepted' }) });

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(0);
    const jobUpdate = writes.filter((w) => w.table === 'estimate_followup_jobs' && w.op === 'update').pop();
    expect(jobUpdate.payload).toEqual(expect.objectContaining({ status: 'skipped', outcome_reason: 'estimate-inactive' }));
  });

  test('estimate_not_ready_url receives the distinctly minted link (never appends ?action=not-ready onto a /l/:code short URL)', async () => {
    followupShared.mintStageLinks.mockImplementation(async (_est, purpose) => {
      if (purpose.endsWith('_accept')) return { smsUrl: 'https://portal.wavespestcontrol.com/l/acc', emailUrl: 'https://portal.wavespestcontrol.com/l/acc' };
      if (purpose.endsWith('_not_ready')) return { smsUrl: 'https://portal.wavespestcontrol.com/l/nrd', emailUrl: 'https://portal.wavespestcontrol.com/l/nrd' };
      return { smsUrl: 'https://portal.wavespestcontrol.com/l/view', emailUrl: 'https://portal.wavespestcontrol.com/l/view' };
    });

    enqueueProcessorHappyPath();
    const quietRes = await Engine.processDueJobs(NOW);
    expect(quietRes.sent).toBe(1);
    const quietExtra = followupShared.estimateEmailPayload.mock.calls.at(-1)[3];
    expect(quietExtra.estimate_not_ready_url).toBe('https://portal.wavespestcontrol.com/l/nrd');
    expect(quietExtra.estimate_not_ready_url).not.toContain('/l/view?');

    const expires = new Date(NOW.getTime() + 1 * 86400000);
    enqueue('estimate_followup_jobs', { rows: [pendingJob({ rule_key: 'expiring_engaged' })] });
    enqueue('estimate_followup_rules', { rows: [EXPIRING_RULE] });
    enqueue('estimates', { first: baseEstimate({ expires_at: expires }) });
    enqueue('estimate_followup_sends', { first: undefined });
    enqueue('notification_prefs', { first: { email_enabled: true } });
    enqueue('estimates', { first: { expires_at: expires } });
    const expRes = await Engine.processDueJobs(NOW);
    expect(expRes.sent).toBe(1);
    const expExtra = followupShared.estimateEmailPayload.mock.calls.at(-1)[3];
    expect(expExtra.estimate_not_ready_url).toBe('https://portal.wavespestcontrol.com/l/nrd');
    expect(expExtra.estimate_not_ready_url).not.toContain('/l/view?');
  });

  test('when GATE_ESTIMATE_SOFT_EXIT is off, estimate_not_ready_url is neither minted nor passed in payload', async () => {
    isEnabled.mockImplementation((key) => key !== 'sendRequiresServerPricing' && key !== 'estimateSoftExit');

    enqueueProcessorHappyPath();
    const quietRes = await Engine.processDueJobs(NOW);
    expect(quietRes.sent).toBe(1);
    const quietExtra = followupShared.estimateEmailPayload.mock.calls.at(-1)[3];
    expect(quietExtra).not.toHaveProperty('estimate_not_ready_url');
    expect(followupShared.mintStageLinks).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('_not_ready'),
      expect.anything(),
    );

    const expires = new Date(NOW.getTime() + 1 * 86400000);
    enqueue('estimate_followup_jobs', { rows: [pendingJob({ rule_key: 'expiring_engaged' })] });
    enqueue('estimate_followup_rules', { rows: [EXPIRING_RULE] });
    enqueue('estimates', { first: baseEstimate({ expires_at: expires }) });
    enqueue('estimate_followup_sends', { first: undefined });
    enqueue('notification_prefs', { first: { email_enabled: true } });
    enqueue('estimates', { first: { expires_at: expires } });
    const expRes = await Engine.processDueJobs(NOW);
    expect(expRes.sent).toBe(1);
    const expExtra = followupShared.estimateEmailPayload.mock.calls.at(-1)[3];
    expect(expExtra).not.toHaveProperty('estimate_not_ready_url');
    expect(followupShared.mintStageLinks).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('_not_ready'),
      expect.anything(),
    );
  });

  test('non-target templates (e.g. return_visit_hot) never mint or pass estimate_not_ready_url even when soft-exit is live', async () => {
    enqueueProcessorHappyPath({
      job: pendingJob({ rule_key: 'return_visit_hot' }),
      est: baseEstimate({ last_viewed_at: new Date(NOW.getTime() - 5 * MIN) }),
    });

    const result = await Engine.processDueJobs(NOW);

    expect(result.sent).toBe(1);
    const extra = followupShared.estimateEmailPayload.mock.calls.at(-1)[3];
    expect(extra).not.toHaveProperty('estimate_not_ready_url');
    expect(followupShared.mintStageLinks).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('_not_ready'),
      expect.anything(),
    );
  });
});

describe('categoryEligible & non-termite residential scope (Decision 2)', () => {
  const { categoryEligible, DEFAULT_RULE_PARAMS, NON_TERMITE_RESIDENTIAL_CATEGORIES } = Engine._private;
  const defaultRule = { params: { eligibleCategories: [...NON_TERMITE_RESIDENTIAL_CATEGORIES] } };

  test('all 7 rules default to the 6 non-termite residential categories', () => {
    const expected = ['pest', 'lawn', 'mosquito', 'tree_shrub', 'palm_injection', 'rodent'];
    expect([...NON_TERMITE_RESIDENTIAL_CATEGORIES]).toEqual(expected);
    const ruleKeys = Object.keys(DEFAULT_RULE_PARAMS);
    expect(ruleKeys).toHaveLength(7);
    for (const key of ruleKeys) {
      expect(DEFAULT_RULE_PARAMS[key].eligibleCategories).toEqual(expected);
    }
  });

  test.each([
    ['pest', ['pest']],
    ['lawn', ['lawn']],
    ['mosquito', ['mosquito']],
    ['tree_shrub', ['tree_shrub']],
    ['palm_injection', ['palm_injection']],
    ['rodent', ['rodent']],
    ['pest + lawn bundle', ['pest', 'lawn']],
    ['pest + mosquito bundle', ['pest', 'mosquito']],
    ['lawn + tree_shrub + palm_injection bundle', ['lawn', 'tree_shrub', 'palm_injection']],
    ['pest + rodent bundle', ['pest', 'rodent']],
  ])('admits %s', (_label, keys) => {
    inferEstimateServiceLines.mockReturnValue(keys.map((key) => ({ key })));
    expect(categoryEligible(baseEstimate(), defaultRule)).toBe(true);
  });

  test.each([
    ['termite', ['termite']],
    ['pest + termite mixed bundle', ['pest', 'termite']],
    ['mosquito + termite mixed bundle', ['mosquito', 'termite']],
    ['commercial_pest', ['commercial_pest']],
    ['commercial_lawn', ['commercial_lawn']],
    ['commercial_tree_shrub', ['commercial_tree_shrub']],
    ['commercial_mosquito', ['commercial_mosquito']],
    ['commercial_termite_bait', ['commercial_termite_bait']],
    ['commercial_rodent_bait', ['commercial_rodent_bait']],
    ['unknown', ['unknown']],
    ['pest + unknown', ['pest', 'unknown']],
    ['empty lines', []],
  ])('rejects %s', (_label, keys) => {
    inferEstimateServiceLines.mockReturnValue(keys.map((key) => ({ key })));
    expect(categoryEligible(baseEstimate(), defaultRule)).toBe(false);
  });

  test('fails closed when service-line inference throws', () => {
    inferEstimateServiceLines.mockImplementation(() => { throw new Error('parse error'); });
    expect(categoryEligible(baseEstimate(), defaultRule)).toBe(false);
  });

  test.each([
    ['category=commercial', { category: 'commercial' }],
    ['category=COMMERCIAL', { category: 'COMMERCIAL' }],
    ['commercial_flag=true', { commercial_flag: true }],
    ['estimate_data.isCommercial=true', { estimate_data: { isCommercial: true } }],
    ['estimate_data.propertyType=commercial (JSON string)', { estimate_data: JSON.stringify({ propertyType: 'commercial' }) }],
    ['estimate_data.inputs.category=commercial', { estimate_data: { inputs: { category: 'commercial' } } }],
    ['nested engineResults commercialSubtype', { estimate_data: { engineResults: [{ commercialSubtype: 'hoa' }] } }],
    ['nested recurring.services commercial flag', { estimate_data: { result: { recurring: { services: [{ name: 'Pest Control', mo: 75, isCommercial: true }] } } } }],
    ['nested engineResult.lineItems commercial_ service', { estimate_data: { engineResult: { lineItems: [{ service: 'commercial_pest', monthly: 150 }] } } }],
  ])('fails closed on commercial estimate (%s) even when inferred lines are residential', (_label, overrides) => {
    inferEstimateServiceLines.mockReturnValue([{ key: 'pest' }]);
    expect(categoryEligible(baseEstimate(overrides), defaultRule)).toBe(false);
  });

  test('strictly rejects termite, commercial_*, and unknown even if a DB rule widens eligibleCategories, while still honoring admin narrowing', () => {
    const widenedRule = { params: { eligibleCategories: ['pest', 'termite', 'commercial_pest', 'unknown'] } };
    for (const forbidden of ['termite', 'commercial_pest', 'unknown']) {
      inferEstimateServiceLines.mockReturnValue([{ key: forbidden }]);
      expect(categoryEligible(baseEstimate(), widenedRule)).toBe(false);
    }
    const narrowedRule = { params: { eligibleCategories: ['pest'] } };
    inferEstimateServiceLines.mockReturnValue([{ key: 'pest' }]);
    expect(categoryEligible(baseEstimate(), narrowedRule)).toBe(true);
    inferEstimateServiceLines.mockReturnValue([{ key: 'lawn' }]);
    expect(categoryEligible(baseEstimate(), narrowedRule)).toBe(false);
  });

  describe('real unmocked inference on stored mixed recurring + one-time estimates', () => {
    const actualServiceLines = jest.requireActual('../services/estimate-service-lines');

    beforeEach(() => {
      inferEstimateServiceLines.mockImplementation(actualServiceLines.inferEstimateServiceLines);
    });

    test('rejects a recurring residential quote paired with one-time termite trenching', () => {
      const est = baseEstimate({
        estimate_data: {
          result: {
            recurring: {
              monthlyTotal: 79,
              services: [{ service: 'mosquito', name: 'Mosquito Control', mo: 79 }],
            },
            oneTime: {
              total: 1200,
              items: [{ service: 'trenching', name: 'Termite Trenching', price: 1200 }],
            },
          },
        },
      });
      expect(categoryEligible(est, defaultRule)).toBe(false);
    });

    test('rejects a recurring pest quote paired with one-time WDO inspection in specItems', () => {
      const est = baseEstimate({
        estimate_data: {
          result: {
            recurring: {
              monthlyTotal: 45,
              services: [{ service: 'pest_control', name: 'Pest Control', mo: 45 }],
            },
            oneTime: {
              total: 150,
              specItems: [{ service: 'wdo_inspection', name: 'WDO Inspection', price: 150 }],
            },
          },
        },
      });
      expect(categoryEligible(est, defaultRule)).toBe(false);
    });

    test('rejects a recurring pest quote with a quote-required termite item', () => {
      const est = baseEstimate({
        estimate_data: {
          result: {
            recurring: {
              monthlyTotal: 45,
              services: [{ service: 'pest_control', name: 'Pest Control', mo: 45 }],
            },
            quoteRequiredItems: [{ service: 'bora_care', name: 'Bora-Care Wood Treatment Service', quoteRequired: true }],
          },
        },
      });
      expect(categoryEligible(est, defaultRule)).toBe(false);
    });

    test('rejects a recurring pest quote paired with an unclassifiable one-time item', () => {
      const est = baseEstimate({
        estimate_data: {
          result: {
            recurring: {
              monthlyTotal: 45,
              services: [{ service: 'pest_control', name: 'Pest Control', mo: 45 }],
            },
            oneTime: {
              total: 350,
              items: [{ service: 'custom_misc', name: 'Special Property Work', price: 350 }],
            },
          },
        },
      });
      expect(categoryEligible(est, defaultRule)).toBe(false);
    });

    test('admits a recurring mosquito quote paired with a residential one-time mosquito installation', () => {
      const est = baseEstimate({
        estimate_data: {
          result: {
            recurring: {
              monthlyTotal: 115,
              services: [{ service: 'mosquito_misting', name: 'Mosquito Misting Service Plan', mo: 115 }],
            },
            oneTime: {
              total: 3200,
              items: [{ service: 'mosquito_misting_installation', name: 'Mosquito Misting System Installation', price: 3200 }],
            },
          },
        },
      });
      expect(categoryEligible(est, defaultRule)).toBe(true);
    });
  });
});

