// resolveOpsDigest (fall-off rule, owner 2026-09-11): retires the admin
// ops_digest rows carrying the key (and source when given) that are not
// yet resolved — keyed off the resolved marker, not read_at, so a bell the
// owner already opened still clears. read_at and done_at are stamped only if null;
// metadata merged with resolved/resolvedAt/resolvedBy; nothing deleted. A
// In-process DB failures read as 0 so those senders retry next clean run;
// machine /resolve opts into throws so its HTTP response is retryable 503.

const mockDb = jest.fn();
mockDb.fn = { now: jest.fn(() => 'NOW()') };
mockDb.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
// transaction: a trx that is the same builder factory; its raw records the advisory lock
const mockTrxRaw = jest.fn(async () => undefined);
mockDb.transaction = jest.fn(async (fn) => {
  const trx = (table) => mockDb(table);
  trx.raw = (sql, bindings) => (/pg_advisory/.test(String(sql)) ? mockTrxRaw(sql, bindings) : { sql, bindings });
  return fn(trx);
});
jest.mock('../models/db', () => mockDb);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { resolveOpsDigest, readCleanWatermark, cleanWatermarkKey, CATEGORY } = require('../services/ops-digest');

function chain(updateResult) {
  const q = {};
  q.where = jest.fn((arg) => { if (typeof arg === 'function') arg(q); return q; });
  q.orWhere = jest.fn((arg) => { if (typeof arg === 'function') arg(q); return q; });
  q.whereNull = jest.fn(() => q);
  q.whereRaw = jest.fn(() => q);
  q.update = jest.fn(async () => updateResult);
  return q;
}

beforeEach(() => { mockDb.mockReset(); mockDb.raw.mockClear(); mockDb.transaction.mockClear(); mockTrxRaw.mockClear(); });

test('retires not-yet-resolved rows (read or unread) by opsKey + source and stamps resolved metadata', async () => {
  const q = chain(2);
  mockDb.mockReturnValue(q);
  const n = await resolveOpsDigest({ key: 'e22-schedule-integrity:overlaps', source: 'ops-crons', resolvedBy: 'ops-crons:3-clean-runs' });
  expect(n).toBe(2);
  expect(mockDb).toHaveBeenCalledWith('notifications');
  expect(q.where).toHaveBeenCalledWith({ recipient_type: 'admin', category: CATEGORY });
  // Never scoped to unread: an opened FIX/ACT must still clear.
  expect(q.whereNull).not.toHaveBeenCalled();
  expect(q.whereRaw).toHaveBeenCalledWith("COALESCE(metadata->>'resolved', '') <> 'true'");
  expect(q.whereRaw).toHaveBeenCalledWith("metadata->>'opsKey' = ?", ['e22-schedule-integrity:overlaps']);
  expect(q.whereRaw).toHaveBeenCalledWith("metadata->>'source' = ?", ['ops-crons']);
  const patch = q.update.mock.calls[0][0];
  // keepExisting: read_at / done_at / done_by / resolution are COALESCEd, so an owner's earlier read or done stands
  // and an unread row is read at the done instant. Selected by the resolved marker, never read_at or done_at.
  expect(patch.read_at.sql).toBe('COALESCE(read_at, ?::timestamptz)');
  expect(patch.done_at.sql).toBe('COALESCE(done_at, ?::timestamptz)');
  expect(patch.done_by).toBe('ops-crons:3-clean-runs'); // the latest closer: a person-done digest the check resolved is no longer reopenable
  expect(patch.read_at.bindings).toEqual(patch.done_at.bindings);
  // dedupeKey is removed so a recurrence inside the rolling window rings again.
  expect(patch.metadata.sql).toBe("(COALESCE(metadata, '{}'::jsonb) - 'dedupeKey') || ?::jsonb");
  const merged = JSON.parse(patch.metadata.bindings[0]);
  expect(merged).toMatchObject({ resolved: true, resolvedBy: 'ops-crons:3-clean-runs' });
  expect(typeof merged.resolvedAt).toBe('string');
});

test('source: null scopes to rows with NO source (the in-process senders)', async () => {
  const q = chain(1);
  mockDb.mockReturnValue(q);
  expect(await resolveOpsDigest({ key: 'lead-to-cash-invariants', source: null })).toBe(1);
  expect(q.whereRaw).toHaveBeenCalledWith("metadata->>'source' IS NULL");
  expect(q.whereRaw).not.toHaveBeenCalledWith("metadata->>'source' = ?", expect.anything());
});

test('dedupeKey scopes retirement to that exact dedupeKey instead of closing earlier days', async () => {
  const q = chain(1);
  mockDb.mockReturnValue(q);
  expect(await resolveOpsDigest({
    key: 'owner-alert:seo-rank-drops',
    dedupeKey: 'owner-alert:seo-rank-drops:2026-12-20',
    source: null,
    resolvedBy: 'seo-rank-drops',
    lockKey: 'owner-alert:seo-rank-drops:2026-12-20',
  })).toBe(1);
  expect(q.whereRaw).toHaveBeenCalledWith("metadata->>'opsKey' = ?", ['owner-alert:seo-rank-drops']);
  expect(q.whereRaw).toHaveBeenCalledWith("metadata->>'dedupeKey' = ?", ['owner-alert:seo-rank-drops:2026-12-20']);
  expect(mockTrxRaw).toHaveBeenCalledWith('SELECT pg_advisory_xact_lock(hashtext(?))', ['admin:owner-alert:seo-rank-drops:2026-12-20']);
});

