// The overdue-promise bell: per-commitment per-day dedupe keys, the
// aggregate collapse, the gate, and the test-account filter. The queue read
// is mocked; the classifier is covered in call-commitments-queue.test.js.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/notification-service', () => ({
  notifyAdmin: jest.fn(),
  // A system retire closes the row done (read is not done).
  _private: { openToCloser: jest.fn((q) => q.where((open) => open.whereNull('done_at').orWhereRaw('COALESCE(person_done_by, false)'))), doneColumns: jest.fn(({ by, resolution, at }) => ({ done_at: at, done_by: by, resolution, read_at: at })) },
}));
jest.mock('../services/internal-test-customers', () => ({ isInternalTestCustomerId: jest.fn((id) => id === 'test-account') }));
jest.mock('../config/feature-gates', () => ({ isEnabled: jest.fn(() => true), gateEnvValue: jest.fn(() => false) }));
jest.mock('../services/call-promise-ai-close', () => ({ runCallPromiseAiClose: jest.fn(async () => ({ skipped: true, reason: 'gated_off' })) }));
jest.mock('../utils/cron-lock', () => ({ runExclusive: jest.fn((_name, fn) => fn()) }));
jest.mock('../services/call-commitments', () => {
  const actual = jest.requireActual('../services/call-commitments');
  return { ...actual, listOpenCommitments: jest.fn(), refreshFulfillment: jest.fn(() => Promise.resolve({ fulfilled: 0 })), listSlotKeptCallIds: jest.fn(async () => []), listLapsedEvidenceClosedCallIds: jest.fn(async () => []), stillOpenIds: jest.fn(async (_conn, ids) => new Set(ids)) };
});

const NotificationService = require('../services/notification-service');
const { isEnabled } = require('../config/feature-gates');
const { listOpenCommitments, refreshFulfillment, listSlotKeptCallIds, listLapsedEvidenceClosedCallIds, stillOpenIds, OVERDUE_IMPLICIT_DAYS } = require('../services/call-commitments');
const { runCallPromiseAiClose } = require('../services/call-promise-ai-close');
const { runCallCommitmentsWatchdog, AGGREGATE_THRESHOLD } = require('../services/call-commitments-watchdog');

const NOW = new Date('2026-09-05T15:00:00Z');
const notificationUpdates = [];
const daysAgo = (n) => new Date(NOW.getTime() - n * 24 * 60 * 60 * 1000).toISOString();
const row = (id, extra = {}) => ({
  id, call_log_id: `call-${id}`, status: 'open', party: 'waves', kind: 'callback', description: `Call back ${id}`,
  due_at: daysAgo(1), call_started_at: daysAgo(2), from_phone: '+15555550123', direction: 'inbound', customer_id: null, ...extra,
});

beforeEach(() => {
  jest.clearAllMocks();
  notificationUpdates.length = 0;
  const db = require('../models/db');
  db.raw = (sql) => sql;
  db.transaction = async (run) => run(db);
  db.mockImplementation((table) => {
    let ids = [];
    const q = {};
    for (const name of ['where', 'whereNull', 'whereRaw', 'whereNot', 'whereNotExists', 'orderBy', 'forUpdate', 'join']) q[name] = () => q;
    q.whereIn = (_column, values) => { ids = values; return q; };
    q.modify = (fn) => { fn(q); return q; };
    q.update = async (patch) => { if (String(table).startsWith('notifications')) notificationUpdates.push(patch); return 1; };
    q.first = async () => null;
    q.select = async () => table === 'call_commitments as cc'
      ? [...new Map((await Promise.all(listOpenCommitments.mock.results.map((r) => r.value))).flat().map((r) => [r.id, r])).values()].filter((r) => ids.includes(r.id)) : [];
    return q;
  });
  // The one-hour follow-up pager is off unless a test turns it on.
  isEnabled.mockImplementation((gate) => gate !== 'followupSlaAlerts');
  NotificationService.notifyAdmin.mockResolvedValue({ id: 'n1' });
});

test('gated off → no-op, no query', async () => {
  isEnabled.mockReturnValue(false);
  expect(await runCallCommitmentsWatchdog({ now: NOW })).toEqual({ skipped: true, reason: 'gated_off' });
  expect(listOpenCommitments).not.toHaveBeenCalled();
});

