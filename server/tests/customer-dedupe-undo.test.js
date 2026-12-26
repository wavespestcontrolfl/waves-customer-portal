/**
 * customer-dedupe queue resolvers — red-pair auto-dismiss sweep, the
 * journal's row-precise repointed_ids record, and the journal-backed
 * merge revert (guards + happy path).
 */
jest.mock('../models/db', () => {
  const fn = jest.fn();
  fn.transaction = jest.fn();
  return fn;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn(async () => null) }));
// Pass-through auth so the /merges revertible flag can be pinned end-to-end.
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => next(),
  requireAdmin: (req, res, next) => next(),
}));

const db = require('../models/db');
const { notifyAdmin } = require('../services/notification-service');
const dedupe = require('../services/customer-dedupe');
const { resetFkCache } = dedupe._test;

// Same chainable knex stub as customer-dedupe.test.js.
function makeChain(table, route) {
  const q = { _table: table, _calls: [] };
  const methods = [
    'where', 'whereIn', 'orWhereIn', 'whereRaw', 'whereNull', 'whereNotNull', 'whereNotIn', 'whereNot', 'select', 'groupBy',
    'orderBy', 'forUpdate', 'forShare', 'update', 'insert', 'del', 'count', 'sum', 'max', 'onConflict',
    'ignore', 'returning', 'first', 'increment', 'decrement', 'limit', 'leftJoin',
  ];
  for (const m of methods) {
    q[m] = jest.fn((...args) => { q._calls.push([m, args]); return q; });
  }
  q.called = (m) => q._calls.some(([name]) => name === m);
  q.args = (m) => q._calls.find(([name]) => name === m)?.[1];
  q.then = (resolve, reject) => Promise.resolve().then(() => {
    // Dial-defer probe (gh-r11): routers here predate collection_cases and
    // default unknown tables to [] (truthy), which would false-fire the
    // undo's in-flight-call defer. .first() must resolve a row or null —
    // serve it centrally; the defer pin plants a row via DIALING_CASE.
    if (table === 'collection_cases') return q.called('first') ? DIALING_CASE : [];
    // Post-merge activity probes (gh-r14) — same truthy-[] trap.
    if (table === 'collections_contact_ledger') return q.called('first') ? LEDGER_ACTIVITY : [];
    if (table === 'call_log' && q.called('first') && q.args('where')?.[0]?.source === 'collections_voice') {
      return CALL_ACTIVITY;
    }
    return route(q);
  }).then(resolve, reject);
  return q;
}

let DIALING_CASE = null;
let LEDGER_ACTIVITY = null;
let CALL_ACTIVITY = null;
afterEach(() => { DIALING_CASE = null; LEDGER_ACTIVITY = null; CALL_ACTIVITY = null; });

function installDb(router) {
  db.mockImplementation((table) => makeChain(table, (q) => router(table, q)));
}

beforeEach(() => {
  jest.clearAllMocks();
  resetFkCache();
});

// ---------------------------------------------------------------------------
// Red-pair auto-dismiss sweep
// ---------------------------------------------------------------------------