test('no source filter when source is omitted; blank key is a no-op', async () => {
  const q = chain(1);
  mockDb.mockReturnValue(q);
  expect(await resolveOpsDigest({ key: 'k1' })).toBe(1);
  expect(q.whereRaw).toHaveBeenCalledTimes(2); // resolved marker + opsKey, no source clause
  expect(await resolveOpsDigest({ key: '   ' })).toBe(0);
  expect(await resolveOpsDigest({})).toBe(0);
});

test('a DB failure reads as 0, never throws', async () => {
  const q = chain(0);
  q.update = jest.fn(async () => { throw new Error('boom'); });
  mockDb.mockReturnValue(q);
  await expect(resolveOpsDigest({ key: 'k2', source: 'ops-crons' })).resolves.toBe(0);
});

test('lockKey: the retire runs in a transaction under the same advisory lock notifyAdmin dedupe takes', async () => {
  const q = chain(1);
  mockDb.mockReturnValue(q);
  const n = await resolveOpsDigest({ key: 'e22:overlaps', source: 'ops-crons', lockKey: 'ops-crons:e22:overlaps' });
  expect(n).toBe(1);
  expect(mockDb.transaction).toHaveBeenCalledTimes(1);
  expect(mockTrxRaw).toHaveBeenCalledWith('SELECT pg_advisory_xact_lock(hashtext(?))', ['admin:ops-crons:e22:overlaps']);
  expect(q.update).toHaveBeenCalledTimes(1);
});

test('no lockKey: no transaction, no lock', async () => {
  const q = chain(1);
  mockDb.mockReturnValue(q);
  await resolveOpsDigest({ key: 'k' });
  expect(mockDb.transaction).not.toHaveBeenCalled();
  expect(mockTrxRaw).not.toHaveBeenCalled();
});

test('notAfter: only rows observed before the clean run retire (metadata.observedAt, else created_at)', async () => {
  const q = chain(1);
  mockDb.mockReturnValue(q);
  await resolveOpsDigest({ key: 'k', source: 'ops-crons', notAfter: '2026-09-11T11:10:00.000Z' });
  // Event time wins over insertion time: a 10:00 failure ingested at 10:20
  // must clear under a delayed 10:10 clean run. Legacy rows use created_at.
  // Strictly before: a row the same run posted carries the same runStartedAt
  // as that run's resolve and must survive it (b07 draft invoices, 10-23).
  expect(q.whereRaw).toHaveBeenCalledWith("COALESCE(NULLIF(metadata->>'observedAt', '')::timestamptz, created_at) < ?::timestamptz", ['2026-09-11T11:10:00.000Z']);
  expect(q.whereRaw.mock.calls.map((c) => c[0]).join('\n')).not.toContain('<= ?::timestamptz');
});

test('alsoRetire: digest and opened/unread companion bells retire atomically within the same source scope', async () => {
  const main = chain(1); const companion = chain(2);
  mockDb.mockReturnValueOnce(main).mockReturnValueOnce(companion);
  const n = await resolveOpsDigest({ key: 'call-extraction-eval', source: null, alsoRetire: { category: 'eval_regression', field: 'evalKey' } });
  expect(n).toBe(1);
  expect(companion.where).toHaveBeenCalledWith({ recipient_type: 'admin', category: 'eval_regression' });
  expect(mockDb.transaction).toHaveBeenCalledTimes(1);
  expect(companion.whereNull).not.toHaveBeenCalled();
  expect(companion.whereRaw).toHaveBeenCalledWith("metadata->>'source' IS NULL");
  expect(companion.whereRaw).toHaveBeenCalledWith("COALESCE(metadata->>'resolved', '') <> 'true'");
  expect(companion.whereRaw).toHaveBeenCalledWith('metadata->>? = ?', ['evalKey', 'call-extraction-eval']);
  expect(companion.update).toHaveBeenCalledTimes(1);
  expect(companion.update.mock.calls[0][0].read_at.sql).toBe('COALESCE(read_at, ?::timestamptz)');
  expect(companion.update.mock.calls[0][0].done_at.sql).toBe('COALESCE(done_at, ?::timestamptz)');
  expect(companion.update.mock.calls[0][0].metadata.sql).toContain("- 'dedupeKey'");
});