test('one bell per overdue promise, keyed per commitment per ET day, linking to the Owed tab', async () => {
  listOpenCommitments.mockResolvedValue([
    row('a'),
    row('b', { due_at: null, kind: 'send_estimate', call_started_at: daysAgo(OVERDUE_IMPLICIT_DAYS + 2) }),
    row('c', { due_at: new Date(NOW.getTime() + 3600000).toISOString() }), // not due yet
    row('d', { customer_id: 'test-account' }), // demo account never rings
  ]);
  const result = await runCallCommitmentsWatchdog({ now: NOW });
  expect(result).toMatchObject({ scanned: 4, overdue: 2, alerted: 2, unannounced: 0 });
  const keys = NotificationService.notifyAdmin.mock.calls.map((c) => c[3].dedupeKey);
  expect(keys).toEqual(['call-commitment-overdue:a:2026-09-05', 'call-commitment-overdue:b:2026-09-05']);
  for (const call of NotificationService.notifyAdmin.mock.calls) {
    expect(call[3].bell).toBe(true);
    expect(call[3].link).toBe('/admin/communications#tab=owed');
    expect(call[2]).not.toContain('+15555550123'); // phones are masked in bell bodies
  }
});

test('a human-recorded promise reads as open since it was RECORDED, not since the older call (codex #3725 r18 P2)', async () => {
  listOpenCommitments.mockResolvedValue([
    row('h', { source: 'human', kind: 'send_report', due_at: null, call_started_at: daysAgo(40), created_at: daysAgo(OVERDUE_IMPLICIT_DAYS + 1) }),
  ]);
  const result = await runCallCommitmentsWatchdog({ now: NOW });
  expect(result).toMatchObject({ overdue: 1, alerted: 1 });
  const body = NotificationService.notifyAdmin.mock.calls[0][2];
  expect(body).toMatch(/open since Sep 1/);
  expect(body).not.toMatch(/Jul/);
});

  test('a burst past the threshold collapses into one aggregate bell keyed on the DAY (refreshed in place when the set moves, never re-minted per batch)', async () => {
  listOpenCommitments.mockResolvedValue(Array.from({ length: AGGREGATE_THRESHOLD + 2 }, (_, i) => row(`r${i}`)));
  const result = await runCallCommitmentsWatchdog({ now: NOW });
  expect(result).toMatchObject({ overdue: AGGREGATE_THRESHOLD + 2, alerted: 1, aggregate: true });
  expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
  const [, title, , opts] = NotificationService.notifyAdmin.mock.calls[0];
  expect(title).toMatch(/promises to callers are overdue/);
  expect(opts.dedupeKey).toBe('call-commitments-overdue:2026-09-05');
  expect(opts.refreshOnDedupe).toBe(true);
  expect(opts.metadata.overdue_count).toBe(AGGREGATE_THRESHOLD + 2);
  expect(opts.metadata.overdue_commitment_ids).toHaveLength(AGGREGATE_THRESHOLD + 2);
  // Multi-customer aggregate summaries never carry a Call button.
  expect(opts.metadata.buttons).toBeUndefined();
  // A standing backlog is a count on the Owed tab, not a bell (owner 2026-10-01):
  // the row is Activity-only, which the bell list, unread count and mark-all-read skip.
  expect(opts.metadata.feed).toBe('activity');
  // A second run the same day with one item settled keys the SAME row.
  NotificationService.notifyAdmin.mockClear();
  listOpenCommitments.mockResolvedValue(Array.from({ length: AGGREGATE_THRESHOLD + 1 }, (_, i) => row(`r${i}`)));
  await runCallCommitmentsWatchdog({ now: NOW });
  expect(NotificationService.notifyAdmin.mock.calls[0][3].dedupeKey).toBe('call-commitments-overdue:2026-09-05');
  expect(NotificationService.notifyAdmin.mock.calls[0][3].metadata.overdue_count).toBe(AGGREGATE_THRESHOLD + 1);
});

test('single-customer overdue callback promise attaches Call-only button (no close button, never on aggregate)', async () => {
  const CALL_UUID = '00000000-0000-4000-8000-0000000000d1';
  const CUST_UUID = '00000000-0000-4000-8000-0000000000d2';
  listOpenCommitments.mockResolvedValue([row('one', { call_log_id: CALL_UUID, customer_id: CUST_UUID })]);
  await runCallCommitmentsWatchdog({ now: NOW });
  expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
  expect(NotificationService.notifyAdmin.mock.calls[0][3].metadata.buttons).toEqual({
    kind: 'call_back',
    items: [expect.objectContaining({ id: 'call', label: 'Call', args: { callLogId: CALL_UUID } })],
  });
});