describe('runRedPairAutoDismissSweep', () => {
  // Clearly synthetic identities only — never real customer names, phones,
  // or addresses in fixtures.
  const personA = {
    id: 'aaaaaaaa-0000-0000-0000-000000000001',
    first_name: 'Pat', last_name: 'Sampleone', phone: '+15550000001',
    address_line1: '11 Sample Way', zip: '00001',
    pipeline_stage: 'active_customer', created_at: '2026-07-08',
    stripe_customer_id: 'cus_test_a',
  };
  const personB = {
    id: 'aaaaaaaa-0000-0000-0000-000000000003',
    first_name: 'Quinn', last_name: 'Sampletwo', phone: '+15550000001',
    address_line1: '22 Example Ave', zip: '00002',
    pipeline_stage: 'active_customer', created_at: '2026-07-01',
  };
  const shell = {
    id: 'aaaaaaaa-0000-0000-0000-000000000002',
    first_name: 'Pat', last_name: null, phone: '5550000001',
    address_line1: null, zip: null,
    pipeline_stage: 'new_lead', created_at: '2026-07-09',
  };

  function install({ customers, lockedCustomers = null, dismissalsError = false }) {
    const inserted = [];
    const router = (table, q) => {
      if (table === 'customers') {
        // The FOR UPDATE re-read at write time can see different rows than
        // the detection read (that gap is the race the sweep must survive).
        if (q.called('forUpdate')) return lockedCustomers || customers;
        return customers;
      }
      if (table === 'customer_duplicate_dismissals') {
        if (q.called('insert')) {
          inserted.push({ row: q.args('insert')[0], onConflict: q.called('onConflict'), ignored: q.called('ignore') });
          return 1;
        }
        if (dismissalsError) throw new Error('relation is unreadable');
        return [];
      }
      return [];
    };
    installDb(router);
    db.transaction.mockImplementation(async (fn) => {
      const trx = jest.fn((table) => makeChain(table, (q) => router(table, q)));
      trx.fn = { now: () => 'NOW' };
      trx.raw = jest.fn(async () => ({ rows: [] }));
      return fn(trx);
    });
    return inserted;
  }

  it('dismisses only red pairs, attributed auto:red-tier, via the idempotent upsert', async () => {
    // personA+personB = red (different last names, different addresses on a
    // shared phone); the shell pair is yellow (identity conflict) and must
    // NOT be dismissed.
    const inserted = install({ customers: [personA, personB, shell] });
    const result = await dedupe.runRedPairAutoDismissSweep();
    expect(result.dismissed).toHaveLength(1);
    expect(inserted).toHaveLength(1);
    const [a, b] = [personA.id, personB.id].sort();
    expect(inserted[0].row.customer_id_a).toBe(a);
    expect(inserted[0].row.customer_id_b).toBe(b);
    expect(inserted[0].row.created_by).toBe('auto:red-tier');
    expect(inserted[0].row.reason).toMatch(/red tier/);
    // Idempotency rides on the ordered-pair unique constraint.
    expect(inserted[0].onConflict).toBe(true);
    expect(inserted[0].ignored).toBe(true);
    // ONE digest bell for the sweep.
    expect(notifyAdmin).toHaveBeenCalledTimes(1);
    expect(notifyAdmin.mock.calls[0][0]).toBe('customer');
    expect(notifyAdmin.mock.calls[0][3].link).toBe('/admin/customers/duplicates');
  });

  it('stays silent when there is nothing red', async () => {
    const inserted = install({ customers: [personA, shell] });
    const result = await dedupe.runRedPairAutoDismissSweep();
    expect(result.dismissed).toHaveLength(0);
    expect(inserted).toHaveLength(0);
    expect(notifyAdmin).not.toHaveBeenCalled();
  });

  it('aborts fail-closed when the dismissals table is unreadable', async () => {
    const inserted = install({ customers: [personA, personB], dismissalsError: true });
    const result = await dedupe.runRedPairAutoDismissSweep();
    expect(result.aborted).toBe('dismissals_unreadable');
    expect(inserted).toHaveLength(0);
    expect(notifyAdmin).not.toHaveBeenCalled();
  });

  it('skips the permanent dismissal when the pair is no longer red at write time (races an admin edit)', async () => {
    // Detection classifies red from an earlier read; before the write lands,
    // an admin fixes the last name — the FOR UPDATE re-read sees compatible
    // names, so the red predicate no longer holds and NO dismissal may land.
    const inserted = install({
      customers: [personA, personB],
      lockedCustomers: [personA, { ...personB, last_name: 'Sampleone' }],
    });
    const result = await dedupe.runRedPairAutoDismissSweep();
    expect(result.dismissed).toHaveLength(0);
    expect(result.skippedStale).toBe(1);
    expect(inserted).toHaveLength(0);
    // Nothing dismissed → no digest bell.
    expect(notifyAdmin).not.toHaveBeenCalled();
  });

  it('skips when a locked row was retired between detection and the write', async () => {
    const inserted = install({
      customers: [personA, personB],
      lockedCustomers: [personA, { ...personB, deleted_at: '2026-07-31T00:00:00Z' }],
    });
    const result = await dedupe.runRedPairAutoDismissSweep();
    expect(result.dismissed).toHaveLength(0);
    expect(result.skippedStale).toBe(1);
    expect(inserted).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// executeMerge — repointed_ids journal record
// ---------------------------------------------------------------------------

describe('executeMerge repointed_ids journal record', () => {
  const WINNER = 'bbbbbbbb-0000-0000-0000-000000000001';
  const LOSER = 'bbbbbbbb-0000-0000-0000-000000000002';

  it('journals per-row ids for plain repoints and count-only when ids are unreliable', async () => {
    const winner = { id: WINNER, first_name: 'Winner', last_name: 'Testcase', phone: '+15550000001' };
    const loser = { id: LOSER, first_name: 'Winner', last_name: null, phone: '5550000001' };
    const state = { journal: null };
    const route = (table, q) => {
      if (table === 'customers') {
        if (q.called('forUpdate')) return [winner, loser];
        if (q.called('update')) return 1;
        return [];
      }
      if (table === 'customer_merge_journal') {
        state.journal = q.args('insert')[0];
        return [{ id: 'j1' }];
      }
      if (table === 'leads') {
        if (q.called('update')) return 2;
        if (q.called('select')) return [{ id: 'lead-1' }, { id: 'lead-2' }];
      }
      if (table === 'call_log') {
        // The update moves a row the id-select did not see — the record must
        // degrade to count-only, never a wrong id list.
        if (q.called('update')) return 3;
        if (q.called('select')) return [{ id: 'call-1' }];
      }
      if (table === 'notifications') {
        if (q.called('update')) return 1;
        if (q.called('select')) return [{ id: 'note-1' }];
      }
      // .first() lookups must resolve a row or null, never [].
      if (q.called('first')) return null;
      if (q.called('update')) return 0;
      return [];
    };
    const trx = jest.fn((table) => makeChain(table, (q) => route(table, q)));
    trx.raw = jest.fn(async () => ({
      rows: [
        { table_name: 'leads', column_name: 'customer_id' },
        { table_name: 'call_log', column_name: 'customer_id' },
      ],
    }));
    trx.transaction = jest.fn(async (fn) => fn(trx));
    trx.fn = { now: () => 'NOW()' };
    db.transaction.mockImplementation(async (fn) => fn(trx));

    await dedupe.executeMerge({ winnerId: WINNER, loserId: LOSER, performedBy: 'test' });

    const recorded = JSON.parse(state.journal.repointed_ids);
    expect(recorded.version).toBe(1);
    expect(recorded.tables['leads.customer_id']).toEqual(['lead-1', 'lead-2']);
    expect(recorded.tables['call_log.customer_id']).toEqual({ count: 3 });
    // Polymorphic pointers record ids too.
    expect(recorded.tables['notifications.recipient_id']).toEqual(['note-1']);
    expect(recorded.stripe_transferred_id).toBe(null);
    expect(recorded.stripe_derived_from).toBe(null);
    // No payment methods, no collisions — clean revertible record.
    expect(recorded.payment_method_flags).toEqual({});
    expect(recorded.collision_handlers).toEqual([]);
    // Autopay untouched and nothing deliberately nulled on the winner.
    expect(recorded.winner_autopay_before).toBe(null);
    expect(recorded.winner_prior_values).toEqual({});
    // No winner cards pre-merge — empty exemption list, still journaled.
    expect(recorded.winner_premerge_pm_ids).toEqual([]);
    // No notes folded — no note-append record.
    expect(recorded.winner_note_appends).toBe(null);
  });

  it("journals the winner's PRE-FOLD notes with the applied concatenation when the merge appends loser notes", async () => {
    const winner = {
      id: WINNER, first_name: 'Winner', last_name: 'Testcase', phone: '+15550000001',
      crm_notes: 'Winner note', technician_notes: null,
    };
    const loser = {
      id: LOSER, first_name: 'Winner', last_name: null, phone: '5550000001',
      crm_notes: 'Loser note', technician_notes: 'Gate code 0000',
    };
    const state = { journal: null };
    const route = (table, q) => {
      if (table === 'customers') {
        if (q.called('forUpdate')) return [winner, loser];
        if (q.called('update')) return 1;
        return [];
      }
      if (table === 'customer_merge_journal') {
        state.journal = q.args('insert')[0];
        return [{ id: 'j1' }];
      }
      if (q.called('first')) return null;
      if (q.called('update')) return 0;
      return [];
    };
    const trx = jest.fn((table) => makeChain(table, (q) => route(table, q)));
    trx.raw = jest.fn(async () => ({ rows: [] }));
    trx.transaction = jest.fn(async (fn) => fn(trx));
    trx.fn = { now: () => 'NOW()' };
    db.transaction.mockImplementation(async (fn) => fn(trx));

    await dedupe.executeMerge({ winnerId: WINNER, loserId: LOSER, performedBy: 'test' });

    const recorded = JSON.parse(state.journal.repointed_ids);
    const expectedCrm = `Winner note\n\n[From merged duplicate ${LOSER.slice(0, 8)}]: Loser note`;
    expect(recorded.winner_note_appends).toEqual({
      before: { crm_notes: 'Winner note', technician_notes: null },
      applied: { crm_notes: expectedCrm, technician_notes: 'Gate code 0000' },
    });
  });

  it("journals the winner's ORIGINAL autopay state and the consent stamps the merge deliberately nulled", async () => {
    const winner = {
      id: WINNER, first_name: 'Winner', last_name: 'Testcase', phone: '+15550000001',
      autopay_enabled: true, autopay_paused_until: null,
      // Slot 1 partially filled (name only) — the winner HAS contacts, so a
      // loser phone joining the list invalidates the winner's stamp.
      service_contact_name: 'Owner Sample', service_contact_phone: null,
      service_contact_email: null, service_contact_role: null,
      service_contact2_name: null, service_contact2_phone: null,
      service_contact2_email: null, service_contact2_role: null,
      service_contacts_consent_at: '2026-06-01T00:00:00.000Z',
      service_contacts_consent_source: 'portal_form',
      service_contacts_consent_text_version: 'v2',
    };
    const loser = {
      id: LOSER, first_name: 'Winner', last_name: null, phone: '5550000001',
      autopay_enabled: false,
      service_contact2_name: 'Tenant Sample', service_contact2_phone: '+15550000042',
    };
    const state = { journal: null };
    const route = (table, q) => {
      if (table === 'customers') {
        if (q.called('forUpdate')) return [winner, loser];
        if (q.called('update')) return 1;
        return [];
      }
      if (table === 'customer_merge_journal') {
        state.journal = q.args('insert')[0];
        return [{ id: 'j1' }];
      }
      if (table === 'autopay_log' && q.called('first')) return { id: 'log-1' }; // the loser really turned it off
      if (q.called('first')) return null;
      if (q.called('update')) return 0;
      return [];
    };
    const trx = jest.fn((table) => makeChain(table, (q) => route(table, q)));
    trx.raw = jest.fn(async () => ({ rows: [] }));
    trx.transaction = jest.fn(async (fn) => fn(trx));
    trx.fn = { now: () => 'NOW()' };
    db.transaction.mockImplementation(async (fn) => fn(trx));

    const result = await dedupe.executeMerge({ winnerId: WINNER, loserId: LOSER, performedBy: 'test' });

    const recorded = JSON.parse(state.journal.repointed_ids);
    // The most-restrictive block applied the loser's opt-out DIRECTLY (not a
    // backfill) — the journal keeps the winner's pre-merge values for the
    // exact columns it overwrote so the undo can put them back.
    expect(recorded.winner_autopay_before).toEqual({
      before: { autopay_enabled: true },
      applied: { autopay_enabled: false },
    });
    // The merge cleared the winner's consent stamps (mixed contact list);
    // winner_backfills records the APPLIED nulls, winner_prior_values the
    // originals the undo restores.
    const backfills = JSON.parse(state.journal.winner_backfills);
    expect(backfills.service_contacts_consent_at).toBe(null);
    expect(recorded.winner_prior_values).toEqual({
      service_contacts_consent_at: '2026-06-01T00:00:00.000Z',
      service_contacts_consent_source: 'portal_form',
      service_contacts_consent_text_version: 'v2',
    });
    expect(result.backfills.service_contact2_phone).toBe('+15550000042');
  });

  it("journals the winner's partial address values the whole-tuple backfill overwrites", async () => {
    const winner = {
      id: WINNER, first_name: 'Winner', last_name: 'Testcase', phone: '+15550000001',
      // No street, but a stale partial address the tuple REPLACES.
      address_line1: null, address_line2: null, city: 'Sarasota', state: 'FL', zip: '34236',
    };
    const loser = {
      id: LOSER, first_name: 'Winner', last_name: null, phone: '5550000001',
      address_line1: '100 Sample St', address_line2: 'Apt 2', city: 'Bradenton', state: 'FL', zip: '34205',
    };
    const state = { journal: null };
    const route = (table, q) => {
      if (table === 'customers') {
        if (q.called('forUpdate')) return [winner, loser];
        if (q.called('update')) return 1;
        return [];
      }
      if (table === 'customer_merge_journal') {
        state.journal = q.args('insert')[0];
        return [{ id: 'j1' }];
      }
      if (q.called('first')) return null;
      if (q.called('update')) return 0;
      return [];
    };
    const trx = jest.fn((table) => makeChain(table, (q) => route(table, q)));
    trx.raw = jest.fn(async () => ({ rows: [] }));
    trx.transaction = jest.fn(async (fn) => fn(trx));
    trx.fn = { now: () => 'NOW()' };
    db.transaction.mockImplementation(async (fn) => fn(trx));

    const result = await dedupe.executeMerge({ winnerId: WINNER, loserId: LOSER, performedBy: 'test' });

    // The tuple still replaces wholesale (no mixed addresses)...
    expect(result.backfills).toMatchObject({
      address_line1: '100 Sample St', address_line2: 'Apt 2', city: 'Bradenton', state: 'FL', zip: '34205',
    });
    // ...and the winner's overwritten NON-EMPTY priors are journaled so the
    // undo can restore them (empty priors need no record — the generic
    // backfill-clear vacates those to null).
    const recorded = JSON.parse(state.journal.repointed_ids);
    expect(recorded.winner_prior_values).toEqual({
      city: 'Sarasota', state: 'FL', zip: '34236',
    });
  });

  it('journals the self-referral the merge deliberately cleared (winner was referred BY the loser)', async () => {
    const winner = {
      id: WINNER, first_name: 'Winner', last_name: 'Testcase', phone: '+15550000001',
      referred_by_customer_id: LOSER, // the loser referred the winner pre-merge
    };
    const loser = { id: LOSER, first_name: 'Winner', last_name: null, phone: '5550000001' };
    const state = { journal: null };
    const route = (table, q) => {
      if (table === 'customers') {
        if (q.called('forUpdate')) return [winner, loser];
        if (q.called('update')) {
          const where = q.args('where')?.[0];
          // The self-referral clear: the FK sweep moved the pointer
          // loser→winner, so this row now matches and is nulled.
          if (where && where.referred_by_customer_id === WINNER) return 1;
          return 1;
        }
        return [];
      }
      if (table === 'customer_merge_journal') {
        state.journal = q.args('insert')[0];
        return [{ id: 'j1' }];
      }
      if (q.called('first')) return null;
      if (q.called('update')) return 0;
      return [];
    };
    const trx = jest.fn((table) => makeChain(table, (q) => route(table, q)));
    trx.raw = jest.fn(async () => ({ rows: [] }));
    trx.transaction = jest.fn(async (fn) => fn(trx));
    trx.fn = { now: () => 'NOW()' };
    db.transaction.mockImplementation(async (fn) => fn(trx));

    await dedupe.executeMerge({ winnerId: WINNER, loserId: LOSER, performedBy: 'test' });

    const recorded = JSON.parse(state.journal.repointed_ids);
    // Without this the undo finds no row matching referred_by = winner,
    // reads drift, and the winner's referral stays permanently null.
    expect(recorded.winner_prior_values.referred_by_customer_id).toBe(LOSER);
  });

  it('journals WHICH side supplied a derived Stripe profile (stripe_derived_from)', async () => {
    const winner = { id: WINNER, first_name: 'Winner', last_name: 'Testcase', phone: '+15550000001', stripe_customer_id: null };
    const loser = { id: LOSER, first_name: 'Winner', last_name: null, phone: '5550000001', stripe_customer_id: null };
    const state = { journal: null };
    const route = (table, q) => {
      if (table === 'customers') {
        if (q.called('forUpdate')) return [winner, loser];
        if (q.called('update')) return 1;
        return [];
      }
      if (table === 'customer_merge_journal') {
        state.journal = q.args('insert')[0];
        return [{ id: 'j1' }];
      }
      if (table === 'payment_methods') {
        if (q.called('first')) return null;
        if (q.called('select')) {
          const sel = q.args('select');
          if (sel[0] === 'stripe_customer_id') {
            // Only the LOSER's cards identify the profile.
            return q.args('where')[0].customer_id === LOSER
              ? [{ stripe_customer_id: 'cus_derived' }]
              : [];
          }
          return [];
        }
        if (q.called('update')) return 0;
      }
      if (q.called('first')) return null;
      if (q.called('update')) return 0;
      return [];
    };
    const trx = jest.fn((table) => makeChain(table, (q) => route(table, q)));
    trx.raw = jest.fn(async () => ({ rows: [] }));
    trx.transaction = jest.fn(async (fn) => fn(trx));
    trx.fn = { now: () => 'NOW()' };
    db.transaction.mockImplementation(async (fn) => fn(trx));

    const result = await dedupe.executeMerge({ winnerId: WINNER, loserId: LOSER, performedBy: 'test' });

    expect(result.backfills.stripe_customer_id).toBe('cus_derived');
    const recorded = JSON.parse(state.journal.repointed_ids);
    expect(recorded.stripe_transferred_id).toBe('cus_derived');
    // Loser cards alone identified it — the undo may restore it to the
    // split-out customer. Winner/both attributions make the undo refuse
    // when cards return on the profile.
    expect(recorded.stripe_derived_from).toBe('loser');
  });

  it('journals customer_refresh_tokens repoints BY JTI (PK override — no id column on that table)', async () => {
    const winner = { id: WINNER, first_name: 'Winner', last_name: 'Testcase', phone: '+15550000001' };
    const loser = { id: LOSER, first_name: 'Winner', last_name: null, phone: '5550000001' };
    const state = { journal: null };
    const route = (table, q) => {
      if (table === 'customers') {
        if (q.called('forUpdate')) return [winner, loser];
        if (q.called('update')) return 1;
        return [];
      }
      if (table === 'customer_merge_journal') {
        state.journal = q.args('insert')[0];
        return [{ id: 'j1' }];
      }
      if (table === 'customer_refresh_tokens') {
        if (q.called('update')) return 2;
        if (q.called('select')) return [{ jti: 'tok-1' }, { jti: 'tok-2' }];
      }
      if (q.called('first')) return null;
      if (q.called('update')) return 0;
      return [];
    };
    const trx = jest.fn((table) => makeChain(table, (q) => route(table, q)));
    trx.raw = jest.fn(async () => ({
      rows: [{ table_name: 'customer_refresh_tokens', column_name: 'customer_id' }],
    }));
    trx.transaction = jest.fn(async (fn) => fn(trx));
    trx.fn = { now: () => 'NOW()' };
    db.transaction.mockImplementation(async (fn) => fn(trx));

    await dedupe.executeMerge({ winnerId: WINNER, loserId: LOSER, performedBy: 'test' });

    const recorded = JSON.parse(state.journal.repointed_ids);
    // Real jti key list — before the override this journaled { count: 2 }
    // and the undo silently left the loser's sessions winner-assigned.
    expect(recorded.tables['customer_refresh_tokens.customer_id']).toEqual(['tok-1', 'tok-2']);
  });

  it('registers the referral-promoter consolidation in collision_handlers (folded rewards cannot be split back)', async () => {
    const winner = { id: WINNER, first_name: 'Winner', last_name: 'Testcase', phone: '+15550000001' };
    const loser = { id: LOSER, first_name: 'Winner', last_name: null, phone: '5550000001' };
    const winnerPromoter = {
      id: 7, customer_id: WINNER, referral_balance_cents: 0,
      total_earned_cents: 0, total_paid_out_cents: 0, total_clicks: 0,
      total_referrals_sent: 0, total_referrals_converted: 0,
      available_balance_cents: 0, pending_earnings_cents: 0,
    };
    const loserPromoterRow = {
      id: 9, customer_id: LOSER, referral_balance_cents: 200,
      total_earned_cents: 250, total_paid_out_cents: 0, total_clicks: 2,
      total_referrals_sent: 3, total_referrals_converted: 1,
      available_balance_cents: 300, pending_earnings_cents: 50,
    };
    const state = { journal: null };
    const route = (table, q) => {
      if (table === 'customers') {
        if (q.called('forUpdate')) return [winner, loser];
        if (q.called('update')) return 1;
        return [];
      }
      if (table === 'customer_merge_journal') {
        state.journal = q.args('insert')[0];
        return [{ id: 'j1' }];
      }
      if (table === 'referral_promoters') {
        if (q.called('first')) {
          const w = q.args('where')[0];
          if (w.customer_id === LOSER) return { id: 9 };
          if (w.customer_id === WINNER) return winnerPromoter;
          if (w.id === 9) return loserPromoterRow;
          return null;
        }
        if (q.called('update')) return 1;
      }
      if (q.called('first')) return null;
      if (q.called('update')) return 1;
      return [];
    };
    const trx = jest.fn((table) => makeChain(table, (q) => route(table, q)));
    trx.raw = jest.fn(async () => ({ rows: [] }));
    trx.transaction = jest.fn(async (fn) => fn(trx));
    trx.fn = { now: () => 'NOW()' };
    db.transaction.mockImplementation(async (fn) => fn(trx));

    const result = await dedupe.executeMerge({ winnerId: WINNER, loserId: LOSER, performedBy: 'test' });

    expect(result.repointed['referral_promoters.consolidated']).toMatch(/9 into 7/);
    // The consolidation moved referrals/payouts, zeroed balances, and
    // retired the loser promoter — none of it row-recorded, so the merge
    // must read as non-revertible (revertMerge 409s; GET /merges shows
    // revertible:false).
    const recorded = JSON.parse(state.journal.repointed_ids);
    expect(recorded.collision_handlers).toContain('referral_promoters');
  });

  it('journals collision handlers and the ORIGINAL per-card default/autopay flags', async () => {
    const winner = { id: WINNER, first_name: 'Winner', last_name: 'Testcase', phone: '+15550000001' };
    const loser = { id: LOSER, first_name: 'Winner', last_name: null, phone: '5550000001' };
    const state = { journal: null };
    const route = (table, q) => {
      if (table === 'customers') {
        if (q.called('forUpdate')) return [winner, loser];
        if (q.called('update')) return 1;
        return [];
      }
      if (table === 'customer_merge_journal') {
        state.journal = q.args('insert')[0];
        return [{ id: 'j1' }];
      }
      if (table === 'payment_methods') {
        if (q.called('first')) return null; // winner has no default card
        if (q.called('select')) {
          const sel = q.args('select');
          // stripe-profile probe vs winner-ids capture vs loser-flags capture.
          if (sel[0] === 'stripe_customer_id') return [];
          if (sel.length === 1 && sel[0] === 'id') return [{ id: 'pm-winner-own' }];
          return [{ id: 'pm-1', is_default: true, autopay_enabled: true }];
        }
        if (q.called('update')) return 1;
      }
      if (table === 'customer_mrr_snapshots') {
        if (q.called('select')) return [{ id: 'm1' }];
        if (q.called('update')) {
          // Bulk repoint collides; the rowwise drop-collisions handler runs.
          if (q.args('where')[0] === 'customer_id') {
            const err = new Error('duplicate key value violates unique constraint');
            err.code = '23505';
            throw err;
          }
          return 1;
        }
      }
      if (q.called('first')) return null;
      if (q.called('update')) return 0;
      return [];
    };
    const trx = jest.fn((table) => makeChain(table, (q) => route(table, q)));
    trx.raw = jest.fn(async () => ({
      rows: [{ table_name: 'customer_mrr_snapshots', column_name: 'customer_id' }],
    }));
    trx.transaction = jest.fn(async (fn) => fn(trx));
    trx.fn = { now: () => 'NOW()' };
    db.transaction.mockImplementation(async (fn) => fn(trx));

    await dedupe.executeMerge({ winnerId: WINNER, loserId: LOSER, performedBy: 'test' });

    const recorded = JSON.parse(state.journal.repointed_ids);
    // The collision handler moved rows repointed_ids has no record of —
    // journaled so the revert endpoint refuses this merge.
    expect(recorded.collision_handlers).toEqual(['customer_mrr_snapshots']);
    expect(recorded.tables['customer_mrr_snapshots.customer_id']).toBeUndefined();
    // Original flags journaled per card so an undo can restore them exactly.
    expect(recorded.payment_method_flags).toEqual({
      'pm-1': { is_default: true, autopay_enabled: true },
    });
    // The winner's OWN pre-merge card ids journaled — the undo's new-card
    // guard exempts them (derived-profile case).
    expect(recorded.winner_premerge_pm_ids).toEqual(['pm-winner-own']);
  });
});

// ---------------------------------------------------------------------------
// countActivityRows — the untouched-merges gate (r8)
// ---------------------------------------------------------------------------

describe('countActivityRows (untouched-merges gate)', () => {
  const { countActivityRows } = dedupe._test;
  const MERGE_AT = '2026-07-30T04:00:00Z';
  const journaledIds = new Set(['j1']);

  it('counts unjournaled rows regardless of age by default; journaled rows only when updated since the merge', () => {
    const rows = [
      { id: 'j1' }, // journaled, untouched → not activity
      { id: 'j1x', updated_at: '2026-07-29T00:00:00Z' }, // unjournaled, old → activity (default)
      { id: 'new', created_at: '2026-07-30T09:00:00Z' }, // unjournaled, new → activity
    ];
    expect(countActivityRows(rows, { journaledIds, mergeAt: MERGE_AT })).toBe(2);
    // A journaled row TOUCHED after the merge is activity.
    expect(countActivityRows([{ id: 'j1', updated_at: '2026-07-30T09:00:00Z' }],
      { journaledIds, mergeAt: MERGE_AT })).toBe(1);
    // Same-transaction stamps (== mergeAt) are the merge's own writes.
    expect(countActivityRows([{ id: 'j1', updated_at: MERGE_AT }],
      { journaledIds, mergeAt: MERGE_AT })).toBe(0);
  });

  it('sinceOnly exempts unjournaled rows that predate the merge (the winner\'s own history)', () => {
    const rows = [
      { id: 'own', created_at: '2026-07-01T00:00:00Z' }, // pre-merge → exempt
      { id: 'new', created_at: '2026-07-30T09:00:00Z' }, // post-merge → activity
      { id: 'upd', created_at: '2026-07-01T00:00:00Z', updated_at: '2026-07-30T09:00:00Z' }, // old row touched → activity
    ];
    expect(countActivityRows(rows, { journaledIds, mergeAt: MERGE_AT, sinceOnly: true })).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// EMAIL_BOUND_SURFACES — fanout-registry mirror pins
// ---------------------------------------------------------------------------

describe('EMAIL_BOUND_SURFACES', () => {
  it('the newsletter probe counts PENDING subscribers too (fanout-canonical — their DOI link is a live bearer token)', () => {
    const surface = dedupe._test.EMAIL_BOUND_SURFACES.find((s) => s.table === 'newsletter_subscribers');
    expect(surface).toBeTruthy();
    const q = makeChain('newsletter_subscribers', () => []);
    surface.active(q);
    expect(q.args('whereIn')).toEqual(['status', ['active', 'pending']]);
  });

  it('the queued-run probe follows LEAD linkage — recipient_id = winner OR a lead owned by the winner (r21)', () => {
    // The executor preserves a lead UUID in recipient_id; a linked lead's
    // run still delivers the CUSTOMER's sequence, so the undo's absence
    // probe must see it or a queued winner-linked lead run to the
    // inherited email survives the undo and mails the restored loser.
    const surface = dedupe._test.EMAIL_BOUND_SURFACES.find((s) => s.table === 'email_template_automation_runs');
    expect(surface).toBeTruthy();
    expect(typeof surface.linkWhere).toBe('function');
    const q = makeChain('email_template_automation_runs', () => []);
    const conn = (table) => makeChain(table, () => []);
    conn.raw = (sql) => ({ __raw: sql });
    surface.linkWhere(q, 'winner-1', conn);
    expect(q.args('where')).toEqual(['recipient_id', 'winner-1']);
    const orIn = q.args('orWhereIn');
    expect(orIn[0]).toBe('recipient_id');
    // The subquery selects lead ids (cast to text) scoped to the winner.
    expect(orIn[1]._table).toBe('leads');
    expect(orIn[1].args('where')).toEqual([{ customer_id: 'winner-1' }]);
  });

  it('pending automation intent markers are a probed email surface, linked and addressed through the jsonb payload (#5154 codex P1 r7)', () => {
    // A 'pending' marker replays later and delivers to its payload's
    // customer_email snapshot — exactly like a queued run, one step earlier.
    const surface = dedupe._test.EMAIL_BOUND_SURFACES.find((s) => s.table === 'email_template_automation_intents');
    expect(surface).toBeTruthy();
    expect(surface.emailColumn).toBe("payload->>'customer_email'");
    expect(surface.carriesName).toBe(false);
    const linked = makeChain('email_template_automation_intents', () => []);
    surface.linkWhere(linked, 'winner-1');
    expect(linked.args('whereRaw')).toEqual(["payload->>'customer_id' = ?", ['winner-1']]);
    const q = makeChain('email_template_automation_intents', () => []);
    surface.active(q);
    expect(q.args('where')).toEqual(['status', 'pending']);
    // Timestamp registry entry (activity signal for the probe's select).
    expect(dedupe.activityColumnsFor('email_template_automation_intents')).toEqual(['created_at', 'updated_at']);
  });

  it('the held first-touch ledger is a probed email surface — unreleased holds block the email clear (r23)', () => {
    // held_email is a LIVE delivery target: pending/releasing rows later
    // release the new_lead drip and newsletter DOI to that address. Only
    // unreleased states count — 'blocked' is the DNC terminal, 'released'
    // is history.
    const surface = dedupe._test.EMAIL_BOUND_SURFACES.find((s) => s.table === 'first_touch_holds');
    expect(surface).toBeTruthy();
    expect(surface.emailColumn).toBe('held_email');
    expect(surface.linkColumn).toBe('customer_id');
    const q = makeChain('first_touch_holds', () => []);
    surface.active(q);
    expect(q.args('whereIn')).toEqual(['status', ['pending', 'releasing']]);
  });
});

// ---------------------------------------------------------------------------
// revertMerge
// ---------------------------------------------------------------------------

describe('revertMerge', () => {
  const WINNER = 'bbbbbbbb-0000-0000-0000-000000000001';
  const LOSER = 'bbbbbbbb-0000-0000-0000-000000000002';
  const JOURNAL = 'cccccccc-0000-0000-0000-000000000001';

  // An undo that hands debt back to self-pay releases the packet invoices the
  // merge withdrew. That reconciliation runs its own queries against the real
  // schema, which this suite's trx stub does not model — stubbed here so every
  // revert test exercises the undo itself, and asserted on directly below.
  let reconcileWithdrawn;
  beforeEach(() => {
    reconcileWithdrawn = jest
      .spyOn(require('../services/visit-completion-packets'), 'reconcileWithdrawnPacketInvoices')
      .mockResolvedValue(0);
  });
  afterEach(() => reconcileWithdrawn.mockRestore());

  // Which TIMESTAMP columns each table actually has, transcribed from the
  // migrations. Selecting one a table lacks raises undefined_column in
  // Postgres even when no rows match — the r9 regression (an unconditional
  // updated_at select on customer_credit_ledger) 409'd every invoice-bearing
  // merge. The stub below raises the same error, so a wrong select FAILS THE
  // SUITE instead of silently turning into a refusal.
  const TABLE_TIMESTAMPS = {
    invoices: ['created_at', 'updated_at'],
    payments: ['created_at', 'updated_at'],
    payment_methods: ['created_at', 'updated_at'],
    payment_plans: ['created_at', 'updated_at'],
    annual_prepay_terms: ['created_at', 'updated_at'],
    estimate_deposits: ['created_at', 'updated_at'],
    estimate_card_holds: ['created_at', 'updated_at'],
    scheduled_services: ['created_at', 'updated_at'],
    leads: ['created_at', 'updated_at'],
    estimates: ['created_at', 'updated_at'],
    automation_enrollments: ['created_at', 'updated_at'],
    email_template_automation_runs: ['created_at', 'updated_at'],
    notification_prefs: ['created_at', 'updated_at'],
    customer_contracts: ['created_at', 'updated_at'],
    booking_intents: ['created_at', 'updated_at'],
    invoice_followup_sequences: ['created_at', 'updated_at'],
    newsletter_subscribers: ['created_at', 'updated_at'],
    customer_properties: ['created_at', 'updated_at'],
    home_notes: ['created_at', 'updated_at'],
    customer_refresh_tokens: ['created_at', 'updated_at'],
    // created_at ONLY — the regression class.
    customer_credit_ledger: ['created_at'],
    customer_discounts: ['created_at'],
    payment_method_consents: ['created_at'],
    // updated_at ONLY (creation stamp is enrolled_at).
    referral_promoters: ['updated_at'],
    // created_at ONLY — append-only audit rows (20260511000002).
    customer_contract_events: ['created_at'],
    // explicit pair (20260730000030) / timestamps(true,true) (20260429000005).
    first_touch_holds: ['created_at', 'updated_at'],
    stripe_orphan_charges: ['created_at', 'updated_at'],
    invoice_attachments: ['created_at', 'updated_at'],
    // r34: the ORIGINAL review_requests migration has no updated_at — the
    // harness raises 42703 on a wrong select exactly like prod would.
    review_requests: ['created_at'],
    satisfaction_responses: ['created_at', 'updated_at'],
    pest_pressure_scores: ['created_at', 'updated_at'],
    // r40/r41 record children + activity-checked alerts — all carry the
    // full pair (20260711000010 / 20260623000001 / 20260612000001 /
    // 20260613000031 / 20260401000093).
    customer_cards: ['created_at', 'updated_at'],
    lawn_water_intake_snapshots: ['created_at', 'updated_at'],
    estimate_actuals: ['created_at', 'updated_at'],
    google_ads_conversion_uploads: ['created_at', 'updated_at'],
    customer_health_alerts: ['created_at', 'updated_at'],
    // created_at ONLY — 20260401000020 (the review_requests regression
    // class: a wrong updated_at select must raise 42703 like prod).
    property_application_history: ['created_at'],
    tree_shrub_assessments: ['created_at', 'updated_at'],
    // created_at ONLY — 20260401000073.
    job_costs: ['created_at'],
    expenses: ['created_at', 'updated_at'],
    lawn_assessments: ['created_at', 'updated_at'],
  };
  const assertSelectableColumns = (table, q) => {
    const known = TABLE_TIMESTAMPS[table];
    if (!known) return;
    const selected = (q._calls || [])
      .filter(([name]) => name === 'select')
      .flatMap(([, args]) => args.flat());
    for (const col of selected) {
      if ((col === 'created_at' || col === 'updated_at') && !known.includes(col)) {
        const err = new Error(`column "${col}" does not exist`);
        err.code = '42703';
        throw err;
      }
    }
  };

  function buildRevertTrx({
    journal, winner, loser, tables = {}, loserEmailConflict = false, emailClaimant = null,
    newerJournal = null,
  }) {
    const state = {
      repointedBack: [], winnerPatch: null, loserRestore: null, journalUpdate: null,
      decremented: null, flagRestores: [], propertyDeleted: null, propertyTransferred: null,
      verified: [], rawCalls: [],
    };
    const route = (table, q) => {
      // Fails the suite on any select of a timestamp column the real table
      // does not have (the r9 regression class).
      if (q.called('select')) assertSelectableColumns(table, q);
      if (table === 'customer_merge_journal') {
        if (q.called('update')) { state.journalUpdate = q.args('update')[0]; return 1; }
        // The r20 LIFO probe is the only journal read with an orderBy —
        // default: no newer non-undone merge shares the winner.
        if (q.called('orderBy')) { state.lifoProbeRan = true; return newerJournal; }
        if (q.called('first')) return journal;
        return [];
      }
      if (table === 'customers') {
        if (q.called('forUpdate')) return [winner, loser].filter(Boolean);
        // The explicit email-claim check (r13): lower(email) = ? against
        // OTHER live customers. customers.email has no unique constraint,
        // so this query — not a 23505 catch — is the guard.
        if (q.called('whereRaw') && q.called('whereNotIn')) {
          state.emailClaimProbe = { where: q.args('whereRaw'), notIn: q.args('whereNotIn') };
          // The normalized-email lock must already have been taken (r14).
          state.emailClaimLockedFirst = state.rawCalls.some(([sql, bindings]) =>
            String(sql).includes('pg_advisory_xact_lock')
            && Array.isArray(bindings) && String(bindings[0]).startsWith('customer-email:'));
          return emailClaimant;
        }
        if (q.called('decrement')) { state.decremented = q.args('decrement'); return 1; }
        if (q.called('update')) {
          const whereArg = q.args('where')?.[0];
          if (whereArg && whereArg.id === winner?.id) { state.winnerPatch = q.args('update')[0]; return 1; }
          if (loserEmailConflict) {
            const e = new Error('duplicate key value violates unique constraint "customers_email_unique"');
            e.code = '23505';
            throw e;
          }
          state.loserRestore = q.args('update')[0];
          return 1;
        }
        return [];
      }
      // Row-id verification selects are the only ones using whereIn('id',…)
      // — everything else on these tables is a probe.
      const isIdVerification = q.called('whereIn') && q.args('whereIn')?.[0] === 'id';
      // Children minted by a journaled ESTIMATE (accept → hold/deposit/
      // booked visit). Checked BEFORE the scheduled_services branch below:
      // booked visits are matched by source_estimate_id, not customer_id.
      if (q.called('whereIn') && ['estimate_id', 'source_estimate_id'].includes(q.args('whereIn')?.[0])) {
        return (tables[table] && tables[table].fromEstimates) || [];
      }
      // The r16 address-clear guard probes UNSTAMPED winner visits
      // (whereNull on service_address_line1) — checked before the generic
      // scheduled_services branches below.
      if (table === 'scheduled_services' && q.called('whereNull')
        && q.args('whereNull')?.[0] === 'service_address_line1') {
        state.addressProbeRan = true;
        return (tables.scheduled_services && tables.scheduled_services.unstampedVisits) || [];
      }
      // scheduled_services has TWO probes: referencing visits (selects
      // customer_id, FOR UPDATE) and the billing-activity gate (selects
      // created_at/updated_at).
      if (table === 'scheduled_services' && q.called('select') && !isIdVerification) {
        const sel = q.args('select') || [];
        if (sel.includes('customer_id')) {
          state.visitProbe = { forUpdate: q.called('forUpdate') };
          return (tables.scheduled_services && tables.scheduled_services.referencingVisits) || [];
        }
        // Same id+timestamps shape serves the billing-identity gate and the
        // r17 service-contact guard — fixtures name whichever they exercise.
        return (tables.scheduled_services
          && (tables.scheduled_services.billingRows || tables.scheduled_services.contactVisits)) || [];
      }
      // Consent-table activity probes (whereIn on customer_id).
      if (['recipient_optin', 'service_contact_notification_prefs'].includes(table) && q.called('select')) {
        return (tables[table] && tables[table].rows) || [];
      }
      // Consent rows tied to returned cards (whereIn is on
      // payment_method_id, not id — still a probe).
      if (table === 'payment_method_consents' && q.called('select')) {
        return (tables.payment_method_consents && tables.payment_method_consents.rows) || [];
      }
      // Invoice-child probes: payments matches via whereRaw on the metadata
      // jsonb keys, credit-ledger via whereIn('invoice_id', …) — neither is
      // an id verification.
      if (table === 'payments' && q.called('whereRaw')) {
        return (tables.payments && tables.payments.invoiceChildren) || [];
      }
      // count().first() probes (the r27 charge-attempt gate) — checked
      // BEFORE the generic invoice_id child branch, which also matches.
      if (q.called('count')) return (tables[table]?.countQueue || []).shift() ?? { n: 0 };
      // Invoice-child probes (credit ledger, payment plans) key on
      // invoice_id — generic so a new child probe can't dodge the stub.
      if (q.called('whereIn') && q.args('whereIn')?.[0] === 'invoice_id') {
        return (tables[table] && tables[table].invoiceChildren) || [];
      }
      // Contract-event probe keys on contract_id.
      if (q.called('whereIn') && q.args('whereIn')?.[0] === 'contract_id') {
        return (tables[table] && tables[table].fromContracts) || [];
      }
      // Children keyed to a journaled visit: invoices minted from it, and
      // the r26-r28 visit-child probes (reminders, bonds, card requests).
      if (q.called('whereIn') && q.args('whereIn')?.[0] === 'scheduled_service_id') {
        if (table === 'invoices') return (tables.invoices && tables.invoices.mintedFromVisits) || [];
        return (tables[table] && tables[table].fromVisits) || [];
      }
      // Follow-up visits referencing a journaled source (r28).
      if (q.called('whereIn') && q.args('whereIn')?.[0] === 'followup_source_service_id') {
        return (tables[table] && tables[table].followupsOfVisits) || [];
      }
      // Email-bound artifact probes — every EMAIL_BOUND_SURFACES table (the
      // fanout-registry mirror). Status filters may use whereIn — still a
      // probe, not an id verification.
      if (['leads', 'estimates', 'automation_enrollments', 'email_template_automation_runs',
        'email_template_automation_intents', 'referral_promoters', 'notification_prefs', 'customer_contracts', 'booking_intents',
        'newsletter_subscribers'].includes(table)
        && q.called('select') && !isIdVerification) {
        return (tables[table] && tables[table].emailArtifacts) || [];
      }
      if (table === 'customer_properties') {
        if (q.called('first')) {
          // The r5 lock-order read: property row FOR UPDATE before the
          // visit probe.
          state.propertyLock = { where: q.args('where')[0], forUpdate: q.called('forUpdate') };
          return { id: q.args('where')[0].id };
        }
        if (q.called('del')) { state.propertyDeleted = q.args('where')[0]; return 1; }
        if (q.called('update')) {
          state.propertyTransferred = { where: q.args('where')[0], payload: q.args('update')[0] };
          return 1;
        }
      }
      const cfg = tables[table];
      if (cfg) {
        // A single-row read of a configured table (the new-sod conflict probe).
        if (q.called('first') && cfg.firstRow !== undefined) return cfg.firstRow;
        if (q.called('sum')) {
          const whereArg = q.args('where')?.[0] || {};
          return { total: (cfg.ledgerSums || {})[whereArg.customer_id] ?? 0 };
        }
        if (q.called('update')) {
          if (q.called('whereIn')) {
            state.repointedBack.push({
              table, pk: q.args('whereIn')[0], ids: q.args('whereIn')[1], payload: q.args('update')[0],
            });
            return cfg.updateCount !== undefined ? cfg.updateCount : q.args('whereIn')[1].length;
          }
          // Non-whereIn update = the per-card flag restore.
          state.flagRestores.push({ table, where: q.args('where')[0], payload: q.args('update')[0] });
          return 1;
        }
        if (q.called('select')) {
          // Non-whereIn select = a probe (current winner cards, or the
          // billing-activity gate's rows), not a verification pass.
          if (!q.called('whereIn')) return cfg.probeRows || cfg.winnerCards || [];
          state.verified.push({ table, forUpdate: q.called('forUpdate') });
          // Rows shaped by the verification's key column ('id', or a
          // REPOINT_PK_COLUMNS override like customer_refresh_tokens.jti).
          // `verifiedRows` lets a test stamp updated_at (financial drift).
          const keyCol = q.args('whereIn')[0];
          if (cfg.verifiedRows) return cfg.verifiedRows;
          return cfg.stillOnWinner.map((v) => ({ [keyCol]: v }));
        }
      }
      return [];
    };
    const trx = jest.fn((table) => makeChain(table, (q) => route(table, q)));
    trx.transaction = jest.fn(async (fn) => fn(trx));
    trx.fn = { now: () => 'NOW()' };
    // Captures the per-customer comms advisory lock (r6).
    trx.raw = jest.fn(async (...args) => { state.rawCalls.push(args); return { rows: [] }; });
    return { trx, state };
  }

  // Clearly synthetic identity fixtures only.
  const baseJournal = () => ({
    id: JOURNAL,
    winner_customer_id: WINNER,
    loser_customer_id: LOSER,
    undone_at: null,
    created_at: '2026-07-30T04:00:00Z',
    loser_snapshot: {
      id: LOSER, first_name: 'Loser', last_name: null, phone: '5550000001',
      email: 'loser.testcase@example.com', stripe_customer_id: 'cus_only', account_credits: 0,
    },
    repointed_ids: {
      version: 1,
      tables: { 'leads.customer_id': ['lead-1', 'lead-2'], 'invoices.customer_id': ['inv-1'] },
      stripe_transferred_id: 'cus_only',
      stripe_derived_from: 'loser',
      payment_method_flags: {},
      collision_handlers: [],
    },
    winner_backfills: { email: 'loser.testcase@example.com', stripe_customer_id: 'cus_only' },
  });
  const baseWinner = () => ({
    id: WINNER, first_name: 'Winner', last_name: 'Testcase', active: true, deleted_at: null,
    stripe_customer_id: 'cus_only', email: 'loser.testcase@example.com', account_credits: 0,
  });
  const baseLoser = () => ({
    id: LOSER, active: false, deleted_at: '2026-07-30T04:40:00Z', phone: `merged-${LOSER.slice(0, 8)}`,
  });

  it("restores the winner's own termite_stations_rented=false instead of vacating a NOT NULL column to null — a backfill with no journaled prior is cleared to null, which would throw and roll back the WHOLE undo (pre-push audit P1 on the r15 fix)", async () => {
    const journal = baseJournal();
    journal.winner_backfills = { termite_stations_rented: true };
    // The priors live INSIDE repointed_ids (that is what revertMerge parses).
    journal.repointed_ids.winner_prior_values = { termite_stations_rented: false };
    const { trx, state } = buildRevertTrx({
      journal,
      winner: { ...baseWinner(), termite_stations_rented: true },
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));

    await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });

    expect(state.winnerPatch.termite_stations_rented).toBe(false);
  });

  it("undo restores the winner's own last_seen_at while it is still the merge-written value; a null prior vacates; a value stamped since stays and reports", async () => {
    const merged = '2026-09-20T12:00:00.000Z';
    const prior = '2026-09-01T12:00:00.000Z';
    const run = async ({ priors, winnerSeen }) => {
      const journal = baseJournal();
      journal.winner_backfills = { last_seen_at: merged };
      journal.repointed_ids.winner_prior_values = priors;
      const { trx, state } = buildRevertTrx({
        journal,
        winner: { ...baseWinner(), last_seen_at: winnerSeen },
        loser: baseLoser(),
        tables: { leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] } },
      });
      db.transaction.mockImplementation(async (fn) => fn(trx));
      const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
      return { state, result };
    };
    // Still the merge-written value (Date from the driver) -> prior restored.
    const restored = await run({ priors: { last_seen_at: prior }, winnerSeen: new Date(merged) });
    expect(restored.state.winnerPatch.last_seen_at).toBe(prior);
    // Winner had never been seen -> no journaled prior -> vacates to null.
    const vacated = await run({ priors: {}, winnerSeen: new Date(merged) });
    expect(vacated.state.winnerPatch.last_seen_at).toBe(null);
    // A beacon stamped it since the merge -> left alone and reported.
    const stamped = await run({ priors: { last_seen_at: prior }, winnerSeen: new Date('2026-09-25T00:00:00.000Z') });
    expect(stamped.state.winnerPatch.last_seen_at).toBeUndefined();
    expect(stamped.result.skipped).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'customers.last_seen_at', reason: 'winner_value_changed_since_merge' }),
    ]));
  });

  describe('undo restores the new-sod record the merge cleared on the moved preferences row', () => {
    const BEFORE = { sod_laid_on: '2026-10-01', sod_covers: 'part', sod_area: 'back lawn by the pool cage', sod_rooted_on: null };
    const journalWithSod = () => {
      const journal = baseJournal();
      journal.repointed_ids.tables['property_preferences.customer_id'] = ['pp-1'];
      journal.repointed_ids.moved_pref_new_sod = { row_id: 'pp-1', before: BEFORE };
      return journal;
    };
    const tablesFor = () => ({
      leads: { stillOnWinner: ['lead-1', 'lead-2'] },
      invoices: { stillOnWinner: ['inv-1'] },
      property_preferences: { stillOnWinner: ['pp-1'] },
    });
    const sodRestores = (state) => state.flagRestores.filter((r) => r.table === 'property_preferences' && 'sod_laid_on' in r.payload);

    it('puts the original record back on the row the undo returns to the loser', async () => {
      const { trx, state } = buildRevertTrx({ journal: journalWithSod(), winner: baseWinner(), loser: baseLoser(), tables: tablesFor() });
      db.transaction.mockImplementation(async (fn) => fn(trx));
      const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
      // The row moves back first (plain repoint) ...
      expect(state.repointedBack.find((r) => r.table === 'property_preferences')).toMatchObject({ ids: ['pp-1'], payload: { customer_id: LOSER } });
      // ... then the whole record returns, only to the loser's row and only while it is still the merge-written nulls.
      expect(sodRestores(state)).toEqual([{ table: 'property_preferences', where: { id: 'pp-1', customer_id: LOSER }, payload: BEFORE }]);
      expect(result.skipped.filter((x) => x.key === 'property_preferences.new_sod')).toEqual([]);
    });

    it.each(['sod_laid_on', 'sod_covers', 'sod_area', 'sod_rooted_on'])('REFUSES the undo, with zero writes, when %s was entered on that row after the merge', async (column) => {
      const tables = tablesFor();
      tables.property_preferences.firstRow = { id: 'pp-1', customer_id: WINNER, sod_laid_on: null, sod_covers: null, sod_area: null, sod_rooted_on: null, [column]: 'x' };
      const { trx, state } = buildRevertTrx({ journal: journalWithSod(), winner: baseWinner(), loser: baseLoser(), tables });
      db.transaction.mockImplementation(async (fn) => fn(trx));
      await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
        .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/sod record was entered .* after this merge/) });
      expect(state.repointedBack).toEqual([]);
      expect(sodRestores(state)).toEqual([]);
      expect(state.journalUpdate).toBeNull();
    });

    describe('the moved row had no record at the merge (all-null before-image)', () => {
      const EMPTY = { sod_laid_on: null, sod_covers: null, sod_area: null, sod_rooted_on: null };
      const journalEmpty = () => {
        const journal = journalWithSod();
        journal.repointed_ids.moved_pref_new_sod = { row_id: 'pp-1', before: EMPTY };
        return journal;
      };

      it('REFUSES the undo when staff entered a record on that row after the merge', async () => {
        const tables = tablesFor();
        tables.property_preferences.firstRow = { id: 'pp-1', customer_id: WINNER, ...EMPTY, sod_laid_on: '2026-10-05', sod_covers: 'whole' };
        const { trx, state } = buildRevertTrx({ journal: journalEmpty(), winner: baseWinner(), loser: baseLoser(), tables });
        db.transaction.mockImplementation(async (fn) => fn(trx));
        await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
          .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/sod record was entered .* after this merge/) });
        expect(state.repointedBack).toEqual([]);
        expect(state.journalUpdate).toBeNull();
      });

      it('undoes normally and writes no sod columns when nothing was entered', async () => {
        const { trx, state } = buildRevertTrx({ journal: journalEmpty(), winner: baseWinner(), loser: baseLoser(), tables: tablesFor() });
        db.transaction.mockImplementation(async (fn) => fn(trx));
        const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
        expect(state.repointedBack.find((r) => r.table === 'property_preferences')).toMatchObject({ ids: ['pp-1'], payload: { customer_id: LOSER } });
        expect(sodRestores(state)).toEqual([]);
        expect(result.skipped.filter((x) => x.key === 'property_preferences.new_sod')).toEqual([]);
      });
    });

    it('a journal with no cleared record restores nothing', async () => {
      const journal = journalWithSod();
      journal.repointed_ids.moved_pref_new_sod = null;
      const { trx, state } = buildRevertTrx({ journal, winner: baseWinner(), loser: baseLoser(), tables: tablesFor() });
      db.transaction.mockImplementation(async (fn) => fn(trx));
      await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
      expect(sodRestores(state)).toEqual([]);
    });

    // The sprinkler timer on file of the same moved row: its own journal entry ({ row_id, before }). The merge left
    // no timer on the row, so any timer there now refuses, and the journaled one goes back on an empty row.
    describe('the sprinkler timer on that row', () => {
      const X2 = { irrigation_controller_brand: 'hunter', irrigation_controller_model: 'x2', irrigation_controller_app: 'yes' };
      const RAIN_BIRD = { irrigation_controller_brand: 'rain_bird', irrigation_controller_model: null, irrigation_controller_app: null };
      const NO_TIMER = { irrigation_controller_brand: null, irrigation_controller_model: null, irrigation_controller_app: null };
      const NO_SOD = { sod_laid_on: null, sod_covers: null, sod_area: null, sod_rooted_on: null };
      const journalWithTimer = (entry) => {
        const journal = journalWithSod();
        journal.repointed_ids.moved_pref_timer = { row_id: 'pp-1', before: X2, ...entry };
        return journal;
      };
      const timerRestores = (state) => state.flagRestores.filter((r) => r.table === 'property_preferences' && 'irrigation_controller_brand' in r.payload);
      const revert = async (journal, { rowNow, stillOnWinner = ['pp-1'], winnerAddr = {} } = {}) => {
        const tables = tablesFor();
        tables.property_preferences.stillOnWinner = stillOnWinner;
        if (rowNow) tables.property_preferences.firstRow = { id: 'pp-1', customer_id: WINNER, ...NO_SOD, ...NO_TIMER, irrigation_home_changed_at: null, ...rowNow };
        const { trx, state } = buildRevertTrx({ journal, winner: { ...baseWinner(), ...winnerAddr }, loser: baseLoser(), tables });
        db.transaction.mockImplementation(async (fn) => fn(trx));
        const outcome = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }).then((result) => ({ result }), (error) => ({ error }));
        return { state, ...outcome };
      };
      const expectRefused = ({ state, error }) => {
        expect(error).toMatchObject({ statusCode: 409, message: expect.stringMatching(/sprinkler timer was entered .* after this merge/) });
        expect(state.repointedBack).toEqual([]);
        expect(state.flagRestores).toEqual([]);
        expect(state.journalUpdate).toBeNull();
      };

      it('a cleared timer goes back whole on the row the undo returns to the loser, beside the sod record', async () => {
        const { state, result } = await revert(journalWithTimer());
        expect(timerRestores(state)).toEqual([{ table: 'property_preferences', where: { id: 'pp-1', customer_id: LOSER }, payload: X2 }]);
        expect(sodRestores(state)).toHaveLength(1);
        expect(result.skipped.filter((x) => x.key === 'property_preferences.sprinkler_timer')).toEqual([]);
      });

      it.each([[X2], [NO_TIMER]])('REFUSES the undo, with zero writes, when the kept customer set a timer after a merge that left none (journaled original %#)', async (before) => {
        expectRefused(await revert(journalWithTimer({ before }), { rowNow: RAIN_BIRD }));
      });

      it('an empty journaled timer writes no timer columns when nothing was entered', async () => {
        const { state, error } = await revert(journalWithTimer({ before: NO_TIMER }));
        expect(error).toBeUndefined();
        expect(timerRestores(state)).toEqual([]);
      });

      // A merge from before the timer existed journaled no timer entry. The row it moved whole carried none,
      // so a timer there now is the kept customer's: different homes (a new-sod entry) or the same home (row ids only).
      it.each([['with a new-sod entry', false], ['with row ids only', true]])('a journal with no timer entry, %s: REFUSES when the moved row carries a timer now', async (_label, dropSodEntry) => {
        const journal = journalWithSod();
        if (dropSodEntry) journal.repointed_ids.moved_pref_new_sod = null;
        expectRefused(await revert(journal, { rowNow: X2 }));
      });

      // The row returns to the loser, whose home the timer describes: a move of the kept customer's since changes
      // nothing (the undo reads no address and no home stamp for this row).
      it('the kept customer moved since and the row is empty: the original goes back to the loser', async () => {
        const MOVED_AT = new Date('2026-11-10T15:00:00.000Z');
        const { state, error } = await revert(journalWithTimer(), { rowNow: { ...NO_TIMER, irrigation_home_changed_at: MOVED_AT }, winnerAddr: { address_line1: '200 Oak Ave', city: 'Sarasota', zip: '34236' } });
        expect(error).toBeUndefined();
        expect(timerRestores(state)).toEqual([{ table: 'property_preferences', where: { id: 'pp-1', customer_id: LOSER }, payload: X2 }]);
      });

      it('a cleared timer that the kept customer entered again, the same values: still REFUSES (the merge left the row empty)', async () => {
        expectRefused(await revert(journalWithTimer(), { rowNow: X2 }));
      });

      it('a preferences row that is no longer the kept customer\'s is not judged: its timer neither blocks the undo nor is written', async () => {
        const { state, error } = await revert(journalWithTimer(), { rowNow: RAIN_BIRD, stillOnWinner: [] });
        expect(error).toBeUndefined();
        expect(timerRestores(state)).toEqual([]);
      });
    });
  });

  it('restores the irrigation weekly delivery identity (trigger_event_id) for exactly the journaled rows (hook P1 on 47b0a3146)', async () => {
    const journal = baseJournal();
    journal.repointed_ids.irrigation_trigger_ids = ['em1', 'em2'];
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        // em2 no longer carries the winner identity → reported, not rewritten.
        email_messages: { verifiedRows: [{ id: 'em1', trigger_event_id: `irrigation.weekly:${WINNER}:2026-08-23` }] },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(state.flagRestores.filter((r) => r.table === 'email_messages')).toEqual([
      { table: 'email_messages', where: { id: 'em1' }, payload: { trigger_event_id: `irrigation.weekly:${LOSER}:2026-08-23` } },
    ]);
    expect(result.repointedBack['email_messages.trigger_event_id']).toBe(1);
    expect(result.skipped).toContainEqual({ key: 'email_messages.trigger_event_id', reason: 'rows_changed_since_merge', count: 1 });
  });

  it("rewrites journaled operator call links (customer_link_override) back to the loser — only where they still name the winner (codex #3736 gh-r5)", async () => {
    const journal = baseJournal();
    journal.repointed_ids.customer_link_override_call_ids = ['cl1', 'cl2'];
    journal.repointed_ids.customer_link_override_merged_at = '2026-09-02T20:00:00.000Z';
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        // cl2 was relinked by an operator since the merge → reported, not rewritten.
        call_log: { updateCount: 1 },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    const back = state.repointedBack.find((r) => r.table === 'call_log');
    expect(back).toMatchObject({ pk: 'id', ids: ['cl1', 'cl2'] });
    expect(back.payload.updated_at).toBe('NOW()');
    const rewrite = state.rawCalls.find(([sql]) => String(sql).includes("'{customer_link_override,customer_id}'"));
    // The rewrite back pops ONLY the newest stamp (this merge's) — an earlier merge's stays underneath for its own undo.
    expect(rewrite).toEqual([expect.stringContaining("'{customer_link_override,merge_stamps}', (metadata -> 'customer_link_override' -> 'merge_stamps') - -1"), [JSON.stringify(LOSER)]]);
    expect(result.repointedBack['call_log.customer_link_override']).toBe(1);
    expect(result.skipped).toContainEqual({ key: 'call_log.customer_link_override', reason: 'rows_changed_during_revert', count: 1 });
  });

  it('refuses an undo whose journal has the operator call-link ids but no merge stamp — a later same-winner relink could not be told apart (codex #3764 gh-r1 P2)', async () => {
    const journal = baseJournal();
    journal.repointed_ids.customer_link_override_call_ids = ['cl1'];
    const { trx, state } = buildRevertTrx({ journal, winner: baseWinner(), loser: baseLoser(), tables: { leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] } } });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/without row-level records/) });
    expect(state.journalUpdate).toBe(null);
  });

  it('refuses an undo whose merge journaled the operator call-link rewrite count-only (409, zero writes)', async () => {
    const journal = baseJournal();
    journal.repointed_ids.customer_link_override_call_ids = { count: 20000 };
    const { trx, state } = buildRevertTrx({ journal, winner: baseWinner(), loser: baseLoser(), tables: { leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] } } });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/without row-level records/) });
    expect(state.journalUpdate).toBe(null);
  });

  it('refuses an undo whose merge journaled the identity rewrite count-only (409, zero writes)', async () => {
    const journal = baseJournal();
    journal.repointed_ids.irrigation_trigger_ids = { count: 900 };
    const { trx, state } = buildRevertTrx({ journal, winner: baseWinner(), loser: baseLoser(), tables: { leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] } } });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/without row-level records/) });
    expect(state.repointedBack).toEqual([]);
    expect(state.journalUpdate).toBe(null);
  });

  it('repoints recorded rows back, restores the loser, moves the Stripe id back, stamps undone', async () => {
    const { trx, state } = buildRevertTrx({
      journal: baseJournal(),
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));

    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });

    expect(result.repointedBack['leads.customer_id']).toBe(2);
    expect(result.repointedBack['invoices.customer_id']).toBe(1);
    expect(state.repointedBack.every((r) => r.payload.customer_id === LOSER)).toBe(true);
    // Transferred Stripe id vacates the winner (it provably still sat there)
    // and the backfilled email vacates so the loser's identity can restore.
    expect(state.winnerPatch.stripe_customer_id).toBe(null);
    expect(state.winnerPatch.email).toBe(null);
    // Loser un-retires from the snapshot.
    expect(state.loserRestore.active).toBe(true);
    expect(state.loserRestore.deleted_at).toBe(null);
    expect(state.loserRestore.phone).toBe('5550000001');
    expect(state.loserRestore.email).toBe('loser.testcase@example.com');
    expect(state.loserRestore.stripe_customer_id).toBe('cus_only');
    // Financial rows verify under FOR UPDATE; history rows don't need the lock.
    expect(state.verified).toEqual(expect.arrayContaining([
      { table: 'invoices', forUpdate: true },
      // r28: leads are activity-checked — conversion stamps updated_at.
      { table: 'leads', forUpdate: true },
    ]));
    expect(state.journalUpdate.undone_at).toBeTruthy();
    expect(state.journalUpdate.undone_by).toBe('admin:test');
    expect(result.stripeMovedBack).toBe(true);
    expect(result.skipped).toHaveLength(0);
    // The email clear takes the per-customer comms advisory lock BEFORE
    // probing — the executor's insert path takes the same key, so a run
    // queued mid-undo blocks instead of racing the probe.
    expect(state.rawCalls.some(([sql, bindings]) => String(sql).includes('pg_advisory_xact_lock')
      && Array.isArray(bindings) && bindings[0] === `customer-comms:${WINNER}`)).toBe(true);
    // ONE admin bell, post-commit.
    expect(notifyAdmin).toHaveBeenCalledTimes(1);
    expect(notifyAdmin.mock.calls[0][0]).toBe('customer');
  });

  it('verifies ACTIVITY-CHECKED journaled rows (estimates/visits/contracts) under FOR UPDATE — terminal transitions serialize against the undo instead of racing the probe-to-repoint window (r16)', async () => {
    const journal = baseJournal();
    journal.repointed_ids.tables = {
      'leads.customer_id': ['lead-1'],
      'estimates.customer_id': ['est-1'],
      'scheduled_services.customer_id': ['svc-1'],
      'customer_contracts.customer_id': ['ct-1'],
    };
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1'] },
        estimates: { stillOnWinner: ['est-1'] },
        scheduled_services: { stillOnWinner: ['svc-1'] },
        customer_contracts: { stillOnWinner: ['ct-1'] },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));

    await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });

    // An estimate accept / visit completion / contract signing is an UPDATE
    // to the journaled row, so it conflicts with this FOR UPDATE: the
    // transition either commits first (its updated_at bump / minted
    // children trip the probes) or blocks until the undo commits. Without
    // the lock it could commit BETWEEN the clean probe and the repoint,
    // stranding freshly minted winner-owned children.
    expect(state.verified).toEqual(expect.arrayContaining([
      { table: 'estimates', forUpdate: true },
      { table: 'scheduled_services', forUpdate: true },
      { table: 'customer_contracts', forUpdate: true },
      // History tables still verify lock-free.
      // r28: leads are activity-checked — conversion stamps updated_at.
      { table: 'leads', forUpdate: true },
    ]));

    // r17: the reverse repoint BUMPS updated_at on activity-checked rows.
    // The lock alone doesn't invalidate a stale writer: the estimate accept
    // flow's freshness check is a ms-truncated updated_at EQUALITY
    // (estimate-public.js accept CAS + the bond-switch CAS), so a writer
    // that read the row pre-undo, blocked on our lock, and resumed after
    // commit would still pass it against a bare customer_id repoint — and
    // mint children for the customer it read before the undo. A bumped
    // updated_at makes that CAS 0-row → the writer's own 409/reload path.
    const byTable = Object.fromEntries(state.repointedBack.map((r) => [r.table, r]));
    expect(byTable.estimates.payload.updated_at).toBe('NOW()');
    expect(byTable.scheduled_services.payload.updated_at).toBe('NOW()');
    expect(byTable.customer_contracts.payload.updated_at).toBe('NOW()');
    // Non-activity-checked repoints stay bare — bumping e.g. invoices would
    // make the /merges invoice-activity mirror read the undo itself as
    // activity on other journals sharing the row.
    // r28: leads joined the activity-checked set, so their reverse repoint
    // stamps updated_at like estimates/visits/contracts (the bare-repoint
    // rule stays for FINANCIAL tables, whose /merges mirror reads it).
    expect(byTable.leads.payload).toEqual({ customer_id: LOSER, updated_at: 'NOW()' });
  });

  it('refuses (409) when a dunning follow-up sequence outside the journal keys on a journaled invoice (r17 — finalization schedules even without winning the invoice update)', async () => {
    const { trx, state } = buildRevertTrx({
      journal: baseJournal(),
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        // invoice.js finalization calls scheduleForInvoice even when its
        // guarded invoice UPDATE didn't win — the sequence appears with NO
        // invoice updated_at drift, so this probe is the only signal.
        invoice_followup_sequences: {
          invoiceChildren: [{ id: 'seq-post-merge', created_at: '2026-07-30T06:00:00Z', updated_at: '2026-07-30T06:00:00Z' }],
        },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/dunning follow-up sequence/) });
    expect(state.repointedBack).toHaveLength(0);
    expect(state.journalUpdate).toBe(null);
  });

  it('a JOURNALED, untouched dunning sequence still reverts — it moves back with the invoice (control)', async () => {
    const journal = baseJournal();
    journal.repointed_ids.tables['invoice_followup_sequences.customer_id'] = ['seq-1'];
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        invoice_followup_sequences: {
          stillOnWinner: ['seq-1'],
          invoiceChildren: [{ id: 'seq-1', created_at: '2026-07-01T00:00:00Z', updated_at: '2026-07-01T00:00:00Z' }],
        },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(result.repointedBack['invoice_followup_sequences.customer_id']).toBe(1);
    // Collection-critical (r17 pre-push P1): the follow-up worker updates
    // sequences in place, so the journaled row verifies under FOR UPDATE —
    // a worker mid-send blocks instead of racing the repoint.
    expect(state.verified).toEqual(expect.arrayContaining([
      { table: 'invoice_followup_sequences', forUpdate: true },
    ]));
  });

  it('refuses when a JOURNALED dunning sequence itself was touched since the merge (the worker advanced it)', async () => {
    const journal = baseJournal();
    journal.repointed_ids.tables['invoice_followup_sequences.customer_id'] = ['seq-1'];
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        invoice_followup_sequences: {
          stillOnWinner: ['seq-1'],
          // Financial-drift shape: the verification pass reads the real row
          // with its timestamps and sees a post-merge touch.
          verifiedRows: [{ id: 'seq-1', created_at: '2026-07-01T00:00:00Z', updated_at: '2026-07-30T06:00:00Z' }],
        },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/invoice_followup_sequences row\(s\) recorded by this merge were updated after it/) });
    expect(state.repointedBack).toHaveLength(0);
    expect(state.journalUpdate).toBe(null);
  });

  it('refuses (409) when clearing inherited SERVICE CONTACTS would orphan a since-merge appointment\'s comms routing (r17)', async () => {
    const journal = baseJournal();
    journal.winner_backfills = {
      email: 'loser.testcase@example.com', stripe_customer_id: 'cus_only',
      service_contact_name: 'Pat Renter', service_contact_phone: '+15550001111',
    };
    // Winner still carries the inherited slot; appointment/service-report
    // comms resolve recipients LIVE from these columns at send time
    // (getAppointmentContacts — visits snapshot no contact fields), so a
    // since-merge visit relies on them for who gets its reminders/reports.
    const winner = { ...baseWinner(), service_contact_name: 'Pat Renter', service_contact_phone: '+15550001111' };
    const { trx, state } = buildRevertTrx({
      journal,
      winner,
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        scheduled_services: {
          contactVisits: [{ id: 'svc-post-merge', created_at: '2026-07-30T06:00:00Z' }],
        },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({
        statusCode: 409,
        message: expect.stringMatching(/resolve their reminder\/report contacts live from the customer row/),
      });
    expect(state.journalUpdate).toBe(null);
  });

  it('clearing inherited service contacts proceeds when winner appointments are all PRE-merge (control for the r17 guard)', async () => {
    const journal = baseJournal();
    journal.winner_backfills = {
      email: 'loser.testcase@example.com', stripe_customer_id: 'cus_only',
      service_contact_name: 'Pat Renter', service_contact_phone: '+15550001111',
    };
    const winner = { ...baseWinner(), service_contact_name: 'Pat Renter', service_contact_phone: '+15550001111' };
    const { trx, state } = buildRevertTrx({
      journal,
      winner,
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        scheduled_services: {
          // Booked before the merge — it ran under the winner's own
          // (contact-less) routing and is not orphaned by the clear.
          contactVisits: [{ id: 'svc-pre-merge', created_at: '2026-07-29T00:00:00Z' }],
        },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(state.winnerPatch.service_contact_name).toBe(null);
    expect(state.winnerPatch.service_contact_phone).toBe(null);
    expect(result.skipped).toHaveLength(0);
  });

  it('refuses (409) when clearing an inherited address would orphan a since-merge visit that has no service-address stamp (r16)', async () => {
    const journal = baseJournal();
    journal.winner_backfills = {
      email: 'loser.testcase@example.com', stripe_customer_id: 'cus_only',
      address_line1: '9 Inherited Ln', city: 'Sampleville',
    };
    // Winner still carries the inherited tuple, so the undo would vacate it
    // — and a visit booked on the winner SINCE the merge renders its
    // address via COALESCE(service_address_line1, customers.address_line1):
    // no per-visit stamp, so the clear re-routes it to a different property.
    const winner = { ...baseWinner(), address_line1: '9 Inherited Ln', city: 'Sampleville' };
    const { trx, state } = buildRevertTrx({
      journal,
      winner,
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        scheduled_services: {
          unstampedVisits: [{ id: 'svc-post-merge', created_at: '2026-07-30T06:00:00Z' }],
        },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));

    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({
        statusCode: 409,
        message: expect.stringMatching(/render their service address from the customer row/),
      });
    expect(state.addressProbeRan).toBe(true);
    // Transaction rollback semantics: the journal was never stamped undone.
    expect(state.journalUpdate).toBe(null);
  });

  // The undo takes back an inherited address: a sprinkler timer on a preferences row that stays with the kept
  // customer describes that home, so it would stay on file for a home they no longer have.
  describe('an inherited address goes back while a sprinkler timer stays with the kept customer', () => {
    const X2 = { irrigation_controller_brand: 'hunter', irrigation_controller_model: 'x2', irrigation_controller_app: 'yes' };
    const NO_TIMER = { irrigation_controller_brand: null, irrigation_controller_model: null, irrigation_controller_app: null };
    const revertWithPrefs = async (prefsRow, backfills = { address_line1: '9 Inherited Ln', city: 'Sampleville' }, winnerOwn = {}, keptTimer = undefined) => {
      const journal = baseJournal();
      if (keptTimer !== undefined) journal.repointed_ids.kept_customer_timer = keptTimer;
      journal.winner_backfills = { email: 'loser.testcase@example.com', stripe_customer_id: 'cus_only', ...backfills };
      // winnerOwn last: a test can model a backfilled value staff changed or removed since the merge.
      const winner = { ...baseWinner(), ...backfills, ...winnerOwn };
      const tables = { leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] } };
      if (prefsRow) tables.property_preferences = { stillOnWinner: [], firstRow: { id: 'pp-9', customer_id: WINNER, ...prefsRow } };
      const { trx, state } = buildRevertTrx({ journal, winner, loser: baseLoser(), tables });
      db.transaction.mockImplementation(async (fn) => fn(trx));
      const outcome = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }).then((result) => ({ result }), (error) => ({ error }));
      return { state, ...outcome };
    };

    it.each([['a whole timer', X2], ['a lone phone-app answer', { ...NO_TIMER, irrigation_controller_app: 'no' }]])(
      'REFUSES (409) with %s on the kept customer\'s row, and nothing commits',
      async (_label, timer) => {
        const { state, error } = await revertWithPrefs(timer);
        expect(error).toMatchObject({ statusCode: 409, message: expect.stringMatching(/sprinkler timer is on file for the kept customer/) });
        expect(state.journalUpdate).toBeNull();
      },
    );

    it.each([['no timer on the row', NO_TIMER], ['no preferences row', null]])('proceeds with %s', async (_label, prefsRow) => {
      const { error, state } = await revertWithPrefs(prefsRow);
      expect(error).toBeUndefined();
      expect(state.winnerPatch).toMatchObject({ address_line1: null });
    });

    it('an undo that leaves the kept customer\'s address alone never reads the timer', async () => {
      const { error } = await revertWithPrefs(X2, {});
      expect(error).toBeUndefined();
    });

    // The kept customer had its own street; the merge only completed a blank place or added a unit.
    const OWN_STREET = { address_line1: '100 Sample St', city: 'Bradenton' };
    it('only a ZIP goes back (the home does not change): proceeds, the kept customer\'s own timer stays', async () => {
      const { error, state } = await revertWithPrefs(X2, { zip: '34205' }, OWN_STREET);
      expect(error).toBeUndefined();
      expect(state.winnerPatch).toMatchObject({ zip: null });
      expect(state.winnerPatch).not.toHaveProperty('address_line1');
    });

    it('an inherited unit goes back (the home changes): REFUSES while a timer is on file', async () => {
      const { error } = await revertWithPrefs(X2, { address_line2: 'Apt 4' }, OWN_STREET);
      expect(error).toMatchObject({ statusCode: 409, message: expect.stringMatching(/sprinkler timer is on file for the kept customer/) });
    });

    // A merge that cleared the kept customer's own timer because its backfill changed their home (only they had a
    // preferences row) journaled it as kept_customer_timer: the undo that takes that home back puts it back.
    const timerWrites = (state) => state.flagRestores.filter((r) => r.table === 'property_preferences' && 'irrigation_controller_brand' in r.payload);
    // The home the cleared timer describes: the kept customer's own address before the merge (OWN_STREET).
    const CLEARED_BY_MERGE = { row_id: 'pp-9', before: X2, home: { address_line1: '100 Sample St', address_line2: null, city: 'Bradenton', state: null, zip: null } };
    const EMPTY_SINCE_MERGE = { ...NO_TIMER, irrigation_home_changed_at: new Date('2026-07-30T04:00:00.000Z') };
    it('the merge cleared the kept customer\'s own timer: the undo that takes the inherited unit back puts it back on their empty row', async () => {
      const { error, state } = await revertWithPrefs(EMPTY_SINCE_MERGE, { address_line2: 'Apt 4' }, OWN_STREET, CLEARED_BY_MERGE);
      expect(error).toBeUndefined();
      expect(timerWrites(state)).toEqual([{ table: 'property_preferences', where: { id: 'pp-9', customer_id: WINNER }, payload: X2 }]);
    });

    it('a later merge stamped their row without moving them (undone first, newest first): the timer still goes back', async () => {
      const { error, state } = await revertWithPrefs(
        { ...NO_TIMER, irrigation_home_changed_at: new Date('2026-08-20T15:00:00.000Z') },
        { address_line2: 'Apt 4' },
        OWN_STREET,
        CLEARED_BY_MERGE,
      );
      expect(error).toBeUndefined();
      expect(timerWrites(state)).toEqual([{ table: 'property_preferences', where: { id: 'pp-9', customer_id: WINNER }, payload: X2 }]);
    });

    // The timer goes back only when the address after the undo is exactly the one it described: the same text in each
    // of the five columns a merge can backfill (pre-push P1s, 2026-11-20). homesDiffer is not used for this.
    const skipsKeptTimer = (result, reason) => expect(result.skipped).toContainEqual({ key: 'property_preferences.kept_customer_sprinkler_timer', reason });
    it.each([
      ['the same street in another town since (a ZIP on file then, only a city now)', { address_line1: '100 Sample St', city: null, zip: '34205' }, { address_line1: '100 Sample St', city: 'Tampa', zip: null }],
      ['a blank city filled in since (the safe side)', { address_line1: '100 Sample St', city: null, zip: '34205' }, { address_line1: '100 Sample St', city: 'Bradenton', zip: '34205' }],
      ['a state corrected since, with no ZIP on file', { address_line1: '100 Sample St', city: 'Bradenton', state: 'FL', zip: null }, { address_line1: '100 Sample St', city: 'Bradenton', state: 'GA', zip: null }],
    ])('%s: nothing is put back, and the undo says so', async (_label, ownBefore, ownNow) => {
      const entry = { ...CLEARED_BY_MERGE, home: { address_line2: null, state: null, ...ownBefore } };
      const { error, state, result } = await revertWithPrefs(EMPTY_SINCE_MERGE, { address_line2: 'Apt 4' }, ownNow, entry);
      expect(error).toBeUndefined();
      expect(timerWrites(state)).toEqual([]);
      skipsKeptTimer(result, 'home_changed_since_merge');
    });

    it('the same address with the same ZIP and city on file: the timer goes back', async () => {
      const own = { address_line1: '100 Sample St', city: 'Bradenton', zip: '34205' };
      const entry = { ...CLEARED_BY_MERGE, home: { ...own, address_line2: null, state: null } };
      const { error, state } = await revertWithPrefs(EMPTY_SINCE_MERGE, { address_line2: 'Apt 4' }, own, entry);
      expect(error).toBeUndefined();
      expect(timerWrites(state)).toEqual([{ table: 'property_preferences', where: { id: 'pp-9', customer_id: WINNER }, payload: X2 }]);
    });

    // The undo judges the journaled timer on every undo, not only one that takes back an inherited address.
    it('staff removed the inherited unit before the undo (it leaves the address alone): the timer still goes back on the address it described', async () => {
      const { error, state } = await revertWithPrefs(EMPTY_SINCE_MERGE, { address_line2: 'Apt 4' }, { ...OWN_STREET, address_line2: null }, CLEARED_BY_MERGE);
      expect(error).toBeUndefined();
      expect(timerWrites(state)).toEqual([{ table: 'property_preferences', where: { id: 'pp-9', customer_id: WINNER }, payload: X2 }]);
    });

    it('a move since that the undo leaves alone, or a timer entered since on their row: nothing is put back, and the undo says so', async () => {
      const moved = await revertWithPrefs(EMPTY_SINCE_MERGE, { address_line2: 'Apt 4' }, { address_line1: '200 Other Ave', address_line2: null, city: 'Bradenton' }, CLEARED_BY_MERGE);
      expect(moved.error).toBeUndefined();
      expect(timerWrites(moved.state)).toEqual([]);
      skipsKeptTimer(moved.result, 'home_changed_since_merge');
      // A ZIP-only undo keeps their home, so a timer entered since is no refusal: it stays, and the old one is reported.
      const entered = await revertWithPrefs({ ...NO_TIMER, irrigation_controller_brand: 'rain_bird' }, { zip: '34205' }, OWN_STREET, CLEARED_BY_MERGE);
      expect(entered.error).toBeUndefined();
      expect(timerWrites(entered.state)).toEqual([]);
      skipsKeptTimer(entered.result, 'winner_value_changed_since_merge');
    });

    it('a journal entry without the home it describes: nothing is put back, and the undo says so', async () => {
      const { error, state, result } = await revertWithPrefs(EMPTY_SINCE_MERGE, { address_line2: 'Apt 4' }, OWN_STREET, { row_id: 'pp-9', before: X2 });
      expect(error).toBeUndefined();
      expect(timerWrites(state)).toEqual([]);
      expect(result.skipped).toContainEqual({ key: 'property_preferences.kept_customer_sprinkler_timer', reason: 'home_changed_since_merge' });
    });

    it('a move since (only the street changed, the inherited unit stays): the timer is not put back at the new street, and the undo says so', async () => {
      const MOVED_AT = new Date('2026-08-15T15:00:00.000Z');
      const { error, state, result } = await revertWithPrefs(
        { ...NO_TIMER, irrigation_home_changed_at: MOVED_AT },
        { address_line2: 'Apt 4' },
        { address_line1: '200 Other Ave', city: 'Bradenton' },
        CLEARED_BY_MERGE,
      );
      expect(error).toBeUndefined();
      expect(timerWrites(state)).toEqual([]);
      expect(result.skipped).toContainEqual({ key: 'property_preferences.kept_customer_sprinkler_timer', reason: 'home_changed_since_merge' });
    });

    it('a timer entered since still REFUSES an undo that changes their home; a journaled row that is not theirs now writes nothing', async () => {
      const refused = await revertWithPrefs({ ...NO_TIMER, irrigation_controller_brand: 'rain_bird' }, { address_line2: 'Apt 4' }, OWN_STREET, CLEARED_BY_MERGE);
      expect(refused.error).toMatchObject({ statusCode: 409, message: expect.stringMatching(/sprinkler timer is on file for the kept customer/) });
      const { error, state, result } = await revertWithPrefs(EMPTY_SINCE_MERGE, { address_line2: 'Apt 4' }, OWN_STREET, { ...CLEARED_BY_MERGE, row_id: 'pp-other' });
      expect(error).toBeUndefined();
      expect(timerWrites(state)).toEqual([]);
      skipsKeptTimer(result, 'row_missing_or_moved');
    });
  });

  it('clearing an inherited address proceeds when unstamped visits are all PRE-merge (control for the r16 guard)', async () => {
    const journal = baseJournal();
    journal.winner_backfills = {
      email: 'loser.testcase@example.com', stripe_customer_id: 'cus_only',
      address_line1: '9 Inherited Ln', city: 'Sampleville',
    };
    const winner = { ...baseWinner(), address_line1: '9 Inherited Ln', city: 'Sampleville' };
    const { trx, state } = buildRevertTrx({
      journal,
      winner,
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        scheduled_services: {
          // Existed before the merge — it was booked under the winner's own
          // pre-merge address state and is not orphaned by the clear.
          unstampedVisits: [{ id: 'svc-pre-merge', created_at: '2026-07-29T00:00:00Z' }],
        },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));

    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(state.addressProbeRan).toBe(true);
    expect(state.winnerPatch.address_line1).toBe(null);
    expect(state.winnerPatch.city).toBe(null);
    expect(result.skipped).toHaveLength(0);
  });

  it('refuses (409) an undo that is not the NEWEST non-undone merge for its winner — LIFO only (r20)', async () => {
    const { trx, state } = buildRevertTrx({
      journal: baseJournal(),
      winner: baseWinner(),
      loser: baseLoser(),
      newerJournal: { id: 'cccccccc-0000-0000-0000-000000000009', created_at: '2026-07-31T04:00:00Z' },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/newest-first/) });
    // Zero writes on refusal.
    expect(state.journalUpdate).toBe(null);
    expect(state.repointedBack).toHaveLength(0);
  });

  it('probes LIFO ordering on every undo, AFTER the customers row lock (r20)', async () => {
    const { trx, state } = buildRevertTrx({
      journal: baseJournal(), winner: baseWinner(), loser: baseLoser(),
      tables: { leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] } },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(state.lifoProbeRan).toBe(true);
  });

  it('takes the customer-comms advisory lock as the FIRST raw acquisition of the undo transaction (r19 #4)', async () => {
    const { trx, state } = buildRevertTrx({
      journal: baseJournal(), winner: baseWinner(), loser: baseLoser(),
      tables: { leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] } },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    // Acquisition order (gh-r11): the collections_case locks for BOTH
    // parties (sorted — same as executeMerge) come first, then the
    // customer-comms key, all BEFORE any probe. Every appointment creator
    // takes the comms key before touching the customer row
    // (utils/customer-comms-lock.js) — the undo must hold it before ANY of
    // its probes so an uncommitted insert can never hide; no other path
    // takes comms-then-case, so this order cannot invert.
    // Codex #5503 r2: both customers' dunning keys (customer-dunning/merge.js,
    // sorted) come first of all, as in executeMerge — every dunning path takes
    // that key first in a fresh transaction, so the order cannot invert.
    expect(state.rawCalls.length).toBeGreaterThanOrEqual(6);
    const sortedParties = [WINNER, LOSER].map(String).sort();
    state.rawCalls.slice(0, 2).forEach(([sql, bindings], i) => {
      expect(String(sql)).toContain('pg_advisory_xact_lock(hashtext(?))');
      expect(bindings).toEqual([`customer-dunning:${sortedParties[i]}`]);
    });
    state.rawCalls.slice(2, 4).forEach(([sql, bindings], i) => {
      expect(String(sql)).toContain('pg_advisory_xact_lock');
      expect(bindings).toEqual(['collections_case', sortedParties[i]]);
    });
    expect(String(state.rawCalls[4][0])).toContain('pg_advisory_xact_lock');
    expect(state.rawCalls[4][1]).toEqual(['multi_home_family_members:changes']);
    const [sql, bindings] = state.rawCalls[5];
    expect(String(sql)).toContain('pg_advisory_xact_lock');
    expect(bindings).toEqual([`customer-comms:${WINNER}`]);
  });

  it('refuses (409) when collections contact happened after the merge — ledger entry (gh-r14)', async () => {
    const { trx } = buildRevertTrx({
      journal: baseJournal(), winner: baseWinner(), loser: baseLoser(),
      tables: { leads: { stillOnWinner: ['lead-1'] } },
    });
    LEDGER_ACTIVITY = { id: 'ledger-post-merge' };
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('Collections contact happened after this merge') });
  });

  it('refuses (409) when collections contact happened after the merge — call_log row (gh-r14)', async () => {
    const { trx } = buildRevertTrx({
      journal: baseJournal(), winner: baseWinner(), loser: baseLoser(),
      tables: { leads: { stillOnWinner: ['lead-1'] } },
    });
    CALL_ACTIVITY = { id: 'call-post-merge' };
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('Collections contact happened after this merge') });
  });

  it('defers (409) while either customer has a collection call mid-dial (gh-r11)', async () => {
    const { trx } = buildRevertTrx({
      journal: baseJournal(), winner: baseWinner(), loser: baseLoser(),
      tables: { leads: { stillOnWinner: ['lead-1'] } },
    });
    DIALING_CASE = { id: 'case-dialing-1' };
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('collection call is in flight') });
  });

  it('restores the SNAPSHOT active/deleted state — a deliberately-deactivated loser stays deactivated (r20)', async () => {
    const { trx, state } = buildRevertTrx({
      journal: {
        ...baseJournal(),
        loser_snapshot: { ...baseJournal().loser_snapshot, active: false, deleted_at: '2026-07-01T00:00:00Z' },
      },
      winner: baseWinner(),
      loser: baseLoser(),
      tables: { leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] } },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(state.loserRestore.active).toBe(false);
    expect(state.loserRestore.deleted_at).toBe('2026-07-01T00:00:00Z');
  });

  it('refuses (409) when the merge was already undone', async () => {
    const { trx } = buildRevertTrx({
      journal: { ...baseJournal(), undone_at: '2026-07-30T05:00:00Z' },
      winner: baseWinner(),
      loser: baseLoser(),
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/already been undone/) });
  });

  it('refuses (409) a pre-upgrade merge with no row-level repoint record', async () => {
    const { trx } = buildRevertTrx({
      journal: { ...baseJournal(), repointed_ids: null },
      winner: baseWinner(),
      loser: baseLoser(),
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/predates row-level undo/) });
  });

  it('refuses when ANY invoice row no longer belongs to the winner (money ownership is all-or-nothing)', async () => {
    const { trx, state } = buildRevertTrx({
      journal: baseJournal(),
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: [] }, // moved on since the merge
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/invoices row/) });
    // The refusal happened in the verification pass — nothing was written.
    expect(state.repointedBack).toHaveLength(0);
    expect(state.journalUpdate).toBe(null);
  });

  it('skips-and-reports changed rows on low-stakes tables and leaves a changed Stripe id alone (NO moved cards)', async () => {
    // Boundary of the stripe-drift refusal: with no payment_methods rows in
    // the journal, a drifted Stripe id is merely reported — the refusal
    // below only fires when saved cards would repoint to the loser.
    const journal = baseJournal();
    journal.repointed_ids.tables = { 'leads.customer_id': ['lead-1', 'lead-2'] };
    const { trx, state } = buildRevertTrx({
      journal,
      winner: { ...baseWinner(), stripe_customer_id: 'cus_DIFFERENT' },
      loser: baseLoser(),
      tables: { leads: { stillOnWinner: ['lead-1'] } },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(result.repointedBack['leads.customer_id']).toBe(1);
    expect(result.skipped).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'leads.customer_id', reason: 'rows_changed_since_merge', count: 1 }),
      expect.objectContaining({ key: 'customers.stripe_customer_id', reason: 'winner_stripe_changed_since_merge' }),
    ]));
    expect(result.stripeMovedBack).toBe(false);
    // Winner keeps its (changed) Stripe id; loser restores WITHOUT one.
    expect(state.winnerPatch?.stripe_customer_id).toBeUndefined();
    expect(state.loserRestore.stripe_customer_id).toBeUndefined();
    // Still marked undone — the partial outcome is reported, not blocked.
    expect(state.journalUpdate.undone_at).toBeTruthy();
  });

  it('refuses (409) when the kept customer is retired', async () => {
    const { trx } = buildRevertTrx({
      journal: baseJournal(),
      winner: { ...baseWinner(), active: false },
      loser: baseLoser(),
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/inactive or deleted/) });
  });

  it('refuses (409) when a collision handler ran during the merge — folded rows cannot be split back', async () => {
    const journal = baseJournal();
    journal.repointed_ids.collision_handlers = ['conversations'];
    const { trx, state } = buildRevertTrx({ journal, winner: baseWinner(), loser: baseLoser() });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/folded colliding rows \(conversations\)/) });
    expect(state.repointedBack).toHaveLength(0);
    expect(state.journalUpdate).toBe(null);
  });

  it('moves recorded credit-ledger rows back and RECOMPUTES both cached balances from the ledgers', async () => {
    const journal = baseJournal();
    journal.repointed_ids.tables = {
      'leads.customer_id': ['lead-1'],
      'customer_credit_ledger.customer_id': ['led-1', 'led-2'],
    };
    journal.loser_snapshot.account_credits = 25.5;
    const { trx, state } = buildRevertTrx({
      journal,
      winner: { ...baseWinner(), account_credits: '65.50' },
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1'] },
        customer_credit_ledger: {
          stillOnWinner: ['led-1', 'led-2'],
          // Post-move ledger sums (cache must equal ledger on BOTH sides).
          ledgerSums: { [WINNER]: 40, [LOSER]: 25.5 },
        },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(result.repointedBack['customer_credit_ledger.customer_id']).toBe(2);
    // Ledger rows verified under FOR UPDATE (financial table).
    expect(state.verified).toEqual(expect.arrayContaining([
      { table: 'customer_credit_ledger', forUpdate: true },
    ]));
    // Both caches recomputed from the ledgers — no blind decrement.
    expect(state.winnerPatch.account_credits).toBe(40);
    expect(state.loserRestore.account_credits).toBe(25.5);
    expect(state.decremented).toBe(null);
    // r20: the winner's remaining rows carry balance_after snapshots
    // computed while the loser's rows were folded in — the undo recomputes
    // the running sum in the same transaction (drifted rows only).
    const recompute = state.rawCalls.find(([sql]) =>
      String(sql).includes('customer_credit_ledger') && String(sql).includes('SUM(delta) OVER'));
    expect(recompute).toBeDefined();
    expect(recompute[1]).toEqual([WINNER, WINNER]);
    expect(String(recompute[0])).toContain('IS DISTINCT FROM');
  });

  it("refuses (409, zero writes) when the winner's spend consumed the moved credit — its ledger would go negative", async () => {
    const journal = baseJournal();
    journal.repointed_ids.tables = { 'customer_credit_ledger.customer_id': ['led-1'] };
    journal.loser_snapshot.account_credits = 25.5;
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        customer_credit_ledger: {
          stillOnWinner: ['led-1'],
          ledgerSums: { [WINNER]: -10, [LOSER]: 25.5 },
        },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/consumed the merged-in credit/) });
    // The refusal throw rolls the transaction back — journal never stamped.
    expect(state.journalUpdate).toBe(null);
  });

  it('clears every UNCHANGED winner backfill (billing + contact) and reports the edited ones', async () => {
    const journal = baseJournal();
    journal.winner_backfills = {
      ...journal.winner_backfills,
      payer_id: 5,
      billing_mode: 'per_application',
      per_application_fee: '65.00',
      first_name: 'Loser',
    };
    const { trx, state } = buildRevertTrx({
      journal,
      winner: {
        ...baseWinner(),
        payer_id: 5, // unchanged → cleared
        billing_mode: 'per_application', // unchanged → cleared
        per_application_fee: 65, // numeric restringification still counts as unchanged
        first_name: 'Edited Since', // admin changed it → stays, reported
      },
      loser: baseLoser(),
      tables: { leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] } },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(state.winnerPatch).toMatchObject({
      payer_id: null,
      billing_mode: null,
      per_application_fee: null,
      email: null,
    });
    expect(state.winnerPatch.first_name).toBeUndefined();
    expect(result.skipped).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'customers.first_name', reason: 'winner_value_changed_since_merge' }),
    ]));
  });

  it("restores each moved-back payment method's ORIGINAL default/autopay flags", async () => {
    const journal = baseJournal();
    journal.repointed_ids.tables = { 'payment_methods.customer_id': ['pm-1', 'pm-2'] };
    journal.repointed_ids.payment_method_flags = {
      'pm-1': { is_default: true, autopay_enabled: true },
      'pm-2': { is_default: false, autopay_enabled: false },
    };
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        payment_methods: {
          stillOnWinner: ['pm-1', 'pm-2'],
          // Every current winner card is in the journaled repointed set —
          // the post-merge-cards refusal must NOT fire (its boundary).
          winnerCards: [
            { id: 'pm-1', stripe_customer_id: 'cus_only' },
            { id: 'pm-2', stripe_customer_id: 'cus_only' },
          ],
        },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(result.repointedBack['payment_methods.customer_id']).toBe(2);
    expect(state.flagRestores).toEqual(expect.arrayContaining([
      expect.objectContaining({
        table: 'payment_methods',
        where: { id: 'pm-1', customer_id: LOSER },
        payload: expect.objectContaining({ is_default: true, autopay_enabled: true }),
      }),
      expect.objectContaining({
        table: 'payment_methods',
        where: { id: 'pm-2', customer_id: LOSER },
        payload: expect.objectContaining({ is_default: false, autopay_enabled: false }),
      }),
    ]));
  });

  it("refuses (409, zero writes) when the winner's Stripe id changed since the merge AND payment methods were moved", async () => {
    // The transferred id can't move back (it no longer sits on the winner),
    // but the recorded payment_methods rows WOULD repoint — the restored
    // customer would hold saved cards referencing a Stripe profile its row
    // doesn't have. Financially-relevant restoration can't be exact → refuse
    // whole, never the old skip-and-split.
    const journal = baseJournal();
    journal.repointed_ids.tables = { 'payment_methods.customer_id': ['pm-1'] };
    journal.repointed_ids.payment_method_flags = { 'pm-1': { is_default: true, autopay_enabled: true } };
    const { trx, state } = buildRevertTrx({
      journal,
      winner: { ...baseWinner(), stripe_customer_id: 'cus_DIFFERENT' },
      loser: baseLoser(),
      tables: { payment_methods: { stillOnWinner: ['pm-1'] } },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/Stripe profile has changed .* payment methods were moved/) });
    expect(state.repointedBack).toHaveLength(0);
    expect(state.flagRestores).toHaveLength(0);
    expect(state.journalUpdate).toBe(null);
  });

  it("restores the winner's ORIGINAL autopay state when still the merge-written value; edited fields stay and report", async () => {
    const journal = baseJournal();
    journal.repointed_ids.winner_autopay_before = {
      before: { autopay_enabled: true, autopay_paused_until: null, autopay_pause_reason: null },
      applied: {
        autopay_enabled: false,
        autopay_paused_until: '2026-08-15T00:00:00.000Z',
        autopay_pause_reason: 'customer asked to hold',
      },
    };
    const { trx, state } = buildRevertTrx({
      journal,
      winner: {
        ...baseWinner(),
        autopay_enabled: false, // still the merge-written opt-out → restored
        autopay_paused_until: '2026-09-30T00:00:00.000Z', // admin re-paused later → stays, reported
        autopay_pause_reason: 'customer asked to hold', // unchanged → restored
      },
      loser: baseLoser(),
      tables: { leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] } },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(state.winnerPatch.autopay_enabled).toBe(true);
    expect(state.winnerPatch.autopay_pause_reason).toBe(null);
    expect(state.winnerPatch.autopay_paused_until).toBeUndefined();
    expect(result.skipped).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'customers.autopay_paused_until', reason: 'winner_value_changed_since_merge' }),
    ]));
  });

  it('pre-upgrade journal without winner_autopay_before: no autopay restore, no refusal (documented behavior)', async () => {
    const journal = baseJournal(); // no winner_autopay_before key
    const { trx, state } = buildRevertTrx({
      journal,
      winner: { ...baseWinner(), autopay_enabled: false },
      loser: baseLoser(),
      tables: { leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] } },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    // Winner stays most-restrictive — never a silent re-enable.
    expect(state.winnerPatch?.autopay_enabled).toBeUndefined();
    expect(result.skipped).toHaveLength(0);
  });

  it('restores the consent stamps the merge deliberately nulled, only while still null on the winner', async () => {
    const journal = baseJournal();
    journal.winner_backfills = {
      ...journal.winner_backfills,
      service_contact2_name: 'Tenant Sample',
      service_contact2_phone: '+15550000042',
      service_contacts_consent_at: null,
      service_contacts_consent_source: null,
      service_contacts_consent_text_version: null,
    };
    journal.repointed_ids.winner_prior_values = {
      service_contacts_consent_at: '2026-06-01T00:00:00.000Z',
      service_contacts_consent_source: 'portal_form',
      service_contacts_consent_text_version: 'v2',
    };
    const { trx, state } = buildRevertTrx({
      journal,
      winner: {
        ...baseWinner(),
        service_contact2_name: 'Tenant Sample', // unchanged backfill → vacates
        service_contact2_phone: '+15550000042',
        service_contacts_consent_at: null, // still the merge-written null → restored
        service_contacts_consent_source: null,
        service_contacts_consent_text_version: 'v9', // re-attested since → stays, reported
      },
      loser: baseLoser(),
      tables: { leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] } },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    // Appended loser contacts vacate the winner...
    expect(state.winnerPatch.service_contact2_name).toBe(null);
    expect(state.winnerPatch.service_contact2_phone).toBe(null);
    // ...and the winner's own pre-merge consent stamps come back.
    expect(state.winnerPatch.service_contacts_consent_at).toBe('2026-06-01T00:00:00.000Z');
    expect(state.winnerPatch.service_contacts_consent_source).toBe('portal_form');
    expect(state.winnerPatch.service_contacts_consent_text_version).toBeUndefined();
    expect(result.skipped).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'customers.service_contacts_consent_text_version', reason: 'winner_value_changed_since_merge' }),
    ]));
  });

  it("restores the winner's overwritten partial address from winner_prior_values; edited fields stay and report", async () => {
    const journal = baseJournal();
    journal.winner_backfills = {
      ...journal.winner_backfills,
      address_line1: '100 Sample St',
      address_line2: 'Apt 2',
      city: 'Bradenton',
      state: 'FL',
      zip: '34205',
    };
    journal.repointed_ids.winner_prior_values = { city: 'Sarasota', state: 'FL', zip: '34236' };
    const { trx, state } = buildRevertTrx({
      journal,
      winner: {
        ...baseWinner(),
        address_line1: '100 Sample St', // fill-if-empty backfill, unchanged → vacates to null
        address_line2: 'Apt 2',
        city: 'Bradenton', // still the merge-written value → prior RESTORED
        state: 'FL', // merge-written === prior → restored (no-op value)
        zip: '34240', // admin corrected since the merge → stays, reported
      },
      loser: baseLoser(),
      tables: { leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] } },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    // r28 tuple atomicity SUPERSEDES the old per-field behavior: the
    // admin-corrected ZIP freezes the WHOLE tuple — no member vacates, no
    // member restores, every member reports — because restoring Sarasota
    // around a corrected ZIP is exactly the partial mixed address
    // (city from one address, ZIP from another) dispatch must never see.
    expect(state.winnerPatch.city).toBeUndefined();
    expect(state.winnerPatch.state).toBeUndefined();
    expect(state.winnerPatch.address_line1).toBeUndefined();
    expect(state.winnerPatch.address_line2).toBeUndefined();
    expect(state.winnerPatch.zip).toBeUndefined();
    const skippedKeys = result.skipped.map((sk) => sk.key);
    expect(skippedKeys).toEqual(expect.arrayContaining([
      'customers.address_line1', 'customers.address_line2', 'customers.city', 'customers.state', 'customers.zip',
    ]));
  });

  it('TRANSFERS the link-as-property row to the restored loser when appointments reference it (SET NULL FK would silently unlink them)', async () => {
    const journal = baseJournal();
    journal.evidence = { via: 'admin_link_as_property' };
    journal.repointed_ids.linked_property_id = 'prop-9';
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        // The loser's own appointment (moved back with the undo) points at
        // the property — deleting would SET NULL its property_id without
        // ever erroring, so the row must transfer instead.
        scheduled_services: { referencingVisits: [{ id: 'visit-1', customer_id: LOSER }] },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    // Transferred, never deleted: the appointment keeps its property link
    // and the address rides back to its owner.
    expect(state.propertyDeleted).toBe(null);
    expect(state.propertyTransferred.where).toEqual({ id: 'prop-9', customer_id: WINNER });
    expect(state.propertyTransferred.payload.customer_id).toBe(LOSER);
    expect(result.repointedBack['customer_properties.linked_property_transferred']).toBe(1);
    expect(result.repointedBack['customer_properties.linked_property_removed']).toBeUndefined();
    // r5 lock order: the property row is locked FOR UPDATE before the visit
    // probe, and the probe itself locks the referencing visits — a booking
    // inserted between probe and delete/transfer must block on the property
    // lock, never slip through to be property-stripped by the SET NULL FK.
    expect(state.propertyLock).toEqual({ where: { id: 'prop-9', customer_id: WINNER }, forUpdate: true });
    expect(state.visitProbe).toEqual({ forUpdate: true });
  });

  it('refuses (409) when a WINNER-owned post-merge appointment references the linked property (transfer would strand it)', async () => {
    const journal = baseJournal();
    journal.evidence = { via: 'admin_link_as_property' };
    journal.repointed_ids.linked_property_id = 'prop-9';
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        // Booked for the WINNER after the merge, absent from the journal —
        // moving the property to the loser would leave the visit's customer
        // and property on different accounts.
        scheduled_services: { referencingVisits: [{ id: 'visit-new', customer_id: WINNER }] },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/appointment.*would not belong to the restored customer/) });
    // The refusal throw rolls the transaction back — journal never stamped,
    // property neither transferred nor deleted.
    expect(state.journalUpdate).toBe(null);
    expect(state.propertyTransferred).toBe(null);
    expect(state.propertyDeleted).toBe(null);
  });

  it('refuses (409) when a JOURNALED referencing visit drifted to a THIRD customer (the skip path) — the transfer would strand it', async () => {
    const journal = baseJournal();
    journal.evidence = { via: 'admin_link_as_property' };
    journal.repointed_ids.linked_property_id = 'prop-9';
    // visit-1 is journaled but no longer on the winner (rows_changed skip
    // path): the reverse repoint leaves it where it drifted, so after the
    // undo it would reference a property on someone else's account.
    journal.repointed_ids.tables['scheduled_services.customer_id'] = ['visit-1'];
    const THIRD = 'dddddddd-0000-0000-0000-000000000009';
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        scheduled_services: {
          stillOnWinner: [],
          referencingVisits: [{ id: 'visit-1', customer_id: THIRD }],
        },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/would not belong to the restored customer/) });
    expect(state.journalUpdate).toBe(null);
    expect(state.propertyTransferred).toBe(null);
  });

  it('still TRANSFERS when the only referencing visits are in the journaled repoint set (they move back anyway)', async () => {
    const journal = baseJournal();
    journal.evidence = { via: 'admin_link_as_property' };
    journal.repointed_ids.linked_property_id = 'prop-9';
    // visit-1 is journaled: it was the loser's, repointed by the merge, and
    // the undo moved it back BEFORE this probe runs — so it reads
    // loser-owned here and must NOT refuse the transfer.
    journal.repointed_ids.tables['scheduled_services.customer_id'] = ['visit-1'];
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        scheduled_services: {
          stillOnWinner: ['visit-1'],
          referencingVisits: [{ id: 'visit-1', customer_id: LOSER }],
        },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(state.propertyTransferred.payload.customer_id).toBe(LOSER);
    expect(result.repointedBack['customer_properties.linked_property_transferred']).toBe(1);
    expect(result.repointedBack['scheduled_services.customer_id']).toBe(1);
  });

  it("restores the DERIVED transferred Stripe id on the loser (snapshot holds null — the cards' profile was derived)", async () => {
    const journal = baseJournal();
    // Neither customer row named a profile at merge time; the loser's saved
    // cards identified cus_derived and executeMerge journaled it.
    journal.loser_snapshot.stripe_customer_id = null;
    journal.repointed_ids.stripe_transferred_id = 'cus_derived';
    journal.winner_backfills = { email: 'loser.testcase@example.com', stripe_customer_id: 'cus_derived' };
    const { trx, state } = buildRevertTrx({
      journal,
      winner: { ...baseWinner(), stripe_customer_id: 'cus_derived' },
      loser: baseLoser(),
      tables: { leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] } },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(result.stripeMovedBack).toBe(true);
    expect(state.winnerPatch.stripe_customer_id).toBe(null);
    // The RECORDED id, not the snapshot's null — the repointed cards live
    // on cus_derived and the restored loser must own it.
    expect(state.loserRestore.stripe_customer_id).toBe('cus_derived');
  });

  it('refuses (409) when active email-bound artifacts were created on the backfilled email after the merge', async () => {
    const journal = baseJournal(); // winner_backfills.email = loser's email, unchanged on winner
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        // An open estimate created post-merge delivers to the merged-in
        // email — clearing the email would orphan it.
        estimates: { emailArtifacts: [{ id: 'est-new' }] },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/1 open estimate.*deliver to the merged-in email/) });
    expect(state.journalUpdate).toBe(null);
  });

  it('refuses (409) when a pending automation intent marker delivers to the backfilled email (#5154 codex P1 r7 — same as a queued run)', async () => {
    const journal = baseJournal();
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        // A pending estimate.expired marker whose payload snapshots the
        // merged-in email — the undo would otherwise clear the email and
        // the replay would mail the winner's lifecycle copy to the loser.
        email_template_automation_intents: { emailArtifacts: [{ id: 'intent-new' }] },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/1 pending automation intent.*deliver to the merged-in email/) });
    expect(state.journalUpdate).toBe(null);
  });

  it('proceeds when the only email-bound artifacts are journaled rows (pre-merge, moving back with the undo)', async () => {
    const journal = baseJournal();
    journal.repointed_ids.tables['estimates.customer_id'] = ['est-1'];
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        estimates: { stillOnWinner: ['est-1'], emailArtifacts: [{ id: 'est-1' }] },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    // Email cleared as before; the journaled estimate moved back to the
    // restored loser along with the email it delivers to.
    expect(state.winnerPatch.email).toBe(null);
    expect(result.repointedBack['estimates.customer_id']).toBe(1);
    expect(state.journalUpdate.undone_at).toBeTruthy();
  });

  it('refuses (409, zero writes) when a payment recorded against a journaled invoice is outside the journal', async () => {
    // The invoice was paid after the merge: the repoint loop would move the
    // invoice back to the restored customer while the payment that settled
    // it stays winner-owned (payments key on customer_id; this one is
    // unjournaled). Probed in the PRE-WRITE pass so ordering can't defeat it.
    const { trx, state } = buildRevertTrx({
      journal: baseJournal(),
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        payments: { invoiceChildren: [{ id: 'pay-new' }] },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/payment\(s\) recorded against this merge's invoices/) });
    // Zero writes: the refusal happened before any repoint.
    expect(state.repointedBack).toHaveLength(0);
    expect(state.journalUpdate).toBe(null);
  });

  it('refuses when a credit-ledger entry outside the journal keys on a journaled invoice', async () => {
    const { trx, state } = buildRevertTrx({
      journal: baseJournal(),
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        customer_credit_ledger: { invoiceChildren: [{ id: 'led-new' }] },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/credit-ledger entr\(ies\) recorded against this merge's invoices/) });
    expect(state.repointedBack).toHaveLength(0);
  });

  it("a clean journaled invoice (no unjournaled children, untouched) still reverts", async () => {
    const journal = baseJournal();
    journal.repointed_ids.tables['payments.customer_id'] = ['pay-1'];
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        // The only child payment is the journaled one — it moves back with
        // the invoice, so nothing is separated.
        payments: { stillOnWinner: ['pay-1'], invoiceChildren: [{ id: 'pay-1' }] },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(result.repointedBack['invoices.customer_id']).toBe(1);
    expect(result.repointedBack['payments.customer_id']).toBe(1);
    expect(state.journalUpdate.undone_at).toBeTruthy();
  });

  it('refuses when a JOURNALED financial row itself was updated since the merge (drift on state about to move back)', async () => {
    const { trx, state } = buildRevertTrx({
      journal: baseJournal(),
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: {
          stillOnWinner: ['inv-1'],
          // Still winner-owned, but touched after the merge (04:00).
          verifiedRows: [{ id: 'inv-1', updated_at: '2026-07-30T09:00:00Z' }],
        },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/invoices row\(s\) recorded by this merge were updated after it/) });
    expect(state.repointedBack).toHaveLength(0);
    expect(state.journalUpdate).toBe(null);
  });

  it("restores the winner's self-referral cleared by the merge; an operator-set referrer stays and reports", async () => {
    const journal = baseJournal();
    journal.repointed_ids.winner_prior_values = { referred_by_customer_id: LOSER };
    const ok = buildRevertTrx({
      journal,
      winner: { ...baseWinner(), referred_by_customer_id: null }, // still the merge-written null
      loser: baseLoser(),
      tables: { leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] } },
    });
    db.transaction.mockImplementation(async (fn) => fn(ok.trx));
    await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    // The winner was referred BY the loser pre-merge — that link comes back.
    expect(ok.state.winnerPatch.referred_by_customer_id).toBe(LOSER);

    // An operator set a different referrer since: leave it, report it.
    jest.clearAllMocks();
    const THIRD = 'dddddddd-0000-0000-0000-000000000009';
    const edited = buildRevertTrx({
      journal: JSON.parse(JSON.stringify(journal)),
      winner: { ...baseWinner(), referred_by_customer_id: THIRD },
      loser: baseLoser(),
      tables: { leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] } },
    });
    db.transaction.mockImplementation(async (fn) => fn(edited.trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(edited.state.winnerPatch.referred_by_customer_id).toBeUndefined();
    expect(result.skipped).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'customers.referred_by_customer_id', reason: 'winner_value_changed_since_merge' }),
    ]));
  });

  it('REGRESSION: probes select only timestamp columns the table actually has (credit ledger has no updated_at)', async () => {
    // r9 selected updated_at from customer_credit_ledger unconditionally.
    // Postgres raises undefined_column even with zero matching rows, the
    // probe's catch turned it into a 409, and EVERY invoice-bearing merge
    // became non-revertible. The stub raises the same error, so this
    // reverts cleanly only while each probe respects the per-table map.
    const journal = baseJournal();
    journal.repointed_ids.tables['customer_credit_ledger.customer_id'] = ['led-1'];
    journal.repointed_ids.tables['customer_discounts.customer_id'] = ['disc-1'];
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        // Directly journaled rows on both created_at-only financial tables:
        // the generic verifier had the same defect.
        customer_credit_ledger: { stillOnWinner: ['led-1'], ledgerSums: { [WINNER]: 0, [LOSER]: 0 } },
        customer_discounts: { stillOnWinner: ['disc-1'] },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(result.repointedBack['customer_credit_ledger.customer_id']).toBe(1);
    expect(result.repointedBack['customer_discounts.customer_id']).toBe(1);
    expect(state.journalUpdate.undone_at).toBeTruthy();
  });

  it('refuses when a journaled VISIT minted an invoice after the merge (completion billing)', async () => {
    const journal = baseJournal();
    journal.repointed_ids.tables['scheduled_services.customer_id'] = ['visit-1'];
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: {
          stillOnWinner: ['inv-1'],
          // Billed from the moved visit AFTER the merge, unjournaled:
          // invoices.scheduled_service_id is a real column (20260420000002).
          mintedFromVisits: [{ id: 'inv-minted', created_at: '2026-07-30T09:00:00Z' }],
        },
        scheduled_services: { stillOnWinner: ['visit-1'] },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/invoice\(s\) billed from this merge's appointments/) });
    expect(state.repointedBack).toHaveLength(0);
    expect(state.journalUpdate).toBe(null);
  });

  it('refuses when a SECURE-CARD REQUEST exists for a journaled visit outside the journal (r28 P0 — /secure token would split from its appointment)', async () => {
    const journal = baseJournal();
    journal.repointed_ids.tables['scheduled_services.customer_id'] = ['visit-1'];
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        scheduled_services: { stillOnWinner: ['visit-1'] },
        appointment_card_requests: {
          // Minted with the winner's customer_id after the merge — the
          // /secure/:token page resolves payer/cards through THIS row.
          fromVisits: [{ id: 'card-req-1', created_at: '2026-07-30T09:00:00Z' }],
        },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/secure-card request/) });
    expect(state.repointedBack).toHaveLength(0);
    expect(state.journalUpdate).toBe(null);
  });

  it('refuses when a JOURNALED VISIT itself was updated since the merge (completion is an update)', async () => {
    const journal = baseJournal();
    journal.repointed_ids.tables['scheduled_services.customer_id'] = ['visit-1'];
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        scheduled_services: {
          stillOnWinner: ['visit-1'],
          verifiedRows: [{ id: 'visit-1', updated_at: '2026-07-30T09:00:00Z' }],
        },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/scheduled_services row\(s\) recorded by this merge were updated after it/) });
    expect(state.journalUpdate).toBe(null);
  });

  it('refuses when the transferred Stripe profile was CHARGED since the merge (no new card involved)', async () => {
    // A loser-only profile transferred to a card-less winner can still be
    // invoiced and paid on that profile — no payment_methods row is ever
    // written, so the new-card guard sees nothing while the profile
    // accumulates the KEPT customer's transaction history.
    const journal = baseJournal(); // stripe_transferred_id 'cus_only', still on winner
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: {
          stillOnWinner: ['inv-1'],
          // inv-1 is journaled (the loser's, moving back); inv-charged was
          // raised on the kept customer after the merge.
          probeRows: [{ id: 'inv-1' }, { id: 'inv-charged', created_at: '2026-07-30T09:00:00Z' }],
        },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/while it held the transferred Stripe profile/) });
    expect(state.repointedBack).toHaveLength(0);
    expect(state.journalUpdate).toBe(null);
  });

  it('the billing-activity gate matches NEW rows by ID-SET difference, never by transaction timestamps (r23)', async () => {
    // A payment transaction that STARTED before the merge, blocked on the
    // merge's customer row lock, and committed after carries a PRE-merge
    // created_at (now() = trx start). The journal's under-lock id snapshot
    // is the only exact signal: a row outside it (and outside the journal)
    // is post-merge, whatever its timestamps say.
    const journal = baseJournal();
    journal.repointed_ids.winner_premerge_billing_ids = { invoices: ['inv-pre'], payments: [] };
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: {
          stillOnWinner: ['inv-1'],
          // inv-race: PRE-merge timestamp, NOT in the snapshot — the racing
          // insert the timestamp heuristic wrongly exempted. inv-pre is in
          // the snapshot and untouched — exempt (r25: a snapshotted row
          // MUTATED post-merge is pinned separately below).
          probeRows: [{ id: 'inv-1' }, { id: 'inv-pre', created_at: '2026-07-01T00:00:00Z' }, { id: 'inv-race', created_at: '2026-07-29T00:00:00Z' }],
        },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/since the merge while it held the transferred Stripe profile/) });
    expect(state.journalUpdate).toBe(null);
  });

  it('an over-cap billing snapshot (null) fails closed — the profile return is unverifiable (r23)', async () => {
    const journal = baseJournal();
    journal.repointed_ids.winner_premerge_billing_ids = { invoices: null, payments: [] };
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'], probeRows: [{ id: 'inv-1' }] },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/too numerous to snapshot/) });
    expect(state.journalUpdate).toBe(null);
  });

  it('an inherited address reverts as ONE tuple — an operator-edited member preserves the whole address (r27)', async () => {
    // The forward merge backfills the address atomically; clearing the
    // unchanged members around an operator's ZIP correction would strand
    // a ZIP with no street for dispatch to resolve against.
    const journal = baseJournal();
    journal.winner_backfills = {
      ...journal.winner_backfills,
      address_line1: '9 Inherited Way', city: 'Sampletown', zip: '00009',
    };
    const { trx, state } = buildRevertTrx({
      journal,
      winner: { ...baseWinner(), address_line1: '9 Inherited Way', city: 'Sampletown', zip: '34209' }, // operator fixed the ZIP
      loser: baseLoser(),
      tables: { leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] } },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(state.winnerPatch.address_line1).toBeUndefined();
    expect(state.winnerPatch.city).toBeUndefined();
    expect(state.winnerPatch.zip).toBeUndefined();
    const skippedKeys = result.skipped.map((sk) => sk.key);
    expect(skippedKeys).toEqual(expect.arrayContaining([
      'customers.address_line1', 'customers.city', 'customers.zip',
    ]));
  });

  it('refuses the profile return while a saved-card charge attempt is unresolved (r27)', async () => {
    const journal = baseJournal();
    journal.repointed_ids.winner_premerge_billing_ids = { invoices: ['inv-pre'], payments: [] };
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'], probeRows: [{ id: 'inv-1' }, { id: 'inv-pre', created_at: '2026-07-01T00:00:00Z' }] },
        stripe_invoice_charge_attempts: { countQueue: [{ n: 1 }] },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/charge attempt.*unresolved|unresolved.*charge/) });
    expect(state.journalUpdate).toBe(null);
  });

  it('a SNAPSHOTTED pre-merge invoice MUTATED since the merge still refuses the profile return (r25)', async () => {
    // The id set exempts pre-existing rows from the NEW-row check, but a
    // pre-existing invoice can have the transferred profile attached to
    // its PaymentIntent post-merge with no new row yet — mutation
    // detection (updated_at) must survive alongside the id set.
    const journal = baseJournal();
    journal.repointed_ids.winner_premerge_billing_ids = { invoices: ['inv-pre'], payments: [] };
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: {
          stillOnWinner: ['inv-1'],
          probeRows: [{ id: 'inv-1' }, { id: 'inv-pre', created_at: '2026-07-01T00:00:00Z', updated_at: '2026-07-30T09:00:00Z' }],
        },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/transferred Stripe profile/) });
    expect(state.journalUpdate).toBe(null);
  });

  it("a transferred profile with only PRE-MERGE winner billing still reverts (sinceOnly)", async () => {
    const journal = baseJournal();
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: {
          stillOnWinner: ['inv-1'],
          probeRows: [{ id: 'inv-own', created_at: '2026-07-01T00:00:00Z' }],
        },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(result.stripeMovedBack).toBe(true);
    expect(state.journalUpdate.undone_at).toBeTruthy();
  });

  it('refuses when a NEW recipient_optin row appeared since the merge (a missing row reads as "allowed to text")', async () => {
    const { trx, state } = buildRevertTrx({
      journal: baseJournal(),
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        // Composite PK (customer_id, phone_key) — never journalable
        // per-row, so time is the only signal. Created after the merge.
        recipient_optin: { rows: [{ customer_id: WINNER, created_at: '2026-07-30T09:00:00Z' }] },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/recipient opt-in record\(s\) were created or updated since the merge/) });
    expect(state.repointedBack).toHaveLength(0);
    expect(state.journalUpdate).toBe(null);
  });

  it("refuses when an on-location contact's notification choices row appeared since the merge (a missing row reads as \"whatever the account sends\") — codex #6363 r12", async () => {
    const { trx, state } = buildRevertTrx({
      journal: baseJournal(),
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        service_contact_notification_prefs: { rows: [{ customer_id: WINNER, created_at: '2026-07-30T09:00:00Z' }] },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/contact notification choice\(s\) were created or updated since the merge/) });
    expect(state.repointedBack).toHaveLength(0);
    expect(state.journalUpdate).toBe(null);
  });

  it("the winner's own PRE-MERGE opt-in rows do not block the undo", async () => {
    const { trx, state } = buildRevertTrx({
      journal: baseJournal(),
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        recipient_optin: { rows: [{ customer_id: WINNER, created_at: '2026-07-01T00:00:00Z' }] },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(result.skipped).toHaveLength(0);
    expect(state.journalUpdate.undone_at).toBeTruthy();
  });

  it('refuses when a payment PLAN was created against a journaled invoice after the merge (plan creation never touches the invoice)', async () => {
    // admin-invoices locks but does not UPDATE the invoice when creating a
    // plan, so neither the invoice-drift check nor payment_plans' own
    // financial membership sees it — yet the plan governs the invoice's
    // collection path wherever the invoice lands after the undo.
    const { trx, state } = buildRevertTrx({
      journal: baseJournal(),
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        payment_plans: { invoiceChildren: [{ id: 'plan-new', created_at: '2026-07-30T09:00:00Z' }] },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/payment plan\(s\) recorded against this merge's invoices/) });
    expect(state.repointedBack).toHaveLength(0);
    expect(state.journalUpdate).toBe(null);
  });

  it('refuses when a journaled CONTRACT was signed/cancelled after the merge (terminal transitions are activity)', async () => {
    const journal = baseJournal();
    journal.repointed_ids.tables['customer_contracts.customer_id'] = ['ct-1'];
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        customer_contracts: {
          stillOnWinner: ['ct-1'],
          // Signed after the merge — the terminal transition updates the row
          // (and the identity-surface probes exclude terminal statuses, so
          // only this activity check can see it).
          verifiedRows: [{ id: 'ct-1', updated_at: '2026-07-30T09:00:00Z' }],
        },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/customer_contracts row\(s\) recorded by this merge were updated after it/) });
    expect(state.repointedBack).toHaveLength(0);
    expect(state.journalUpdate).toBe(null);
  });

  it('refuses on unjournaled contract EVENTS keyed to a journaled contract (the audit trail of a post-merge signing)', async () => {
    const journal = baseJournal();
    journal.repointed_ids.tables['customer_contracts.customer_id'] = ['ct-1'];
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        customer_contracts: { stillOnWinner: ['ct-1'] },
        customer_contract_events: { fromContracts: [{ id: 'ev-new', created_at: '2026-07-30T09:00:00Z' }] },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/contract event\(s\) recorded against this merge's contracts/) });
    expect(state.journalUpdate).toBe(null);
  });

  it('a journaled contract with only its own journaled events still reverts', async () => {
    const journal = baseJournal();
    journal.repointed_ids.tables['customer_contracts.customer_id'] = ['ct-1'];
    journal.repointed_ids.tables['customer_contract_events.customer_id'] = ['ev-1'];
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        customer_contracts: { stillOnWinner: ['ct-1'] },
        customer_contract_events: {
          stillOnWinner: ['ev-1'],
          fromContracts: [{ id: 'ev-1', created_at: '2026-07-01T00:00:00Z' }],
        },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(result.repointedBack['customer_contracts.customer_id']).toBe(1);
    expect(state.journalUpdate.undone_at).toBeTruthy();
  });

  it('refuses when a journaled ESTIMATE was accepted after the merge (its updated_at moved)', async () => {
    const journal = baseJournal();
    journal.repointed_ids.tables['estimates.customer_id'] = ['est-1'];
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        estimates: {
          stillOnWinner: ['est-1'],
          verifiedRows: [{ id: 'est-1', updated_at: '2026-07-30T09:00:00Z' }],
        },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/estimates row\(s\) recorded by this merge were updated after it/) });
    expect(state.repointedBack).toHaveLength(0);
    expect(state.journalUpdate).toBe(null);
  });

  it('home note: a note that moved with the merge and was edited afterwards blocks the undo; an untouched one moves back', async () => {
    const edited = baseJournal();
    edited.repointed_ids.tables['home_notes.customer_id'] = ['note-1'];
    const refused = buildRevertTrx({
      journal: edited,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        home_notes: { stillOnWinner: ['note-1'], verifiedRows: [{ id: 'note-1', updated_at: '2026-07-30T09:00:00Z' }] },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(refused.trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/home_notes row\(s\) recorded by this merge were updated after it/) });
    expect(refused.state.repointedBack).toHaveLength(0);

    const untouched = baseJournal();
    untouched.repointed_ids.tables['home_notes.customer_id'] = ['note-1'];
    const ok = buildRevertTrx({
      journal: untouched,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        home_notes: { stillOnWinner: ['note-1'], verifiedRows: [{ id: 'note-1', created_at: '2026-06-01T00:00:00Z', updated_at: '2026-06-01T00:00:00Z' }] },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(ok.trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(result.repointedBack['home_notes.customer_id']).toBe(1);
  });

  it("refuses on each unjournaled child an accepted estimate mints (card hold, deposit, booked visit)", async () => {
    // No email/name/billing backfill is being cleared here — only these
    // probes stand between the undo and a split-apart acceptance.
    const cases = [
      ['estimate_card_holds', 'card hold\\(s\\)'],
      ['estimate_deposits', 'deposit\\(s\\)'],
      ['scheduled_services', 'booked appointment\\(s\\)'],
    ];
    for (const [table, label] of cases) {
      jest.clearAllMocks();
      const journal = baseJournal();
      journal.repointed_ids.tables['estimates.customer_id'] = ['est-1'];
      const { trx, state } = buildRevertTrx({
        journal,
        winner: baseWinner(),
        loser: baseLoser(),
        tables: {
          leads: { stillOnWinner: ['lead-1', 'lead-2'] },
          invoices: { stillOnWinner: ['inv-1'] },
          estimates: { stillOnWinner: ['est-1'] },
          [table]: { fromEstimates: [{ id: `${table}-new`, created_at: '2026-07-30T09:00:00Z' }] },
        },
      });
       
      db.transaction.mockImplementation(async (fn) => fn(trx));
      await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
        .rejects.toMatchObject({
          statusCode: 409,
          message: expect.stringMatching(new RegExp(`${label} created from this merge's estimates`)),
        });
      expect(state.repointedBack).toHaveLength(0);
      expect(state.journalUpdate).toBe(null);
    }
  });

  it('a journaled estimate with no unjournaled children still reverts', async () => {
    const journal = baseJournal();
    journal.repointed_ids.tables['estimates.customer_id'] = ['est-1'];
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        estimates: { stillOnWinner: ['est-1'] },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(result.repointedBack['estimates.customer_id']).toBe(1);
    expect(state.journalUpdate.undone_at).toBeTruthy();
  });

  it('refuses clearing an inherited NAME backfill when name-bearing surfaces show activity (email untouched)', async () => {
    const journal = baseJournal();
    // The winner kept its OWN email — only the name was inherited, so the
    // email guard never fires and the name surfaces need their own pass.
    journal.winner_backfills = { first_name: 'Loser', last_name: 'Testcase' };
    const { trx, state } = buildRevertTrx({
      journal,
      winner: { ...baseWinner(), first_name: 'Loser', last_name: 'Testcase', email: 'winner.own@example.com' },
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        // A queued template send whose stored payload renders the greeting
        // from the inherited name (customer-contact-fanout's registry).
        email_template_automation_runs: { emailArtifacts: [{ id: 'run-new' }] },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/queued template send\(s\).*addressed to the merged-in name/) });
    expect(state.journalUpdate).toBe(null);
  });

  it('clears an inherited name normally when the name surfaces are quiet', async () => {
    const journal = baseJournal();
    journal.winner_backfills = { first_name: 'Loser' };
    const { trx, state } = buildRevertTrx({
      journal,
      winner: { ...baseWinner(), first_name: 'Loser', email: 'winner.own@example.com' },
      loser: baseLoser(),
      tables: { leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] } },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(state.winnerPatch.first_name).toBe(null);
    expect(result.skipped).toHaveLength(0);
  });

  it('refuses when a JOURNALED email-bound row was UPDATED since the merge (activity on state about to move back)', async () => {
    const journal = baseJournal();
    journal.repointed_ids.tables['estimates.customer_id'] = ['est-1'];
    const { trx } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        estimates: {
          stillOnWinner: ['est-1'],
          // Journaled, but touched after the merge (created 07-30 04:00).
          emailArtifacts: [{ id: 'est-1', updated_at: '2026-07-30T09:00:00Z' }],
        },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/1 open estimate.*deliver to the merged-in email/) });
  });

  it('refuses on an OLD unjournaled email-bound row — soft-pointer writers update in place, so age proves nothing', async () => {
    const journal = baseJournal();
    const { trx } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        // Pre-merge created_at (07-01) — the r4 created_at cut would have
        // let this slide even though /capture-intent can have re-pointed
        // its contact fields at the merged-in email afterwards.
        booking_intents: { emailArtifacts: [{ id: 'bi-old', created_at: '2026-07-01T00:00:00Z' }] },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/pending booking follow-up.*deliver to the merged-in email/) });
  });

  it("PROCEEDS when a THIRD live customer shares the loser's email — shared addresses are supported, the lock still serializes (r29)", async () => {
    // customers.email is deliberately non-unique (20260417000010 —
    // spouses/shared household accounts). The pre-r29 refusal made a merge
    // permanently irreversible merely because the loser already shared its
    // address; now the advisory serialization stays (the probe still runs
    // under the customer-email lock) but another holder never blocks the
    // restore.
    const { trx, state } = buildRevertTrx({
      journal: baseJournal(),
      winner: baseWinner(),
      loser: baseLoser(),
      tables: { leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] } },
      emailClaimant: { id: 'dddddddd-0000-0000-0000-000000000009' },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    // The restore happened WITH the shared address.
    expect(state.loserRestore.email).toBe('loser.testcase@example.com');
    expect(state.journalUpdate.undone_at).toBeTruthy();
    // The probe still ran under the lock and still excludes BOTH merge
    // participants — the winner holds the address only via this merge.
    expect(state.emailClaimLockedFirst).toBe(true);
    expect(state.emailClaimProbe.notIn[1]).toEqual([LOSER, WINNER]);
    expect(result.skipped).toEqual([]);
  });

  it('refuses (409, zero writes) when the winner spent below a cache-only credit the merge moved', async () => {
    // Legacy/cache-only balance (no ledger rows journaled): the winner has
    // since spent below it, so the loser cannot be revived WITH its credit.
    // Reporting a skip used to complete the undo — reviving the customer
    // without its money while the remainder stayed on the winner.
    const journal = baseJournal();
    journal.loser_snapshot.account_credits = 25.5;
    const { trx, state } = buildRevertTrx({
      journal,
      winner: { ...baseWinner(), account_credits: 10 }, // below the 25.50 moved
      loser: baseLoser(),
      tables: { leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] } },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/balance has fallen below the credit this merge moved/) });
    expect(state.loserRestore).toBe(null);
    expect(state.journalUpdate).toBe(null);
  });

  it('restores a cache-only credit normally when the winner still holds it', async () => {
    const journal = baseJournal();
    journal.loser_snapshot.account_credits = 25.5;
    const { trx, state } = buildRevertTrx({
      journal,
      winner: { ...baseWinner(), account_credits: 65.5 },
      loser: baseLoser(),
      tables: { leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] } },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(result.creditsMovedBack).toBe(25.5);
    expect(state.loserRestore.account_credits).toBe(25.5);
    expect(state.decremented).toEqual(['account_credits', 25.5]);
  });

  it('takes the normalized-email advisory lock BEFORE the claim check (serializes against email writers)', async () => {
    const { trx, state } = buildRevertTrx({
      journal: baseJournal(),
      winner: baseWinner(),
      loser: baseLoser(),
      tables: { leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] } },
      emailClaimant: null,
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    // customers.email has no unique constraint, so only this shared lock
    // keeps the claim check honest between its read and the commit. Same
    // key derivation as the Customer 360 edit and the IB update_customer
    // tool: 'customer-email:' || lower(trim(email)).
    const lockCall = state.rawCalls.find(([sql, bindings]) => String(sql).includes('pg_advisory_xact_lock')
      && Array.isArray(bindings) && String(bindings[0]).startsWith('customer-email:'));
    expect(lockCall).toBeTruthy();
    expect(lockCall[1][0]).toBe('customer-email:loser.testcase@example.com');
    // ORDERING: the lock is taken BEFORE the claim probe runs.
    const lockIdx = state.rawCalls.indexOf(lockCall);
    expect(lockIdx).toBeGreaterThanOrEqual(0);
    expect(state.emailClaimProbe).toBeTruthy();
    expect(state.emailClaimLockedFirst).toBe(true);
  });

  it('restores normally when nobody else claims the email (the claim probe finds no row)', async () => {
    const { trx, state } = buildRevertTrx({
      journal: baseJournal(),
      winner: baseWinner(),
      loser: baseLoser(),
      tables: { leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] } },
      emailClaimant: null,
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(state.loserRestore.email).toBe('loser.testcase@example.com');
    expect(state.journalUpdate.undone_at).toBeTruthy();
    expect(result.skipped).toHaveLength(0);
  });

  it('still refuses if a unique constraint is ever restored (belt-and-braces 23505 path)', async () => {
    const { trx, state } = buildRevertTrx({
      journal: baseJournal(),
      winner: baseWinner(),
      loser: baseLoser(),
      tables: { leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] } },
      loserEmailConflict: true, // simulates a re-added unique index
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/email address is now used by another live customer/) });
    expect(state.journalUpdate).toBe(null);
  });

  it('refuses billing-identity clears when winner billing artifacts were created/updated since the merge (activity gate)', async () => {
    const journal = baseJournal();
    // No transferred Stripe profile here — this pins the BILLING-IDENTITY
    // gate specifically, isolated from the r12 charged-profile refusal
    // (which would otherwise fire first on the same probe rows).
    journal.repointed_ids.stripe_transferred_id = null;
    journal.repointed_ids.stripe_derived_from = null;
    journal.winner_backfills = { billing_mode: 'per_application', per_application_fee: '65.00' };
    const { trx, state } = buildRevertTrx({
      journal,
      winner: { ...baseWinner(), billing_mode: 'per_application', per_application_fee: '65.00' },
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: {
          stillOnWinner: ['inv-1'],
          // inv-1 is journaled and untouched; inv-new was created after the
          // merge under the inherited billing identity.
          probeRows: [{ id: 'inv-1' }, { id: 'inv-new', created_at: '2026-07-30T09:00:00Z' }],
        },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/invoices row\(s\) were created or updated since the merge/) });
    expect(state.journalUpdate).toBe(null);
  });

  it("winner's own PRE-MERGE billing artifacts do not block the clear (sinceOnly) — the gate targets post-merge activity", async () => {
    const journal = baseJournal();
    journal.winner_backfills = { ...journal.winner_backfills, payer_id: 5 };
    const { trx, state } = buildRevertTrx({
      journal,
      winner: { ...baseWinner(), payer_id: 5 },
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: {
          stillOnWinner: ['inv-1'],
          // Unjournaled but created BEFORE the merge — the winner's own
          // history under its own identity.
          probeRows: [{ id: 'inv-own', created_at: '2026-07-01T00:00:00Z' }],
        },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(state.winnerPatch.payer_id).toBe(null);
    expect(result.skipped).toHaveLength(0);
  });

  it('reconciles withdrawn packet invoices on both records when the undo removes the inherited payer', async () => {
    // The merge withdrew every packet invoice the inherited payer took over
    // (stamp, billing hold, payer alert). An undo that hands the debt back to
    // self-pay must release them or their send and payment rails stay blocked
    // forever (codex r25 P2). Run after BOTH the winner patch and the loser
    // restore, and for both records — the loser's invoices moved back to it
    // during the un-repoint.
    const journal = baseJournal();
    journal.winner_backfills = { ...journal.winner_backfills, payer_id: 5 };
    const { trx, state } = buildRevertTrx({
      journal,
      winner: { ...baseWinner(), payer_id: 5 },
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'], probeRows: [{ id: 'inv-1' }] },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(state.winnerPatch.payer_id).toBe(null);
    expect(reconcileWithdrawn).toHaveBeenCalledWith(trx, { customerId: WINNER });
    expect(reconcileWithdrawn).toHaveBeenCalledWith(trx, { customerId: LOSER });

    // The OPPOSITE merge direction (audit P1): a payer-linked winner absorbing
    // a self-pay loser withdraws the loser's invoices while writing no
    // backfill, so the winner's payer never changes — the restored loser still
    // has to be reconciled or its returned invoices stay stamped.
    reconcileWithdrawn.mockClear();
    const { trx: winnerPayer } = buildRevertTrx({
      journal: baseJournal(),
      winner: { ...baseWinner(), payer_id: 5 },
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'], probeRows: [{ id: 'inv-1' }] },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(winnerPayer));
    await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(reconcileWithdrawn).toHaveBeenCalledWith(winnerPayer, { customerId: LOSER });
    expect(reconcileWithdrawn).not.toHaveBeenCalledWith(winnerPayer, { customerId: WINNER });

    // An undo that leaves Bill-To alone still releases the restored loser.
    reconcileWithdrawn.mockClear();
    const { trx: noPayer } = buildRevertTrx({
      journal: baseJournal(),
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'], probeRows: [{ id: 'inv-1' }] },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(noPayer));
    await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(reconcileWithdrawn).toHaveBeenCalledWith(noPayer, { customerId: LOSER });
    expect(reconcileWithdrawn).not.toHaveBeenCalledWith(noPayer, { customerId: WINNER });
  });

  it('refuses (409) on unjournaled payment_method_consents tied to a returned card; journaled consents pass', async () => {
    const journal = baseJournal();
    journal.repointed_ids.tables['payment_methods.customer_id'] = ['pm-1'];
    journal.repointed_ids.payment_method_flags = { 'pm-1': { is_default: false, autopay_enabled: false } };
    const cfgWith = (consentRows, extraTables = {}) => ({
      journal: JSON.parse(JSON.stringify(journal)),
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        payment_methods: {
          stillOnWinner: ['pm-1'],
          winnerCards: [{ id: 'pm-1', stripe_customer_id: 'cus_only' }],
        },
        payment_method_consents: { rows: consentRows },
        ...extraTables,
      },
    });
    // Unjournaled consent captured post-merge for the winner on the card →
    // refuse (immutable authorization bound to customer+method).
    const bad = buildRevertTrx(cfgWith([{ id: 'cons-new' }]));
    db.transaction.mockImplementation(async (fn) => fn(bad.trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/consent record\(s\) tied to the returned card/) });
    expect(bad.state.journalUpdate).toBe(null);

    // The loser's own journaled consent moves back with everything else.
    jest.clearAllMocks();
    const okCfg = cfgWith([{ id: 'cons-1' }]);
    okCfg.journal.repointed_ids.tables['payment_method_consents.customer_id'] = ['cons-1'];
    okCfg.tables.payment_method_consents.rows = [{ id: 'cons-1' }];
    okCfg.tables.payment_method_consents.stillOnWinner = ['cons-1'];
    const ok = buildRevertTrx(okCfg);
    db.transaction.mockImplementation(async (fn) => fn(ok.trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(result.repointedBack['payment_methods.customer_id']).toBe(1);
    expect(ok.state.journalUpdate.undone_at).toBeTruthy();
  });

  it('Stripe derivation side attribution: winner/both-derived stays with the winner; returned cards on it REFUSE; pre-upgrade journals with cards REFUSE', async () => {
    const build = (derivedFrom, { withCards = true, deleteKey = false } = {}) => {
      const journal = baseJournal();
      journal.loser_snapshot.stripe_customer_id = null;
      journal.repointed_ids.stripe_transferred_id = 'cus_derived';
      journal.winner_backfills = { stripe_customer_id: 'cus_derived' };
      if (deleteKey) delete journal.repointed_ids.stripe_derived_from;
      else journal.repointed_ids.stripe_derived_from = derivedFrom;
      if (withCards) {
        journal.repointed_ids.tables['payment_methods.customer_id'] = ['pm-1'];
        journal.repointed_ids.payment_method_flags = { 'pm-1': { is_default: false, autopay_enabled: false } };
      }
      return buildRevertTrx({
        journal,
        winner: { ...baseWinner(), email: null, stripe_customer_id: 'cus_derived' },
        loser: baseLoser(),
        tables: {
          leads: { stillOnWinner: ['lead-1', 'lead-2'] },
          invoices: { stillOnWinner: ['inv-1'] },
          ...(withCards ? {
            payment_methods: {
              stillOnWinner: ['pm-1'],
              winnerCards: [{ id: 'pm-1', stripe_customer_id: 'cus_derived' }],
            },
          } : {}),
        },
      });
    };
    // winner-derived + returned cards → refuse.
    const w = build('winner');
    db.transaction.mockImplementation(async (fn) => fn(w.trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/identified from the kept customer's own saved cards/) });

    // both-derived is winner-involved (conservative) → same refusal.
    jest.clearAllMocks();
    const b = build('both');
    db.transaction.mockImplementation(async (fn) => fn(b.trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409 });

    // winner-derived with NO returned cards: the id stays with the winner
    // (skip-reported), the loser restores without it.
    jest.clearAllMocks();
    const noCards = build('winner', { withCards: false });
    db.transaction.mockImplementation(async (fn) => fn(noCards.trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(result.stripeMovedBack).toBe(false);
    expect(noCards.state.winnerPatch?.stripe_customer_id).toBeUndefined();
    expect(noCards.state.loserRestore.stripe_customer_id).toBeUndefined();
    expect(result.skipped).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'customers.stripe_customer_id', reason: 'stripe_profile_winner_derived' }),
    ]));

    // Pre-upgrade journal (no stripe_derived_from) + returned cards →
    // attribution unknowable → refuse.
    jest.clearAllMocks();
    const pre = build(null, { deleteKey: true });
    db.transaction.mockImplementation(async (fn) => fn(pre.trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/predates Stripe-derivation records/) });
  });

  it('refuses (409, zero writes) when NEW payment methods joined the transferred Stripe profile after the merge', async () => {
    // The transferred id still sits on the winner, but a card NOT in the
    // journaled repointed set is attached to it — moving the profile back
    // to the loser would strand the winner-owned card. Refuse whole.
    const journal = baseJournal();
    journal.repointed_ids.tables = { 'payment_methods.customer_id': ['pm-1'] };
    journal.repointed_ids.payment_method_flags = { 'pm-1': { is_default: true, autopay_enabled: true } };
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(), // stripe_customer_id 'cus_only' === transferred
      loser: baseLoser(),
      tables: {
        payment_methods: {
          stillOnWinner: ['pm-1'],
          winnerCards: [
            { id: 'pm-1', stripe_customer_id: 'cus_only' }, // journaled — fine
            { id: 'pm-new', stripe_customer_id: 'cus_only' }, // saved post-merge — refuse
          ],
        },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/new payment method.*strand/) });
    expect(state.repointedBack).toHaveLength(0);
    expect(state.flagRestores).toHaveLength(0);
    expect(state.journalUpdate).toBe(null);
  });

  it("exempts the winner's OWN pre-merge cards from the new-card refusal (derived-profile case) — but a genuinely new card still refuses", async () => {
    const journal = baseJournal();
    journal.loser_snapshot.stripe_customer_id = null;
    journal.repointed_ids.stripe_transferred_id = 'cus_derived';
    journal.repointed_ids.tables = { 'payment_methods.customer_id': ['pm-1'] };
    journal.repointed_ids.payment_method_flags = { 'pm-1': { is_default: false, autopay_enabled: false } };
    journal.repointed_ids.winner_premerge_pm_ids = ['pm-w1'];
    journal.winner_backfills = { email: 'loser.testcase@example.com', stripe_customer_id: 'cus_derived' };
    const winnerCfg = (cards) => ({
      journal,
      winner: { ...baseWinner(), stripe_customer_id: 'cus_derived' },
      loser: baseLoser(),
      tables: { payment_methods: { stillOnWinner: ['pm-1'], winnerCards: cards } },
    });
    // The winner's own pre-merge card on the derived profile: the undo
    // returns the winner to exactly its pre-merge state — revertible.
    const ok = buildRevertTrx(winnerCfg([
      { id: 'pm-1', stripe_customer_id: 'cus_derived' },
      { id: 'pm-w1', stripe_customer_id: 'cus_derived' },
    ]));
    db.transaction.mockImplementation(async (fn) => fn(ok.trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(result.repointedBack['payment_methods.customer_id']).toBe(1);
    expect(ok.state.journalUpdate.undone_at).toBeTruthy();

    // A card that is neither journaled nor pre-merge — saved after the
    // merge — still refuses.
    jest.clearAllMocks();
    const bad = buildRevertTrx(winnerCfg([
      { id: 'pm-1', stripe_customer_id: 'cus_derived' },
      { id: 'pm-w1', stripe_customer_id: 'cus_derived' },
      { id: 'pm-new', stripe_customer_id: 'cus_derived' },
    ]));
    db.transaction.mockImplementation(async (fn) => fn(bad.trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/new payment method/) });
    expect(bad.state.journalUpdate).toBe(null);
  });

  it("restores the loser's SHARED Stripe id from the snapshot when nothing was transferred (both rows named the same profile)", async () => {
    const journal = baseJournal();
    // Shared profile: no transfer recorded; the retire cleared the loser's
    // copy and the winner keeps the profile.
    journal.repointed_ids.stripe_transferred_id = null;
    journal.loser_snapshot.stripe_customer_id = 'cus_shared';
    journal.winner_backfills = { email: 'loser.testcase@example.com' };
    const { trx, state } = buildRevertTrx({
      journal,
      winner: { ...baseWinner(), stripe_customer_id: 'cus_shared' },
      loser: baseLoser(),
      tables: { leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] } },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    // The winner KEEPS the shared profile; the loser gets its own copy
    // back so its returned cards aren't stranded.
    expect(result.stripeMovedBack).toBe(false);
    expect(state.winnerPatch?.stripe_customer_id).toBeUndefined();
    expect(state.loserRestore.stripe_customer_id).toBe('cus_shared');
  });

  it("refuses (409, zero writes) when service_contact_notification_prefs rows were journaled count-only — a contact's missing choices row means \"whatever the account sends\" (codex #6363 r12)", async () => {
    const journal = baseJournal();
    journal.repointed_ids.tables['service_contact_notification_prefs.customer_id'] = { count: 1 };
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: { leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] } },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/service_contact_notification_prefs.*comms consent/) });
    expect(state.repointedBack).toHaveLength(0);
    expect(state.journalUpdate).toBe(null);
  });

  it('refuses (409, zero writes) when recipient_optin rows were journaled count-only — a missing consent row means "allowed to text"', async () => {
    const journal = baseJournal();
    // Composite PK (customer_id, phone_key), no id column — the merge can
    // only ever journal these count-only.
    journal.repointed_ids.tables['recipient_optin.customer_id'] = { count: 2 };
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: { leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] } },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/recipient_optin.*comms consent/) });
    expect(state.repointedBack).toHaveLength(0);
    expect(state.journalUpdate).toBe(null);
  });

  it("restores the winner's PRE-FOLD notes while still the merge-written concatenation; an edited note stays and reports", async () => {
    const journal = baseJournal();
    const foldedCrm = `Winner note\n\n[From merged duplicate ${LOSER.slice(0, 8)}]: Loser note`;
    journal.repointed_ids.winner_note_appends = {
      before: { crm_notes: 'Winner note', technician_notes: null },
      applied: { crm_notes: foldedCrm, technician_notes: 'Gate code 0000' },
    };
    const { trx, state } = buildRevertTrx({
      journal,
      winner: {
        ...baseWinner(),
        crm_notes: foldedCrm, // still the merge-written fold → prior restored
        technician_notes: 'Operator rewrote this since', // edited → stays, reported
      },
      loser: baseLoser(),
      tables: { leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] } },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(state.winnerPatch.crm_notes).toBe('Winner note');
    expect(state.winnerPatch.technician_notes).toBeUndefined();
    expect(result.skipped).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'customers.technician_notes', reason: 'winner_value_changed_since_merge' }),
    ]));
  });

  it('pre-upgrade journal without winner_note_appends: the folded text stays, no refusal (documented behavior)', async () => {
    const journal = baseJournal(); // no winner_note_appends key
    const { trx, state } = buildRevertTrx({
      journal,
      winner: { ...baseWinner(), crm_notes: 'Winner note\n\n[From merged duplicate x]: Loser note' },
      loser: baseLoser(),
      tables: { leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] } },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(state.winnerPatch?.crm_notes).toBeUndefined();
    expect(result.skipped).toHaveLength(0);
  });

  it('refuses (409) when a payment_plans row no longer belongs to the winner — the plan governs an invoice collection path', async () => {
    const journal = baseJournal();
    journal.repointed_ids.tables['payment_plans.customer_id'] = ['plan-1'];
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        payment_plans: { stillOnWinner: [] }, // moved on since the merge
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/payment_plans row/) });
    expect(state.verified).toEqual(expect.arrayContaining([
      { table: 'payment_plans', forUpdate: true },
    ]));
    expect(state.repointedBack).toHaveLength(0);
    expect(state.journalUpdate).toBe(null);
  });

  it('repoints customer_refresh_tokens back BY JTI (PK override) — the restored loser keeps its sessions', async () => {
    const journal = baseJournal();
    journal.repointed_ids.tables['customer_refresh_tokens.customer_id'] = ['tok-1', 'tok-2'];
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        customer_refresh_tokens: { stillOnWinner: ['tok-1', 'tok-2'] },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(result.repointedBack['customer_refresh_tokens.customer_id']).toBe(2);
    const entry = state.repointedBack.find((r) => r.table === 'customer_refresh_tokens');
    // Verified and repointed by the REAL key column, not a nonexistent id.
    expect(entry.pk).toBe('jti');
    expect(entry.ids).toEqual(['tok-1', 'tok-2']);
    expect(entry.payload.customer_id).toBe(LOSER);
  });

  it('pre-upgrade count-only customer_refresh_tokens journals keep the skip (sessions are not financial/consent)', async () => {
    const journal = baseJournal();
    journal.repointed_ids.tables['customer_refresh_tokens.customer_id'] = { count: 3 };
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: { leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] } },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    // Skipped and reported — a stale winner-assigned session just fails
    // rotation and forces a re-login; it never blocks the undo.
    expect(result.skipped).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'customer_refresh_tokens.customer_id', reason: 'no_row_ids_recorded' }),
    ]));
    expect(state.journalUpdate.undone_at).toBeTruthy();
  });

  it('refuses (409) when an estimate_deposits row no longer belongs to the winner — held money is all-or-nothing like invoices', async () => {
    const journal = baseJournal();
    journal.repointed_ids.tables['estimate_deposits.customer_id'] = ['dep-1'];
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        estimate_deposits: { stillOnWinner: [] }, // moved on since the merge
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/estimate_deposits row/) });
    // Financial verification runs under FOR UPDATE, and the refusal landed
    // in the pre-write verification pass.
    expect(state.verified).toEqual(expect.arrayContaining([
      { table: 'estimate_deposits', forUpdate: true },
    ]));
    expect(state.repointedBack).toHaveLength(0);
    expect(state.journalUpdate).toBe(null);
  });

  it('the email-clear refusal covers the full fanout registry — an open contract on the merged-in email refuses too', async () => {
    const journal = baseJournal();
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        invoices: { stillOnWinner: ['inv-1'] },
        // customer_contracts is in customer-email-fanout's registry but was
        // absent from the r4 three-table allowlist — the regression class
        // this pin guards.
        customer_contracts: { emailArtifacts: [{ id: 'ct-new' }] },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/1 open contract.*deliver to the merged-in email/) });
    expect(state.journalUpdate).toBe(null);
  });

  it('refuses on a post-merge card with NULL stripe linkage too — ambiguous attachment fails closed', async () => {
    const journal = baseJournal();
    journal.repointed_ids.tables = { 'payment_methods.customer_id': ['pm-1'] };
    journal.repointed_ids.payment_method_flags = { 'pm-1': { is_default: false, autopay_enabled: false } };
    const { trx } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        payment_methods: {
          stillOnWinner: ['pm-1'],
          winnerCards: [
            { id: 'pm-1', stripe_customer_id: 'cus_only' },
            { id: 'pm-null-link', stripe_customer_id: null },
          ],
        },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409 });
  });

  it('refuses (409) when payment_methods rows were journaled WITHOUT their flag records (billing continuity)', async () => {
    const journal = baseJournal();
    journal.repointed_ids.tables = { 'payment_methods.customer_id': ['pm-1'] };
    delete journal.repointed_ids.payment_method_flags;
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: { payment_methods: { stillOnWinner: ['pm-1'] } },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/default\/autopay flags/) });
    expect(state.repointedBack).toHaveLength(0);
    expect(state.journalUpdate).toBe(null);
  });

  it('removes the link-as-property row the merge created (it belongs to the restored loser again)', async () => {
    const journal = baseJournal();
    journal.evidence = { via: 'admin_link_as_property' };
    journal.repointed_ids.linked_property_id = 'prop-9';
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: { leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] } },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(state.propertyDeleted).toEqual({ id: 'prop-9', customer_id: WINNER });
    expect(result.repointedBack['customer_properties.linked_property_removed']).toBe(1);
  });

  it('transfers (never deletes) the link-as-property row when a lawn actuals ledger row froze that property (#4113)', async () => {
    const journal = baseJournal();
    journal.evidence = { via: 'admin_link_as_property' };
    journal.repointed_ids.linked_property_id = 'prop-9';
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] },
        // A completion ledger row still points at the property: the SET NULL
        // FK would silently erase the frozen reference on delete.
        lawn_protocol_service_completions: { probeRows: [{ id: 'completion-1' }] },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    const result = await dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' });
    expect(state.propertyDeleted).toBe(null);
    expect(state.propertyTransferred).toMatchObject({ where: { id: 'prop-9', customer_id: WINNER } });
    expect(result.repointedBack['customer_properties.linked_property_transferred']).toBe(1);
  });

  it('refuses the undo (zero writes) when the ledger-reference probe itself fails — an unverified read is not proof of no reference', async () => {
    const journal = baseJournal();
    journal.evidence = { via: 'admin_link_as_property' };
    journal.repointed_ids.linked_property_id = 'prop-9';
    const { trx, state } = buildRevertTrx({
      journal,
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] }, invoices: { stillOnWinner: ['inv-1'] },
        lawn_protocol_service_completions: { probeRows: null },
      },
    });
    const route = trx.getMockImplementation();
    trx.mockImplementation((table) => {
      if (table === 'lawn_protocol_service_completions') throw new Error('ledger lookup failed');
      return route(table);
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' })).rejects.toThrow('ledger lookup failed');
    expect(state.propertyDeleted).toBe(null);
    expect(state.propertyTransferred ?? null).toBe(null);
    expect(state.journalUpdate).toBe(null);
  });

  it('refuses (409) a link-as-property merge whose created property was never journaled', async () => {
    const journal = baseJournal();
    journal.evidence = { via: 'admin_link_as_property' };
    // No linked_property_id key — the post-commit journal update failed.
    const { trx, state } = buildRevertTrx({ journal, winner: baseWinner(), loser: baseLoser() });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/never recorded in the journal/) });
    expect(state.journalUpdate).toBe(null);
  });

  it('GET /merges: a PURGED winner (left-join null columns) reads revertible:false; a live winner reads true', async () => {
    // No supertest in this repo — real router on an ephemeral port, hit
    // with the built-in fetch (same pattern as public-ui-flags.test.js).
    const express = require('express');
    const journalRow = (overrides) => ({
      id: JOURNAL,
      winner_customer_id: WINNER,
      loser_customer_id: LOSER,
      tier: 'manual',
      performed_by: 'admin:test',
      created_at: '2026-07-30T04:00:00Z',
      undone_at: null,
      undone_by: null,
      loser_snapshot: JSON.stringify({ id: LOSER, first_name: 'Loser', last_name: null }),
      repointed_ids: JSON.stringify({
        version: 1,
        tables: { 'leads.customer_id': ['lead-1'] },
        stripe_transferred_id: null,
        payment_method_flags: {},
        collision_handlers: [],
      }),
      evidence: JSON.stringify({}),
      winner_first_name: 'Winner',
      winner_last_name: 'Testcase',
      winner_active: true,
      winner_deleted_at: null,
      winner_stripe_customer_id: null,
      // r8: the loser row must exist and still be merged-away.
      loser_row_id: LOSER,
      loser_row_deleted_at: '2026-07-30T04:40:00Z',
      ...overrides,
    });
    // Purged winner: the left join leaves every winner column null — the
    // old `winner_active !== false` check read that as alive and offered an
    // undo that 409s with "kept customer no longer exists".
    const purged = journalRow({
      winner_first_name: null, winner_last_name: null, winner_active: null, winner_deleted_at: null,
    });
    const live = journalRow({});
    let listRows = [purged];
    installDb((table) => {
      if (table === 'customer_merge_journal as j') return listRows;
      return [];
    });
    const app = express();
    app.use('/dup', require('../routes/admin-customer-duplicates'));
    const server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    try {
      const base = `http://127.0.0.1:${server.address().port}`;

      const resPurged = await fetch(`${base}/dup/merges`);
      expect(resPurged.status).toBe(200);
      const bodyPurged = await resPurged.json();
      expect(bodyPurged.merges[0].revertible).toBe(false);

      // Control: the identical journal with a positively-live winner IS
      // revertible — the pin bites on the null, not on the fixture.
      listRows = [live];
      const resLive = await fetch(`${base}/dup/merges`);
      expect(resLive.status).toBe(200);
      const bodyLive = await resLive.json();
      expect(bodyLive.merges[0].revertible).toBe(true);

      // r8: a PURGED loser row (left-join nulls) is not revertible — the
      // snapshot alone is not the live state revertMerge checks.
      listRows = [journalRow({ loser_row_id: null, loser_row_deleted_at: null })];
      const resPurgedLoser = await fetch(`${base}/dup/merges`);
      expect((await resPurgedLoser.json()).merges[0].revertible).toBe(false);

      // r8: a loser row that is ALREADY LIVE again (deleted_at null) has
      // nothing to undo.
      listRows = [journalRow({ loser_row_deleted_at: null })];
      const resLiveLoser = await fetch(`${base}/dup/merges`);
      expect((await resLiveLoser.json()).merges[0].revertible).toBe(false);

      // r11: winner/both-DERIVED Stripe profile + journaled loser cards —
      // revertMerge refuses unconditionally, so the UI must not offer it.
      // Pure journal data; the winner-pre-merge exemption and the journaled
      // cards mean no OTHER guard rejects this shape.
      const derivedRow = (derivedFrom) => journalRow({
        winner_stripe_customer_id: 'cus_derived',
        repointed_ids: JSON.stringify({
          version: 1,
          tables: {
            'leads.customer_id': ['lead-1'],
            'payment_methods.customer_id': ['pm-1'],
          },
          stripe_transferred_id: 'cus_derived',
          ...(derivedFrom === undefined ? {} : { stripe_derived_from: derivedFrom }),
          payment_method_flags: { 'pm-1': { is_default: false, autopay_enabled: false } },
          winner_premerge_pm_ids: ['pm-1'],
          collision_handlers: [],
        }),
      });
      for (const derivedFrom of ['winner', 'both', undefined]) {
        listRows = [derivedRow(derivedFrom)];
         
        const res = await fetch(`${base}/dup/merges`);
         
        expect((await res.json()).merges[0].revertible).toBe(false);
      }
      // Control: loser-derived with the same shape IS offered.
      listRows = [derivedRow('loser')];
      const resLoserDerived = await fetch(`${base}/dup/merges`);
      expect((await resLoserDerived.json()).merges[0].revertible).toBe(true);
    } finally {
      await new Promise((resolve) => { server.close(resolve); });
    }
  });

  it('GET /merges: LIFO mirror (r20) — an older merge with a newer non-undone sibling on the same winner reads revertible:false, fail-closed on lookup error', async () => {
    const express = require('express');
    const journalRow = (overrides = {}) => ({
      id: JOURNAL,
      winner_customer_id: WINNER,
      loser_customer_id: LOSER,
      tier: 'manual',
      performed_by: 'admin:test',
      created_at: '2026-07-30T04:00:00Z',
      undone_at: null,
      undone_by: null,
      loser_snapshot: JSON.stringify({ id: LOSER, first_name: 'Loser', last_name: null }),
      repointed_ids: JSON.stringify({
        version: 1,
        tables: { 'leads.customer_id': ['lead-1'] },
        stripe_transferred_id: null,
        payment_method_flags: {},
        collision_handlers: [],
      }),
      evidence: JSON.stringify({}),
      winner_first_name: 'Winner',
      winner_last_name: 'Testcase',
      winner_active: true,
      winner_deleted_at: null,
      winner_stripe_customer_id: null,
      loser_row_id: LOSER,
      loser_row_deleted_at: '2026-07-30T04:40:00Z',
      ...overrides,
    });
    // The newest-per-winner probe hits the UNALIASED table.
    let newestRows = [{ winner_customer_id: WINNER, max_created: '2026-07-30T04:00:00Z' }];
    let newestThrows = false;
    installDb((table) => {
      if (table === 'customer_merge_journal as j') return [journalRow()];
      if (table === 'customer_merge_journal') {
        if (newestThrows) throw new Error('lookup down');
        return newestRows;
      }
      return [];
    });
    const app = express();
    app.use('/dup', require('../routes/admin-customer-duplicates'));
    const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      // Control: this journal IS the newest for its winner → revertible.
      let body = await (await fetch(`${base}/dup/merges`)).json();
      expect(body.merges[0].revertible).toBe(true);
      // A newer non-undone merge shares the winner → greyed out, never a 409.
      newestRows = [{ winner_customer_id: WINNER, max_created: '2026-07-31T09:00:00Z' }];
      body = await (await fetch(`${base}/dup/merges`)).json();
      expect(body.merges[0].revertible).toBe(false);
      // Fail-closed: a failed newest-lookup marks the page non-revertible.
      newestThrows = true;
      body = await (await fetch(`${base}/dup/merges`)).json();
      expect(body.merges[0].revertible).toBe(false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('GET /merges: moved-preference-row mirror — a sprinkler timer or sod record entered since on a row the merge moved whole reads revertible:false, one read per page, fail-closed', async () => {
    const express = require('express');
    const X2 = { irrigation_controller_brand: 'hunter', irrigation_controller_model: 'x2', irrigation_controller_app: 'yes' };
    const EMPTY = {
      irrigation_controller_brand: null, irrigation_controller_model: null, irrigation_controller_app: null,
      sod_laid_on: null, sod_covers: null, sod_area: null, sod_rooted_on: null,
    };
    const journalRow = (recordedExtra = {}) => ({
      id: JOURNAL, winner_customer_id: WINNER, loser_customer_id: LOSER, tier: 'manual', performed_by: 'admin:test',
      created_at: '2026-07-30T04:00:00Z', undone_at: null, undone_by: null,
      loser_snapshot: JSON.stringify({ id: LOSER, first_name: 'Loser', last_name: null }),
      repointed_ids: JSON.stringify({
        version: 1,
        tables: { 'leads.customer_id': ['lead-1'], 'property_preferences.customer_id': ['pp-1'] },
        stripe_transferred_id: null, payment_method_flags: {}, collision_handlers: [],
        ...recordedExtra,
      }),
      evidence: JSON.stringify({}),
      winner_first_name: 'Winner', winner_last_name: 'Testcase', winner_active: true, winner_deleted_at: null,
      winner_stripe_customer_id: null, loser_row_id: LOSER, loser_row_deleted_at: '2026-07-30T04:40:00Z',
    });
    let journal = journalRow();
    let prefRows = [];
    let prefThrows = false;
    const prefReads = [];
    installDb((table, q) => {
      if (table === 'customer_merge_journal as j') return [journal];
      if (table === 'customer_merge_journal') return [{ winner_customer_id: WINNER, max_created: '2026-07-30T04:00:00Z' }];
      if (table === 'property_preferences') {
        prefReads.push(q.args('whereIn'));
        if (prefThrows) throw new Error('lookup down');
        return prefRows;
      }
      return [];
    });
    const app = express();
    app.use('/dup', require('../routes/admin-customer-duplicates'));
    const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      const revertible = async () => (await (await fetch(`${base}/dup/merges`)).json()).merges[0].revertible;
      // An old journal names the moved row only by its FK row id; the row is empty on the kept customer: offered.
      prefRows = [{ id: 'pp-1', customer_id: WINNER, ...EMPTY }];
      expect(await revertible()).toBe(true);
      expect(prefReads).toEqual([['id', ['pp-1']]]);
      // A timer entered on that row since: the undo refuses, so the page does not offer it (old and new journals).
      prefRows = [{ id: 'pp-1', customer_id: WINNER, ...EMPTY, ...X2 }];
      expect(await revertible()).toBe(false);
      journal = journalRow({ moved_pref_timer: { row_id: 'pp-1', before: X2 } });
      expect(await revertible()).toBe(false);
      // The row moved on since: the undo does not return it, so its timer is not this undo's to judge.
      prefRows = [{ id: 'pp-1', customer_id: 'cccccccc-0000-0000-0000-000000000009', ...EMPTY, ...X2 }];
      expect(await revertible()).toBe(true);
      // A sod record entered since on the journaled row: the new-sod guard refuses whoever holds the row (as on main).
      journal = journalRow({ moved_pref_new_sod: { row_id: 'pp-1', before: { ...EMPTY, sod_laid_on: '2026-07-01' } } });
      prefRows = [{ id: 'pp-1', customer_id: 'cccccccc-0000-0000-0000-000000000009', ...EMPTY, sod_laid_on: '2026-08-01' }];
      expect(await revertible()).toBe(false);
      // Fail-closed: a failed read marks the merge non-revertible.
      prefRows = [{ id: 'pp-1', customer_id: WINNER, ...EMPTY }];
      prefThrows = true;
      expect(await revertible()).toBe(false);
      // A merge that moved no preferences row reads nothing.
      prefThrows = false;
      prefReads.length = 0;
      journal = { ...journalRow(), repointed_ids: JSON.stringify({ version: 1, tables: { 'leads.customer_id': ['lead-1'] }, stripe_transferred_id: null, payment_method_flags: {}, collision_handlers: [] }) };
      expect(await revertible()).toBe(true);
      expect(prefReads).toEqual([]);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('GET /merges: invoice-activity mirrors (r16) — a touched journaled invoice or an outside-journal payment child reads revertible:false, batched per page and fail-closed', async () => {
    const express = require('express');
    const MERGE_AT = '2026-07-30T04:00:00Z';
    const journalRow = (overrides = {}) => ({
      id: JOURNAL,
      winner_customer_id: WINNER,
      loser_customer_id: LOSER,
      tier: 'manual',
      performed_by: 'admin:test',
      created_at: MERGE_AT,
      undone_at: null,
      undone_by: null,
      loser_snapshot: JSON.stringify({ id: LOSER, first_name: 'Loser', last_name: null }),
      repointed_ids: JSON.stringify({
        version: 1,
        tables: {
          'leads.customer_id': ['lead-1'],
          'invoices.customer_id': ['inv-1'],
          // Journaled pre-merge children of inv-1 (they move back with it).
          'payments.customer_id': ['pay-journaled'],
          'payment_plans.customer_id': ['plan-journaled'],
        },
        stripe_transferred_id: null,
        payment_method_flags: {},
        collision_handlers: [],
      }),
      evidence: JSON.stringify({}),
      winner_first_name: 'Winner',
      winner_last_name: 'Testcase',
      winner_active: true,
      winner_deleted_at: null,
      winner_stripe_customer_id: null,
      loser_row_id: LOSER,
      loser_row_deleted_at: '2026-07-30T04:40:00Z',
      ...overrides,
    });
    const state = {
      listRows: [journalRow()],
      invoices: [{ id: 'inv-1', created_at: '2026-07-01T00:00:00Z', updated_at: '2026-07-01T00:00:00Z' }],
      payments: [],
      credit_ledger: [],
      payment_plans: [],
      followup_sequences: [],
      invoicesThrow: false,
    };
    // The batched probes go through the plain db connection; db.raw feeds
    // the payments metadata-extraction select.
    db.raw = jest.fn((sql) => sql);
    installDb((table) => {
      if (table === 'customer_merge_journal as j') return state.listRows;
      if (table === 'invoices') {
        if (state.invoicesThrow) throw new Error('relation is unreadable');
        return state.invoices;
      }
      if (table === 'payments') return state.payments;
      if (table === 'customer_credit_ledger') return state.credit_ledger;
      if (table === 'payment_plans') return state.payment_plans;
      if (table === 'invoice_followup_sequences') return state.followup_sequences;
      return [];
    });
    const app = express();
    app.use('/dup', require('../routes/admin-customer-duplicates'));
    const server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    const getFlag = async (base) => (await (await fetch(`${base}/dup/merges`)).json()).merges[0].revertible;
    try {
      const base = `http://127.0.0.1:${server.address().port}`;

      // Control: untouched journaled invoice, no outside-journal children.
      expect(await getFlag(base)).toBe(true);

      // 1. Journaled invoice TOUCHED since the merge — revertMerge's
      //    verification pass refuses, so the mirror must too.
      state.invoices = [{ id: 'inv-1', created_at: '2026-07-01T00:00:00Z', updated_at: '2026-07-30T06:00:00Z' }];
      expect(await getFlag(base)).toBe(false);
      state.invoices = [{ id: 'inv-1', created_at: '2026-07-01T00:00:00Z', updated_at: '2026-07-01T00:00:00Z' }];

      // 2. Payment child OUTSIDE the journal recorded against the journaled
      //    invoice (metadata linkage, as invoice.js resolves applied money).
      state.payments = [{
        id: 'pay-post-merge', created_at: '2026-07-30T06:00:00Z', updated_at: '2026-07-30T06:00:00Z',
        linked_invoice_id: 'inv-1', linked_dispute_invoice_id: null, linked_waves_invoice_id: null,
      }];
      expect(await getFlag(base)).toBe(false);
      // ...while a JOURNALED, untouched child stays revertible.
      state.payments = [{
        id: 'pay-journaled', created_at: '2026-07-01T00:00:00Z', updated_at: '2026-07-01T00:00:00Z',
        linked_invoice_id: 'inv-1', linked_dispute_invoice_id: null, linked_waves_invoice_id: null,
      }];
      expect(await getFlag(base)).toBe(true);
      state.payments = [];

      // 3. Outside-journal payment PLAN on the journaled invoice — the r9
      //    payment_plans gap: plan creation touches nothing else the gates
      //    watch, so the child probe is the only signal.
      state.payment_plans = [{ id: 'plan-post-merge', invoice_id: 'inv-1', created_at: '2026-07-30T06:00:00Z', updated_at: '2026-07-30T06:00:00Z' }];
      expect(await getFlag(base)).toBe(false);
      state.payment_plans = [];

      // 4. Credit-ledger child outside the journal (created_at ONLY — the
      //    select must not touch updated_at, the r9 regression class).
      state.credit_ledger = [{ id: 'ledger-post-merge', invoice_id: 'inv-1', created_at: '2026-07-30T06:00:00Z' }];
      expect(await getFlag(base)).toBe(false);
      state.credit_ledger = [];

      // 4b. Dunning follow-up sequence outside the journal (r17): invoice
      //     finalization schedules one even when its guarded invoice update
      //     didn't win, so the invoice row itself shows no drift.
      state.followup_sequences = [{ id: 'seq-post-merge', invoice_id: 'inv-1', created_at: '2026-07-30T06:00:00Z', updated_at: '2026-07-30T06:00:00Z' }];
      expect(await getFlag(base)).toBe(false);
      state.followup_sequences = [];

      // 5. Fail closed: an unreadable probe marks the invoice-bearing merge
      //    non-revertible (same posture as the card/visit mirrors).
      state.invoicesThrow = true;
      expect(await getFlag(base)).toBe(false);
      state.invoicesThrow = false;

      // A merge with NO journaled invoices never pays for the probes and is
      // unaffected by a failing invoices table.
      state.invoicesThrow = true;
      state.listRows = [journalRow({
        repointed_ids: JSON.stringify({
          version: 1,
          tables: { 'leads.customer_id': ['lead-1'] },
          stripe_transferred_id: null,
          payment_method_flags: {},
          collision_handlers: [],
        }),
      })];
      expect(await getFlag(base)).toBe(true);
    } finally {
      await new Promise((resolve) => { server.close(resolve); });
      delete db.raw;
    }
  });

  it('throws (rolls back) when a financial reverse-repoint moves fewer rows than verified', async () => {
    const { trx, state } = buildRevertTrx({
      journal: baseJournal(),
      winner: baseWinner(),
      loser: baseLoser(),
      tables: {
        leads: { stillOnWinner: ['lead-1', 'lead-2'] },
        // Verified as still-on-winner, but the UPDATE lands on 0 rows.
        invoices: { stillOnWinner: ['inv-1'], updateCount: 0 },
      },
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));
    await expect(dedupe.revertMerge({ journalId: JOURNAL, performedBy: 'admin:test' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/invoices changed while reverting/) });
    // Transaction rollback semantics: the journal was never stamped undone.
    expect(state.journalUpdate).toBe(null);
  });
});