test('legacy companion selection uses its specific title namespace only when its stable metadata key is absent', async () => {
  const main = chain(1); const companion = chain(1);
  mockDb.mockReturnValueOnce(main).mockReturnValueOnce(companion);
  await resolveOpsDigest({ key: 'gbp-sync-health', source: null,
    alsoRetire: { category: 'review', field: 'opsKey', legacyTitlePrefix: 'Review sync health escalation [' } });
  expect(companion.whereRaw).toHaveBeenCalledWith('metadata->>? = ?', ['opsKey', 'gbp-sync-health']);
  expect(companion.whereRaw).toHaveBeenCalledWith('metadata->>? IS NULL', ['opsKey']);
  expect(companion.where).toHaveBeenCalledWith('title', 'like', 'Review sync health escalation [%');
  expect(companion.whereRaw).toHaveBeenCalledWith("metadata->>'source' IS NULL");
});

test('companion failure rolls back digest retirement and preserves both rows for a healthy retry', async () => {
  const rows = { digestResolved: false, companionResolved: false };
  let failCompanion = true;
  const atomicTransaction = async (callback) => {
    const staged = { ...rows };
    const trx = (table) => {
      expect(table).toBe('notifications');
      const q = chain(1);
      q.where.mockImplementation((arg) => {
        if (typeof arg === 'function') arg(q);
        if (arg?.category) q.category = arg.category;
        return q;
      });
      q.update.mockImplementation(async () => {
        if (q.category === CATEGORY) staged.digestResolved = true;
        else {
          if (failCompanion) throw new Error('companion update unavailable');
          staged.companionResolved = true;
        }
        return 1;
      });
      return q;
    };
    trx.raw = mockDb.raw;
    const result = await callback(trx);
    Object.assign(rows, staged);
    return result;
  };
  mockDb.transaction.mockImplementationOnce(atomicTransaction);
  const args = { key: 'gbp-sync-health', source: null, alsoRetire: { category: 'review', field: 'opsKey' } };
  expect(await resolveOpsDigest(args)).toBe(0);
  expect(rows).toEqual({ digestResolved: false, companionResolved: false });
  failCompanion = false;
  mockDb.transaction.mockImplementationOnce(atomicTransaction);
  expect(await resolveOpsDigest(args)).toBe(1);
  expect(rows).toEqual({ digestResolved: true, companionResolved: true });
});

test('a clean run writes its durable per-key watermark even when no bell row stood', async () => {
  const notifications = chain(0);
  const settings = { where: jest.fn(() => settings), first: jest.fn(async () => null) };
  settings.insert = jest.fn(() => settings);
  settings.onConflict = jest.fn(() => settings);
  settings.merge = jest.fn(async () => 1);
  mockDb.mockImplementation((table) => table === 'system_settings' ? settings : notifications);
  const key = 'ops-crons:e22:overlaps';
  const n = await resolveOpsDigest({ key: 'e22:overlaps', source: 'ops-crons', lockKey: key, notAfter: '2026-09-11T12:00:00Z', throwOnError: true });
  expect(n).toBe(0);
  expect(mockTrxRaw).toHaveBeenCalledWith('SELECT pg_advisory_xact_lock(hashtext(?))', [`admin:${key}`]);
  expect(settings.insert).toHaveBeenCalledWith({ key: cleanWatermarkKey(key), value: '2026-09-11T12:00:00.000Z', category: CATEGORY });
  expect(cleanWatermarkKey(key).length).toBeLessThanOrEqual(100);
  expect(settings.onConflict).toHaveBeenCalledWith('key');
  expect(settings.merge).toHaveBeenCalledWith({ value: '2026-09-11T12:00:00.000Z', updated_at: expect.any(Date) });
});

test('the clean watermark is monotonic and a corrupt setting fails closed', async () => {
  const settings = { where: jest.fn(() => settings), first: jest.fn(async () => ({ value: '2026-09-11T14:00:00Z' })) };
  settings.insert = jest.fn(() => settings);
  settings.onConflict = jest.fn(() => settings);
  settings.merge = jest.fn(async () => 1);
  mockDb.mockImplementation((table) => table === 'system_settings' ? settings : chain(0));
  expect(await resolveOpsDigest({ key: 'k', lockKey: 'ops-crons:k', notAfter: '2026-09-11T12:00:00Z', throwOnError: true })).toBe(0);
  expect(settings.insert).not.toHaveBeenCalled();
  settings.first.mockResolvedValueOnce({ value: 'bad-timestamp' });
  await expect(readCleanWatermark(mockDb, 'ops-crons:k')).rejects.toThrow(/invalid ops digest clean watermark/);
  settings.first.mockResolvedValueOnce({ value: null });
  await expect(readCleanWatermark(mockDb, 'ops-crons:k')).rejects.toThrow(/invalid ops digest clean watermark/);
});

test('machine clean fails rather than acknowledging zero when the watermark write fails', async () => {
  const settings = { where: jest.fn(() => settings), first: jest.fn(async () => null) };
  settings.insert = jest.fn(() => settings);
  settings.onConflict = jest.fn(() => settings);
  settings.merge = jest.fn(async () => { throw new Error('settings unavailable'); });
  mockDb.mockImplementation((table) => table === 'system_settings' ? settings : chain(0));
  await expect(resolveOpsDigest({ key: 'k', lockKey: 'ops-crons:k', notAfter: '2026-09-11T12:00:00Z', throwOnError: true }))
    .rejects.toThrow('settings unavailable');
});