test('an individual overdue promise (at or under the threshold) still rings the bell', async () => {
  listOpenCommitments.mockResolvedValue(Array.from({ length: AGGREGATE_THRESHOLD }, (_, i) => row(`r${i}`)));
  await runCallCommitmentsWatchdog({ now: NOW });
  expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(AGGREGATE_THRESHOLD);
  for (const [, title, , opts] of NotificationService.notifyAdmin.mock.calls) {
    expect(title).toBe('A promise to a caller is overdue');
    expect(opts.bell).toBe(true);
    expect(opts.metadata.feed).toBeUndefined();
  }
});

test('a silenced or failed write is reported as unannounced, never as alerted', async () => {
  listOpenCommitments.mockResolvedValue([row('a')]);
  NotificationService.notifyAdmin.mockResolvedValue({ id: null, suppressed: true });
  expect(await runCallCommitmentsWatchdog({ now: NOW })).toMatchObject({ overdue: 1, alerted: 0, unannounced: 1 });
});

test('fulfillment is refreshed for every candidate call before paging; a promise a later record kept is re-listed away and never rings', async () => {
  listOpenCommitments
    .mockResolvedValueOnce([row('a'), row('b', { call_log_id: 'call-a' })])
    .mockResolvedValueOnce([row('b', { call_log_id: 'call-a' })]);
  refreshFulfillment.mockResolvedValueOnce({ fulfilled: 1 });
  const out = await runCallCommitmentsWatchdog({ now: NOW });
  expect(refreshFulfillment).toHaveBeenCalledTimes(1);
  expect(refreshFulfillment).toHaveBeenCalledWith(expect.anything(), 'call-a');
  expect(listOpenCommitments).toHaveBeenCalledTimes(2);
  expect(out).toMatchObject({ overdue: 1, alerted: 1 });
  expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
  expect(NotificationService.notifyAdmin.mock.calls[0][3].dedupeKey).toContain('call-commitment-overdue:b:');
});

test('the AI close pass runs after the fixed refresh; a promise it closed is re-listed away and never rings, and a pass that throws never fails the watchdog', async () => {
  listOpenCommitments
    .mockResolvedValueOnce([row('a'), row('b')])
    .mockResolvedValueOnce([row('b')]);
  runCallPromiseAiClose.mockResolvedValueOnce({ closed: 1 });
  const out = await runCallCommitmentsWatchdog({ now: NOW });
  expect(runCallPromiseAiClose).toHaveBeenCalledWith(expect.objectContaining({ now: NOW }));
  expect(refreshFulfillment.mock.invocationCallOrder[0]).toBeLessThan(runCallPromiseAiClose.mock.invocationCallOrder[0]);
  expect(listOpenCommitments).toHaveBeenCalledTimes(2);
  expect(out).toMatchObject({ overdue: 1, alerted: 1 });
  expect(NotificationService.notifyAdmin.mock.calls[0][3].dedupeKey).toContain('call-commitment-overdue:b:');
  jest.clearAllMocks();
  listOpenCommitments.mockResolvedValue([row('c')]);
  runCallPromiseAiClose.mockRejectedValueOnce(Object.assign(new Error('boom'), { code: 'X' }));
  NotificationService.notifyAdmin.mockResolvedValue({ id: 'n2' });
  expect(await runCallCommitmentsWatchdog({ now: NOW })).toMatchObject({ overdue: 1, alerted: 1 });
});

test('a call holding a promise the evidence close shut on a since-cancelled visit is refreshed too, so the promise can reopen and ring', async () => {
  listOpenCommitments
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([row('e', { call_log_id: 'call-evidence' })]);
  listLapsedEvidenceClosedCallIds.mockResolvedValueOnce(['call-evidence']);
  refreshFulfillment.mockResolvedValueOnce({ fulfilled: 0, reopened: 1 });
  const out = await runCallCommitmentsWatchdog({ now: NOW });
  expect(listLapsedEvidenceClosedCallIds).toHaveBeenCalledWith(expect.anything());
  expect(refreshFulfillment).toHaveBeenCalledWith(expect.anything(), 'call-evidence');
  expect(out).toMatchObject({ overdue: 1 });
});

