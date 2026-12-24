/** syncTermiteBonds: which completed visits start a termite bond, and from which day. It emails nobody. */
jest.mock('../models/db', () => {
  const fn = jest.fn();
  fn.schema = { hasTable: jest.fn(async () => true) };
  return fn;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const db = require('../models/db');
const logger = require('../services/logger');
const { syncTermiteBonds } = require('../services/lifecycle-email-sweeps');

function chainResolving(rows) {
  const q = {};
  ['where', 'whereNull', 'whereIn', 'leftJoin', 'join', 'select', 'orderBy'].forEach((m) => {
    q[m] = jest.fn(() => q);
  });
  q.first = jest.fn(async () => rows[0]);
  q.insert = jest.fn(async () => [1]);
  q.then = (resolve, reject) => Promise.resolve(rows).then(resolve, reject);
  return q;
}

beforeEach(() => {
  jest.clearAllMocks();
  db.schema.hasTable.mockResolvedValue(true);
});

describe('syncTermiteBonds — backfilled closeouts anchor the bond term to the service day (Codex P2, PR #2897 fix round 4)', () => {
  // The sync prefers actual_end_time/check_out_time/completed_at over
  // scheduled_date. Pre-fix, a backdated quiet closeout stamped those with
  // the CLOSEOUT wall clock, so a weeks-old visit started its bond term —
  // and scheduled its renewal notice — from the day the office caught up on
  // paperwork. The write side now backdates every kept end instant to the
  // service day (admin-dispatch backfillCompletionEndInstant) and leaves
  // the unknown-end shape with no end fields at all; both resolve to the
  // visit's real day here.
  function visitRow(overrides = {}) {
    return {
      id: 'svc-b1',
      customer_id: 'cust-b1',
      service_type: 'Termite Bond (Billed Quarterly | 1-Year Term)',
      completed_at: null,
      actual_end_time: null,
      check_out_time: null,
      scheduled_date: '2026-07-01',
      ...overrides,
    };
  }

  function armDb(visits, bondInsert) {
    db.mockImplementation((table) => {
      if (table === 'scheduled_services') return chainResolving(visits);
      if (table === 'termite_bonds') {
        const q = chainResolving([]);
        q.insert = bondInsert;
        return q;
      }
      throw new Error(`unexpected table ${table}`);
    });
    // The insert now rides a transaction that FOR-UPDATE re-reads the
    // visit's owner (Codex #3109 r27) AND its service identity (pre-push
    // P1 — a repoint between the candidate read and the lock must not mint
    // from stale identity) — serve those reads from the sweep's own rows,
    // preferring a lockedOverrides map keyed by visit id when the test
    // wants the locked state to DIFFER from the candidate read.
    db.transaction = jest.fn(async (fn) => {
      const trx = (table) => {
        if (table === 'scheduled_services') {
          return {
            where: jest.fn(({ id }) => ({
              forUpdate: jest.fn(() => ({
                first: jest.fn(async () => {
                  const row = visits.find((v) => v.id === id);
                  if (!row) return null;
                  const locked = { ...row, ...((armDb.lockedOverrides || {})[id] || {}) };
                  return {
                    customer_id: locked.customer_id,
                    service_id: locked.service_id || null,
                    service_type: locked.service_type,
                    service_key_snapshot: locked.service_key_snapshot || null,
                    // Candidate fixtures are completed rows by definition;
                    // an override can flip status to model an un-complete
                    // landing before the lock.
                    status: locked.status || 'completed',
                    completed_at: locked.completed_at ?? null,
                    actual_end_time: locked.actual_end_time ?? null,
                    check_out_time: locked.check_out_time ?? null,
                    scheduled_date: locked.scheduled_date ?? null,
                  };
                }),
              })),
            })),
          };
        }
        if (table === 'services') {
          return {
            where: jest.fn(({ id }) => ({
              first: jest.fn(async () => {
                const row = (armDb.catalogRows || []).find((r) => r.id === id);
                return row ? { service_key: row.service_key } : undefined;
              }),
            })),
          };
        }
        return db(table);
      };
      return fn(trx);
    });
  }
  beforeEach(() => { armDb.lockedOverrides = null; armDb.catalogRows = null; });

  test('kept backdated end stamp → started_at is the visit day, renewal a year out from IT', async () => {
    const bondInsert = jest.fn(async () => [1]);
    // Noon EDT on the service day — the instant the write-side rule stamps.
    armDb([visitRow({ actual_end_time: '2026-07-01T16:00:00.000Z' })], bondInsert);

    const result = await syncTermiteBonds();

    expect(result.inserted).toBe(1);
    expect(bondInsert).toHaveBeenCalledWith(expect.objectContaining({
      scheduled_service_id: 'svc-b1',
      term_years: 1,
      started_at: '2026-07-01',
      renews_at: '2027-07-01',
    }));
  });

  test('unknown-end backfill shape (all three end fields NULL) → scheduled_date verbatim, visit not lost', async () => {
    const bondInsert = jest.fn(async () => [1]);
    armDb([visitRow()], bondInsert);

    const result = await syncTermiteBonds();

    expect(result.inserted).toBe(1);
    expect(bondInsert).toHaveBeenCalledWith(expect.objectContaining({
      started_at: '2026-07-01',
      renews_at: '2027-07-01',
    }));
  });

  test('the pre-fix hazard, pinned: a wall-clock closeout stamp starts the term on the closeout day', async () => {
    // Documents WHY the write side backdates: this sync's preference order
    // is correct for live completions (evening finishes cross UTC days), so
    // the fix belongs on the stamps, not here.
    const bondInsert = jest.fn(async () => [1]);
    armDb([visitRow({ check_out_time: '2026-07-19T20:00:00.000Z' })], bondInsert);

    await syncTermiteBonds();

    expect(bondInsert).toHaveBeenCalledWith(expect.objectContaining({
      started_at: '2026-07-19',
      renews_at: '2027-07-19',
    }));
  });

  test('a repoint landing before the row lock vetoes the insert (identity re-derived under the lock)', async () => {
    // The candidate read saw a bond visit; by lock time an admin repointed
    // it to quarterly pest. The locked re-derivation must skip the insert
    // (pre-push P1) — the stale label alone must not mint a warranty.
    const bondInsert = jest.fn(async () => [1]);
    armDb([visitRow()], bondInsert);
    armDb.lockedOverrides = {
      'svc-b1': { service_key_snapshot: 'pest_general_quarterly', service_type: 'Quarterly Pest Control Service' },
    };

    const result = await syncTermiteBonds();

    expect(result.inserted).toBe(0);
    expect(bondInsert).not.toHaveBeenCalled();
  });

  test('an un-complete landing before the lock vetoes the insert', async () => {
    const bondInsert = jest.fn(async () => [1]);
    armDb([visitRow()], bondInsert);
    armDb.lockedOverrides = { 'svc-b1': { status: 'cancelled' } };

    const result = await syncTermiteBonds();

    expect(result.inserted).toBe(0);
    expect(bondInsert).not.toHaveBeenCalled();
  });

  test('a timing edit landing before the lock dates the bond from the LOCKED timestamps', async () => {
    const bondInsert = jest.fn(async () => [1]);
    armDb([visitRow({ actual_end_time: '2026-07-01T16:00:00.000Z' })], bondInsert);
    armDb.lockedOverrides = { 'svc-b1': { actual_end_time: '2026-07-10T16:00:00.000Z' } };

    const result = await syncTermiteBonds();

    expect(result.inserted).toBe(1);
    expect(bondInsert).toHaveBeenCalledWith(expect.objectContaining({
      started_at: '2026-07-10',
      renews_at: '2027-07-10',
    }));
  });

  test('the locked catalog link drives the inserted term when it disagrees with the candidate read', async () => {
    const bondInsert = jest.fn(async () => [1]);
    armDb([visitRow()], bondInsert);
    armDb.lockedOverrides = { 'svc-b1': { service_id: 'row-10yr' } };
    armDb.catalogRows = [{ id: 'row-10yr', service_key: 'termite_bond_10yr' }];

    const result = await syncTermiteBonds();

    expect(result.inserted).toBe(1);
    expect(bondInsert).toHaveBeenCalledWith(expect.objectContaining({
      term_years: 10,
      started_at: '2026-07-01',
      renews_at: '2036-07-01',
    }));
  });
});