test('a call holding a promise kept by a booking for its promised slot is refreshed too, and a promise that lapsed is re-listed and can ring (codex #5081 r5)', async () => {
  listOpenCommitments
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([row('k', { call_log_id: 'call-kept' })]);
  listSlotKeptCallIds.mockResolvedValueOnce(['call-kept']);
  refreshFulfillment.mockResolvedValueOnce({ fulfilled: 0, reopened: 1 });
  const out = await runCallCommitmentsWatchdog({ now: NOW });
  expect(listSlotKeptCallIds).toHaveBeenCalledWith(expect.anything());
  expect(refreshFulfillment).toHaveBeenCalledWith(expect.anything(), 'call-kept');
  expect(listOpenCommitments).toHaveBeenCalledTimes(2);
  expect(out).toMatchObject({ overdue: 1 });
});

test('a call whose fulfillment refresh FAILED is left out of the bell — its promise may already be kept — and reported as unverified', async () => {
  listOpenCommitments.mockResolvedValue([row('a'), row('b')]);
  refreshFulfillment.mockRejectedValueOnce(new Error('connection reset'));
  await expect(runCallCommitmentsWatchdog({ now: NOW })).rejects.toThrow('verification incomplete');
  expect(refreshFulfillment).toHaveBeenCalledTimes(2);
  expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
  expect(NotificationService.notifyAdmin.mock.calls[0][3].metadata.commitment_id).toBe('b');
});

test('a refresh whose lookups failed (failed > 0 in the summary) also leaves that call out of the bell', async () => {
  listOpenCommitments.mockResolvedValue([row('a'), row('b')]);
  refreshFulfillment.mockResolvedValueOnce({ checked: 1, fulfilled: 0, hinted: 0, cleared: 0, failed: 1 });
  await expect(runCallCommitmentsWatchdog({ now: NOW })).rejects.toThrow('verification incomplete');
  expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
  expect(NotificationService.notifyAdmin.mock.calls[0][3].metadata.commitment_id).toBe('b');
});

test('a promise the office settled after the snapshot was taken never rings: rows are re-checked as still open right before paging; the bells carry the tech-visible trigger key', async () => {
  listOpenCommitments.mockResolvedValue([row('a'), row('b')]);
  stillOpenIds.mockResolvedValueOnce(new Set(['b']));
  const out = await runCallCommitmentsWatchdog({ now: NOW });
  expect(stillOpenIds).toHaveBeenCalledWith(expect.anything(), ['a', 'b'], { now: NOW });
  expect(out).toMatchObject({ overdue: 1, alerted: 1 });
  expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
  expect(NotificationService.notifyAdmin.mock.calls[0][3].metadata).toMatchObject({ triggerKey: 'call_commitment_overdue', commitment_id: 'b' });
  expect(require('../services/notification-triggers').TRIGGER_REGISTRY.call_commitment_overdue.techVisible).toBe(true);
});

test('the scan walks every page: a full first page is followed by the next offset, and rows past page one still ring', async () => {
  const full = Array.from({ length: 200 }, (_, i) => row(`p1-${i}`, { due_at: null, call_started_at: daysAgo(0) })); // open, not overdue
  listOpenCommitments
    .mockResolvedValueOnce(full)
    .mockResolvedValueOnce([row('late')]); // page two: one overdue promise
  const out = await runCallCommitmentsWatchdog({ now: NOW });
  expect(listOpenCommitments).toHaveBeenCalledTimes(2);
  expect(listOpenCommitments.mock.calls[1][1]).toMatchObject({ offset: 200, limit: 200 });
  expect(out).toMatchObject({ scanned: 201, overdue: 1, alerted: 1 });
});

test('the cron treats a pool-exhausted skip as a failed daily run, not as the gate or a peer lease', () => {
  const fs = require('fs');
  const scheduler = fs.readFileSync(require.resolve('../services/scheduler'), 'utf8');
  const at = scheduler.indexOf('const result = await runCallCommitmentsWatchdog();');
  expect(at).toBeGreaterThan(-1);
  const site = scheduler.slice(at, at + 1200);
  expect(site).toContain("result.reason !== 'gated_off' && result.reason !== 'lease_held'");
  expect(site).toContain("recordJobEnd('call-commitments-watchdog', t0, new Error(`tick skipped: ${result.reason || 'no_connection'}`))");
  expect(site).toContain('throw new Error(');
});

test('nothing overdue → quiet', async () => {
  listOpenCommitments.mockResolvedValue([row('c', { due_at: new Date(NOW.getTime() + 3600000).toISOString() })]);
  expect(await runCallCommitmentsWatchdog({ now: NOW })).toEqual({ skipped: false, scanned: 1, overdue: 0, alerted: 0, unverified: 0 });
  expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
});

test('a system retire closes the reminder done, never with read_at alone (read is not done)', async () => {
  listOpenCommitments.mockResolvedValue([row('c', { due_at: new Date(NOW.getTime() + 3600000).toISOString() })]);
  await runCallCommitmentsWatchdog({ now: NOW });
  // The no-longer-overdue sweep and the emptied-aggregate retire both ran.
  expect(notificationUpdates.length).toBeGreaterThanOrEqual(2);
  for (const patch of notificationUpdates) {
    expect(patch).toMatchObject({ done_by: 'call-commitments-watchdog', done_at: NOW });
    expect(typeof patch.resolution).toBe('string');
  }
});

test('while the follow-up pager is live, a callback still on its 24-hour list is left to it — no overdue bell', async () => {
  // Promise at 2026-09-05 10:00 ET (14:00Z, ended then) → SLA due 11:00 ET,
  // inside the pager's window at NOW (11:00 ET). The legacy implicit
  // deadline (end of the call's ET day) is irrelevant while the pager owns it.
  listOpenCommitments.mockResolvedValue([row('owned', { due_at: null, source: 'ai', call_started_at: '2026-09-05T13:30:00Z', created_at: '2026-09-05T13:30:00Z' })]);
  isEnabled.mockReturnValue(true);
  const sla = require('../services/followup-sla-watcher');
  const spy = jest.spyOn(sla, 'slaOwnedIds').mockResolvedValue(new Set(['owned']));
  const healthy = jest.spyOn(sla, 'pagerHealthy').mockResolvedValue(true);
  const result = await runCallCommitmentsWatchdog({ now: NOW });
  expect(spy).toHaveBeenCalled();
  expect(result.overdue).toBe(0);
  expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  spy.mockRestore();
  healthy.mockRestore();
});

test('a pager that is not succeeding hands its promises straight back — the watchdog pages them', async () => {
  isEnabled.mockReturnValue(true);
  listOpenCommitments.mockResolvedValue([row('owned')]);
  const sla = require('../services/followup-sla-watcher');
  const spy = jest.spyOn(sla, 'slaOwnedIds').mockResolvedValue(new Set(['owned']));
  const healthy = jest.spyOn(sla, 'pagerHealthy').mockResolvedValue(false);
  const catchUp = jest.spyOn(sla, 'runFollowUpSlaWatcher').mockRejectedValue(new Error('pager down'));
  const result = await runCallCommitmentsWatchdog({ now: NOW });
  // One catch-up run was attempted first; it failed, so this watchdog covers.
  expect(catchUp).toHaveBeenCalledTimes(1);
  catchUp.mockRestore();
  expect(spy).not.toHaveBeenCalled();
  expect(result.overdue).toBe(1);
  spy.mockRestore();
  healthy.mockRestore();
});

test('a failing pager ownership check never fails the watchdog — it simply does not defer', async () => {
  isEnabled.mockReturnValue(true);
  listOpenCommitments.mockResolvedValue([row('owned')]);
  const sla = require('../services/followup-sla-watcher');
  const healthy = jest.spyOn(sla, 'pagerHealthy').mockRejectedValue(new Error('job_health unavailable'));
  const result = await runCallCommitmentsWatchdog({ now: NOW });
  expect(result.overdue).toBe(1);
  healthy.mockRestore();
});

test('a pager that has not run its latest tick (just switched on) gets a catch-up run, then the watchdog defers to it', async () => {
  isEnabled.mockReturnValue(true);
  listOpenCommitments.mockResolvedValue([row('owned')]);
  const sla = require('../services/followup-sla-watcher');
  const healthy = jest.spyOn(sla, 'pagerHealthy').mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const catchUp = jest.spyOn(sla, 'runFollowUpSlaWatcher').mockResolvedValue({ skipped: false });
  const owned = jest.spyOn(sla, 'slaOwnedIds').mockResolvedValue(new Set(['owned']));
  const result = await runCallCommitmentsWatchdog({ now: NOW });
  expect(catchUp).toHaveBeenCalledTimes(1);
  expect(result.overdue).toBe(0);
  expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  healthy.mockRestore(); catchUp.mockRestore(); owned.mockRestore();
});
