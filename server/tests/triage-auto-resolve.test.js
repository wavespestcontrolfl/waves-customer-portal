// Triage auto-resolve sweep (2026-07-31). Born from the dead-letter backlog:
// ~1,800 open triage cards vs 32 ever resolved, so actionable cards drowned
// (the booking-miss watchdog's origin incident parked among them unseen).
// These tests pin the pure classifier — moot-condition resolves, age-based
// dismissals, the fail-closed allowlist, in_progress immunity — and the
// gate-off no-op. Fixtures synthetic.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
// The confirmed-hour reading lazy-loads the processor's wall-clock helper.
jest.mock('../config/twilio-numbers', () => ({
  isInternalNumber: jest.fn(() => false),
  isOwnedNumber: jest.fn(() => false),
  findByNumber: jest.fn(() => null),
  getLeadSourceFromNumber: jest.fn(() => ({ source: 'phone_call' })),
}));

const {
  runTriageAutoResolve,
  classifyTriageItem,
  unambiguousDictationTarget,
  loadUnambiguousEmailEvidence,
  RULE_NOTES,
  SPAM_AGE_DAYS,
  ADVISORY_AGE_DAYS,
  QUIET_AGE_DAYS,
  QUIET_AGE_CODES,
  MAX_TRANSITIONS_PER_RUN,
  capDecisions,
  planQuietAgedReopen,
  parseRollbackSince,
} = require('../services/triage-auto-resolve');
const { resolveRescheduleCards } = require('../services/call-reschedule-apply');

const NOW = new Date('2026-07-31T07:20:00Z');
const FRESH = new Date(NOW.getTime() - 2 * 24 * 3600 * 1000).toISOString();
const OLD_31D = new Date(NOW.getTime() - 31 * 24 * 3600 * 1000).toISOString();
const OLD_8D = new Date(NOW.getTime() - 8 * 24 * 3600 * 1000).toISOString();

const CALL_AT = new Date(NOW.getTime() - 3 * 24 * 3600 * 1000).toISOString();
const CUSTOMER_BEFORE = new Date(NOW.getTime() - 100 * 24 * 3600 * 1000).toISOString();
const CUSTOMER_AFTER = new Date(new Date(CALL_AT).getTime() + 20 * 60 * 1000).toISOString();
// Extraction with no address supplied — the moot-eligible shape.
const NO_ADDR_EXTRACTION = { property: { service_address: { raw_text: null, street_line_1: null, city: null, postal_code: null } } };

// The on-file address the card snapshotted at filing (payload.on_file_address)
// — the evidence arms read it, never the customer_* columns; fixtures that
// set the columns get the same address snapshotted unless they say otherwise.
const onFileOf = (over) => (over.customer_address_line1
  ? { address_line1: over.customer_address_line1, address_line2: over.customer_address_line2 ?? null, city: over.customer_city ?? null, zip: over.customer_zip ?? null }
  : null);
function item(over = {}) {
  const payload = typeof over.payload === 'string' ? over.payload : { flag: 'address_unverifiable', confidence: 0.5, ...(over.payload || {}) };
  if (typeof payload === 'object' && payload.on_file_address === undefined) payload.on_file_address = onFileOf(over);
  return {
    id: 't1', call_log_id: 'call-1', reason_code: 'address_unverifiable',
    status: 'open', severity: 'advisory', created_at: FRESH,
    call_created_at: CALL_AT, customer_created_at: CUSTOMER_BEFORE,
    customer_pipeline_stage: 'active_customer', customer_deleted_at: null,
    call_extraction: NO_ADDR_EXTRACTION,
    call_extraction_v1: JSON.stringify({ first_name: 'Pat', last_name: null }),
    customer_address_line1: null, customer_zip: null,
    customer_first_name: 'Pat', customer_last_name: null,
    ...over,
    payload,
  };
}
const noBookings = { evidence: new Map() };
// The surname card's filing-time names (the merged V1 extraction's, as the
// processor snapshots them) — never the call's rolling columns.
const heardV1 = (first, last) => ({ payload: { flag: 'missing_last_name', heard_name_v1: { first_name: first, last_name: last } } });
// The booking arm's proof: a LIVE booking created after the card that
// answers its snapshotted ask (the current-routing-result case).
const bookedCtx = (id = 't1') => ({ evidence: new Map([[id, { booking_after_card: true }]]) });

describe('moot-condition resolves', () => {
  test('address flag resolves when the customer now has street + zip', () => {
    const d = classifyTriageItem(item({ customer_address_line1: '123 Sample St', customer_zip: '34205' }), noBookings, { now: NOW });
    expect(d).toEqual({ action: 'resolve', rule: 'address_moot' });
  });

  test('address flag stays open when either address component is missing', () => {
    expect(classifyTriageItem(item({ customer_address_line1: '123 Sample St', customer_zip: '' }), noBookings, { now: NOW })).toBeNull();
    expect(classifyTriageItem(item({ customer_address_line1: null, customer_zip: '34205' }), noBookings, { now: NOW })).toBeNull();
  });

  test('a card holding NEW address evidence from the call is never resolved by the on-file primary', () => {
    const withEvidence = item({
      reason_code: 'address_unverified',
      customer_address_line1: '123 Sample St', customer_zip: '34205',
      payload: { flag: 'address_unverified', address_as_heard: '456 Other Rd', address_candidates: [{ value: '456 Other Rd' }] },
    });
    expect(classifyTriageItem(withEvidence, noBookings, { now: NOW })).toBeNull();
    // Stringified payload (historical rows) is honored too; unparseable fails closed.
    expect(classifyTriageItem(item({
      customer_address_line1: '123 Sample St', customer_zip: '34205',
      payload: JSON.stringify({ flag: 'x', address_as_heard: '456 Other Rd' }),
    }), noBookings, { now: NOW })).toBeNull();
    expect(classifyTriageItem(item({
      customer_address_line1: '123 Sample St', customer_zip: '34205',
      payload: 'not-json{',
    }), noBookings, { now: NOW })).toBeNull();
  });

  test('a call whose EXTRACTION supplied an address never resolves from the on-file primary (base-payload blocking cards)', () => {
    const suppliedAddr = item({
      customer_address_line1: '123 Sample St', customer_zip: '34205',
      call_extraction: { property: { service_address: { raw_text: 'a condo on Other Rd', street_line_1: null } } },
    });
    expect(classifyTriageItem(suppliedAddr, noBookings, { now: NOW })).toBeNull();
    // Stringified and missing extractions fail closed.
    expect(classifyTriageItem(item({
      customer_address_line1: '123 Sample St', customer_zip: '34205',
      call_extraction: JSON.stringify({ property: { service_address: { street_line_1: '456 Other Rd' } } }),
    }), noBookings, { now: NOW })).toBeNull();
    expect(classifyTriageItem(item({
      customer_address_line1: '123 Sample St', customer_zip: '34205',
      call_extraction: null,
    }), noBookings, { now: NOW })).toBeNull();
  });

  test('PARTIAL V2 address evidence (unit or subdivision alone) blocks the resolve', () => {
    expect(classifyTriageItem(item({
      customer_address_line1: '123 Sample St', customer_zip: '34205',
      call_extraction: { property: { service_address: { street_line_2: 'Unit 4' } } },
    }), noBookings, { now: NOW })).toBeNull();
    expect(classifyTriageItem(item({
      customer_address_line1: '123 Sample St', customer_zip: '34205',
      call_extraction: { property: { service_address: { subdivision_or_community: 'Sample Estates' } } },
    }), noBookings, { now: NOW })).toBeNull();
  });

  test('V1-ONLY address evidence blocks the resolve even when V2 heard nothing (the bridge-demotion case)', () => {
    const v1Heard = item({
      reason_code: 'address_unverified',
      customer_address_line1: '123 Sample St', customer_zip: '34205',
      call_extraction: NO_ADDR_EXTRACTION,
      call_extraction_v1: JSON.stringify({ address_line1: '456 Other Rd', city: 'Bradenton', zip: null }),
    });
    expect(classifyTriageItem(v1Heard, noBookings, { now: NOW })).toBeNull();
    // A UNIT alone in the legacy extraction is new partial evidence too.
    expect(classifyTriageItem(item({
      customer_address_line1: '123 Sample St', customer_zip: '34205',
      call_extraction_v1: JSON.stringify({ address_line1: null, address_line2: 'Unit B', city: null, zip: null }),
    }), noBookings, { now: NOW })).toBeNull();
    // Unparseable V1 fails closed; a NULL V1 leaves the V2 verdict standing.
    expect(classifyTriageItem(item({
      customer_address_line1: '123 Sample St', customer_zip: '34205',
      call_extraction_v1: 'not-json{',
    }), noBookings, { now: NOW })).toBeNull();
    expect(classifyTriageItem(item({
      customer_address_line1: '123 Sample St', customer_zip: '34205',
      call_extraction_v1: null,
    }), noBookings, { now: NOW })).toEqual({ action: 'resolve', rule: 'address_moot' });
  });

  test('an address card on a CONFIRMED-but-unbooked call is never resolved (only trace of the lost booking)', () => {
    const confirmedUnbooked = item({
      customer_address_line1: '123 Sample St', customer_zip: '34205',
      call_extraction: { ...NO_ADDR_EXTRACTION, scheduling: { status: 'confirmed', confirmed_start_at: '2026-08-05T10:00:00-04:00' } },
    });
    expect(classifyTriageItem(confirmedUnbooked, noBookings, { now: NOW })).toBeNull();
    // Same call WITH the booking arm's proof → the guard releases and it moots.
    expect(classifyTriageItem(confirmedUnbooked, bookedCtx(), { now: NOW }))
      .toEqual({ action: 'resolve', rule: 'address_moot' });
    // The CARD's filing-time status holds the guard too: a reprocess that
    // rewrote the rolling extraction to 'requested' does not release the
    // original confirmation's only trace (codex r27 P1).
    const confirmedAtFiling = item({
      customer_address_line1: '123 Sample St', customer_zip: '34205',
      payload: { flag: 'address_unverified', scheduling_window: { status: 'confirmed' } },
      call_extraction: { ...NO_ADDR_EXTRACTION, scheduling: { status: 'requested' } },
    });
    expect(classifyTriageItem(confirmedAtFiling, noBookings, { now: NOW })).toBeNull();
    expect(classifyTriageItem(confirmedAtFiling, bookedCtx(), { now: NOW }))
      .toEqual({ action: 'resolve', rule: 'address_moot' });
  });

  test('a soft-deleted customer never moots address or surname cards', () => {
    const deletedAt = new Date(NOW.getTime() - 5 * 24 * 3600 * 1000).toISOString();
    expect(classifyTriageItem(item({
      customer_address_line1: '123 Sample St', customer_zip: '34205',
      customer_deleted_at: deletedAt,
    }), noBookings, { now: NOW })).toBeNull();
    expect(classifyTriageItem(item({
      reason_code: 'missing_last_name', customer_last_name: 'Sample',
      customer_deleted_at: deletedAt, ...heardV1('Pat', null),
    }), noBookings, { now: NOW })).toBeNull();
  });

  test('a caller whose first name disagrees with the linked record never moots the surname card (phone-fallback link)', () => {
    // Phone matched the account, but the caller is someone else (spouse/new owner).
    expect(classifyTriageItem(item({
      reason_code: 'missing_last_name', customer_last_name: 'Sample',
      customer_first_name: 'Alex', ...heardV1('Pat', null),
    }), noBookings, { now: NOW })).toBeNull();
    // No heard first name at all fails closed.
    expect(classifyTriageItem(item({
      reason_code: 'missing_last_name', customer_last_name: 'Sample', ...heardV1(null, null),
    }), noBookings, { now: NOW })).toBeNull();
  });

  test('terminal/dormant customer stages never moot address cards (stale on-file data)', () => {
    for (const stage of ['lost', 'disqualified', 'duplicate', 'churned', null]) {
      expect(classifyTriageItem(item({
        customer_address_line1: '123 Sample St', customer_zip: '34205',
        customer_pipeline_stage: stage,
      }), noBookings, { now: NOW })).toBeNull();
    }
  });

  test('a customer created FROM/AFTER the call never moots its own address card (circular provenance)', () => {
    expect(classifyTriageItem(item({
      customer_address_line1: '123 Sample St', customer_zip: '34205',
      customer_created_at: CUSTOMER_AFTER,
    }), noBookings, { now: NOW })).toBeNull();
    // Missing timestamps fail closed.
    expect(classifyTriageItem(item({
      customer_address_line1: '123 Sample St', customer_zip: '34205',
      customer_created_at: null,
    }), noBookings, { now: NOW })).toBeNull();
  });

  test('missing_last_name resolves once a PRE-EXISTING customer has a last name', () => {
    const d = classifyTriageItem(item({ reason_code: 'missing_last_name', customer_last_name: 'Sample', ...heardV1('Pat', null) }), noBookings, { now: NOW });
    expect(d).toEqual({ action: 'resolve', rule: 'name_moot' });
    // The V2 caller snapshot is read beside it — never ALONE: the merged V1
    // names are what the surname backfill writes from, so a card carrying
    // only the V2 caller (an insert site that passed no V1 snapshot) keeps
    // its human verdict (codex r19 P1).
    expect(classifyTriageItem(item({ reason_code: 'missing_last_name', customer_last_name: 'Sample', payload: { heard_name: { first_name: 'Pat', last_name: null }, heard_name_v1: { first_name: 'Pat', last_name: null } } }), noBookings, { now: NOW }))
      .toEqual({ action: 'resolve', rule: 'name_moot' });
    expect(classifyTriageItem(item({ reason_code: 'missing_last_name', customer_last_name: 'Sample', payload: { heard_name: { first_name: 'Pat', last_name: null } } }), noBookings, { now: NOW })).toBeNull();
  });

  test('missing_first_name resolves when EVERY listed customer is live with a nonblank first name, whatever its spelling', () => {
    const card = (over = {}) => item({
      reason_code: 'missing_first_name',
      // the call's CURRENT link (customer_*) is deliberately a different, named person: only the listed customers count
      customer_first_name: 'Relinked', customer_last_name: 'Other',
      owed_total: 2, owed_named: 2,
      customer_created_at: CUSTOMER_AFTER, ...heardV1(null, 'Murphy'), ...over,
    });
    expect(classifyTriageItem(card(), noBookings, { now: NOW })).toEqual({ action: 'resolve', rule: 'first_name_moot' });
    expect(classifyTriageItem(card({ owed_total: 1, owed_named: 1 }), noBookings, { now: NOW })).toEqual({ action: 'resolve', rule: 'first_name_moot' });
    // a name the call itself heard is fulfilment too — the heard-name snapshot is no longer compared
    expect(classifyTriageItem(card({ ...heardV1('Sam', 'Murphy'), owed_total: 1, owed_named: 1 }), noBookings, { now: NOW })).toEqual({ action: 'resolve', rule: 'first_name_moot' });
    expect(classifyTriageItem(card({ payload: { flag: 'missing_first_name' }, owed_total: 1, owed_named: 1 }), noBookings, { now: NOW })).toEqual({ action: 'resolve', rule: 'first_name_moot' });
    // one listed customer still blank / deleted / gone (the SQL counts it owed, not named) keeps the card open
    expect(classifyTriageItem(card({ owed_named: 1 }), noBookings, { now: NOW })).toBeNull();
    expect(classifyTriageItem(card({ owed_named: 0 }), noBookings, { now: NOW })).toBeNull();
    // RELINK: the call points at a named customer but the listed one is still blank -> open
    expect(classifyTriageItem(card({ owed_total: 1, owed_named: 0, customer_first_name: 'Relinked' }), noBookings, { now: NOW })).toBeNull();
    // an empty list (nothing to prove) never auto-resolves
    expect(classifyTriageItem(card({ owed_total: 0, owed_named: 0 }), noBookings, { now: NOW })).toBeNull();
    expect(RULE_NOTES.first_name_moot).toBeTruthy();
  });

  test('a customer born from the call never moots its own surname card (V1-merged surname is not independent evidence)', () => {
    expect(classifyTriageItem(item({
      reason_code: 'missing_last_name', customer_last_name: 'Sample',
      customer_created_at: CUSTOMER_AFTER, ...heardV1('Pat', null),
    }), noBookings, { now: NOW })).toBeNull();
  });

  test('a PRE-EXISTING customer whose surname matches what THIS call heard never moots (backfill provenance)', () => {
    // V1 heard "Sample" and the booking backfill wrote it onto the old record.
    expect(classifyTriageItem(item({
      reason_code: 'missing_last_name', customer_last_name: 'Sample', ...heardV1('Pat', 'Sample'),
    }), noBookings, { now: NOW })).toBeNull();
    // Case-insensitive match still blocks; the V2 snapshot blocks too.
    expect(classifyTriageItem(item({
      reason_code: 'missing_last_name', customer_last_name: 'SAMPLE', ...heardV1('Pat', 'sample'),
    }), noBookings, { now: NOW })).toBeNull();
    expect(classifyTriageItem(item({
      reason_code: 'missing_last_name', customer_last_name: 'Sample',
      payload: { heard_name: { first_name: 'Pat', last_name: 'Sample' }, heard_name_v1: { first_name: 'Pat', last_name: null } },
    }), noBookings, { now: NOW })).toBeNull();
    // A card filed before the snapshot existed carries no filing-time
    // names: the rolling extraction columns are NOT consulted (a reprocess
    // rewrites them), so it keeps its human verdict (codex r18 P1).
    expect(classifyTriageItem(item({
      reason_code: 'missing_last_name', customer_last_name: 'Sample',
      call_extraction_v1: JSON.stringify({ first_name: 'Pat', last_name: null }),
    }), noBookings, { now: NOW })).toBeNull();
    // ...and a reprocess that DROPPED the heard surname from the columns
    // does not turn the backfilled surname into independent evidence.
    expect(classifyTriageItem(item({
      reason_code: 'missing_last_name', customer_last_name: 'Sample', ...heardV1('Pat', 'Sample'),
      call_extraction_v1: JSON.stringify({ first_name: 'Pat', last_name: null }),
    }), noBookings, { now: NOW })).toBeNull();
    // A surname the call did NOT hear is independent → resolves (caller's
    // first name still agrees with the record).
    expect(classifyTriageItem(item({
      reason_code: 'missing_last_name', customer_last_name: 'Independent', ...heardV1('Pat', 'Sample'),
    }), noBookings, { now: NOW })).toEqual({ action: 'resolve', rule: 'name_moot' });
  });

  test('a card both old AND moot records the moot rule, not the age rule', () => {
    const d = classifyTriageItem(
      item({ reason_code: 'missing_last_name', customer_last_name: 'Sample', created_at: OLD_31D, ...heardV1('Pat', null) }),
      noBookings, { now: NOW },
    );
    expect(d.rule).toBe('name_moot');
  });
});

describe('reschedule card resolution after a self-service move', () => {
  function fixture(cards) {
    const call = { id: 'call-1', review_status: 'open' };
    const tables = { triage_items: cards, call_log: [call] };
    const trx = (table) => {
      const predicates = [];
      const filtered = () => tables[table].filter((row) => predicates.every((testRow) => testRow(row)));
      const query = {
        where(values) {
          predicates.push((row) => Object.entries(values).every(([key, value]) => row[key] === value));
          return query;
        },
        whereIn(key, values) {
          predicates.push((row) => values.includes(row[key]));
          return query;
        },
        async select() { return filtered().map((row) => ({ ...row })); },
        update(values) {
          const updated = filtered();
          updated.forEach((row) => Object.assign(row, values));
          return { returning: async (key) => updated.map((row) => ({ [key]: row[key] })) };
        },
        count() { return { first: async () => ({ n: filtered().length }) }; },
      };
      return query;
    };
    trx.raw = jest.fn(async () => {});
    return { conn: { transaction: (fn) => fn(trx) }, call };
  }

  test('the moved visit closes only its bound card; another visit and unbound work stay open', async () => {
    const cards = [
      { id: 'moved', call_log_id: 'call-1', status: 'open', reason_code: 'reschedule_or_cancel', related_scheduled_service_id: 'visit-1' },
      { id: 'other', call_log_id: 'call-1', status: 'open', reason_code: 'existing_appointment_coordination', related_scheduled_service_id: 'visit-2' },
      { id: 'proposal', call_log_id: 'call-1', status: 'open', reason_code: 'reschedule_or_cancel', related_scheduled_service_id: null,
        payload: { reschedule_proposal: { proposed_start_at: '2030-01-20T14:00:00Z' } } },
      { id: 'unbound', call_log_id: 'call-1', status: 'open', reason_code: 'existing_appointment_coordination', related_scheduled_service_id: null },
    ];
    const { conn, call } = fixture(cards);

    expect(await resolveRescheduleCards(conn, 'call-1', 'Moved through link', { visitId: 'visit-1' })).toBe(1);
    expect(cards.map(({ status }) => status)).toEqual(['resolved', 'open', 'open', 'open']);
    expect(call.review_status).toBe('open');
  });

  test('an unbound card alone does not become evidence for a moved visit', async () => {
    const cards = [{ id: 'unbound', call_log_id: 'call-1', status: 'open', reason_code: 'reschedule_or_cancel', related_scheduled_service_id: null }];
    const { conn, call } = fixture(cards);

    expect(await resolveRescheduleCards(conn, 'call-1', 'Moved through link', { visitId: 'visit-1' })).toBe(0);
    expect(cards[0].status).toBe('open');
    expect(call.review_status).toBe('open');
  });

  test('a missing visit on the link path fails closed, while legacy call apply still resolves its call cards', async () => {
    const cards = [{ id: 'unbound', call_log_id: 'call-1', status: 'open', reason_code: 'reschedule_or_cancel', related_scheduled_service_id: null }];
    const { conn, call } = fixture(cards);

    expect(await resolveRescheduleCards(conn, 'call-1', 'Moved through link', { visitId: null })).toBe(0);
    expect(cards[0].status).toBe('open');
    expect(await resolveRescheduleCards(conn, 'call-1', 'Applied from call')).toBe(1);
    expect(cards[0].status).toBe('resolved');
    expect(call.review_status).toBe('resolved');
  });

  test('a sole card bound to the moved visit closes the call review', async () => {
    const cards = [{ id: 'moved', call_log_id: 'call-1', status: 'open', reason_code: 'reschedule_or_cancel', related_scheduled_service_id: 'visit-1' }];
    const { conn, call } = fixture(cards);

    expect(await resolveRescheduleCards(conn, 'call-1', 'Moved through link', { visitId: 'visit-1' })).toBe(1);
    expect(cards[0].status).toBe('resolved');
    expect(call.review_status).toBe('resolved');
  });
});

describe('age-based dismissals', () => {
  test(`spam_or_wrong_number dismisses after ${SPAM_AGE_DAYS} days, not before`, () => {
    expect(classifyTriageItem(item({ reason_code: 'spam_or_wrong_number', created_at: OLD_8D }), noBookings, { now: NOW }))
      .toEqual({ action: 'dismiss', rule: 'spam_aged' });
    expect(classifyTriageItem(item({ reason_code: 'spam_or_wrong_number', created_at: FRESH }), noBookings, { now: NOW })).toBeNull();
  });

  test(`advisory informational flags dismiss after ${ADVISORY_AGE_DAYS} days, not before`, () => {
    expect(classifyTriageItem(item({ reason_code: 'voicemail', created_at: OLD_31D }), noBookings, { now: NOW }))
      .toEqual({ action: 'dismiss', rule: 'advisory_aged' });
    expect(classifyTriageItem(item({ reason_code: 'voicemail', created_at: OLD_8D }), noBookings, { now: NOW })).toBeNull();
  });

  test('a BLOCKING-severity row never age-dismisses even for an allowlisted code', () => {
    expect(classifyTriageItem(
      item({ reason_code: 'voicemail', severity: 'blocking', created_at: OLD_31D }),
      noBookings, { now: NOW },
    )).toBeNull();
  });
});

describe('quiet_aged (owner 2026-11-09) — 7 quiet days drop a listed card', () => {
  const DAY = 24 * 3600 * 1000;
  const ago = (days) => new Date(NOW.getTime() - days * DAY).toISOString();
  const quiet = (over) => item({ created_at: ago(8), updated_at: ago(8), ...over });
  const rule = (it, ctx = noBookings) => classifyTriageItem(it, ctx, { now: NOW });

  test('QUIET_AGE_DAYS is 7', () => {
    expect(QUIET_AGE_DAYS).toBe(7);
  });

  test.each([...QUIET_AGE_CODES])('%s ages out at 7 days and not at 6', (code) => {
    // advisory_aged owns 'voicemail' etc. after 30 days; at 8 days only quiet_aged fires.
    expect(rule(quiet({ reason_code: code, customer_address_line1: null }))).toEqual({ action: 'dismiss', rule: 'quiet_aged' });
    expect(rule(item({ reason_code: code, created_at: ago(6), updated_at: ago(6) }))).toBeNull();
    expect(rule(item({ reason_code: code, created_at: ago(7.01), updated_at: ago(7.01) }))).toEqual({ action: 'dismiss', rule: 'quiet_aged' });
  });

  test('a BLOCKING card of a listed code ages out too', () => {
    expect(rule(quiet({ reason_code: 'rental_or_tenant_occupied', severity: 'blocking' }))).toEqual({ action: 'dismiss', rule: 'quiet_aged' });
  });

  test('an in_progress (claimed) card never ages out', () => {
    expect(rule(quiet({ reason_code: 'rental_or_tenant_occupied', status: 'in_progress' }))).toBeNull();
  });

  test('a recent updated_at (a person or a recurrence touched it) never ages out', () => {
    expect(rule(item({ reason_code: 'rental_or_tenant_occupied', created_at: ago(40), updated_at: ago(2) }))).toBeNull();
    expect(rule(item({ reason_code: 'rental_or_tenant_occupied', created_at: ago(40), updated_at: null }))).toBeNull();
    expect(rule(item({ reason_code: 'rental_or_tenant_occupied', created_at: ago(40), updated_at: undefined }))).toBeNull();
  });

  test.each(['email_unverified', 'reschedule_or_cancel', 'missing_unit_number'])('%s (state-bearing) never ages out', (code) => {
    expect(rule(quiet({ reason_code: code }))).toBeNull();
    expect(rule(quiet({ reason_code: code, severity: 'blocking' }))).toBeNull();
  });

  // Codex round 1 (2026-11-10): this sweep's own readers count the live cards of these codes
  // (claimant / contest / email-release veto), so a quiet dismissal would change another card's verdict.
  test.each(['name_email_mismatch', 'quote_promised', 'not_confirmed'])('%s never gets quiet_aged', (code) => {
    expect(QUIET_AGE_CODES.has(code)).toBe(false);
    expect(rule(quiet({ reason_code: code }))).toBeNull();
    expect(rule(quiet({ reason_code: code, severity: 'blocking' }))).toBeNull();
  });

  test('a reschedule or cancel proposal, or a link promise payload, is untouchable even on a listed code', () => {
    expect(rule(quiet({ reason_code: 'rental_or_tenant_occupied', payload: { reschedule_proposal: { id: 'p1' } } }))).toBeNull();
    expect(rule(quiet({ reason_code: 'rental_or_tenant_occupied', payload: { cancel_proposal: { quote: 'cancel it' } } }))).toBeNull();
    expect(rule(quiet({ reason_code: 'rental_or_tenant_occupied', payload: { reschedule_link_promise: true } }))).toBeNull();
  });

  test('an evidence rule still wins over quiet_aged for the same card', () => {
    // A moot-condition resolve wins: the surname is now on file.
    const moot = rule(quiet({ reason_code: 'missing_last_name', customer_last_name: 'Sample', ...heardV1('Pat', null) }));
    expect(moot.rule).toBe('name_moot');
  });

  test('the 30-day advisory rule still wins over quiet_aged for an advisory voicemail card', () => {
    expect(rule(item({ reason_code: 'voicemail', created_at: OLD_31D, updated_at: OLD_31D }))).toEqual({ action: 'dismiss', rule: 'advisory_aged' });
  });

  test('the note is stable and within the column limit', () => {
    expect(RULE_NOTES.quiet_aged).toBe('Auto-dismissed: no one acted on this card for 7 days (owner 2026-11-09).');
  });

  test('the per-run cap holds and spends on the other rules first', () => {
    const other = Array.from({ length: 3 }, (_, i) => ({ rule: 'name_moot', item: { id: `o${i}` } }));
    const quietRows = Array.from({ length: MAX_TRANSITIONS_PER_RUN + 40 }, (_, i) => ({ rule: 'quiet_aged', item: { id: `q${i}` } }));
    const { applied, deferred } = capDecisions([...quietRows.slice(0, 10), ...other, ...quietRows.slice(10)]);
    expect(applied).toHaveLength(MAX_TRANSITIONS_PER_RUN);
    expect(applied.slice(0, 3).map((d) => d.item.id)).toEqual(['o0', 'o1', 'o2']);
    expect(deferred).toBe(quietRows.length + other.length - MAX_TRANSITIONS_PER_RUN);
    expect(capDecisions(other)).toEqual({ applied: other, deferred: 0 });
  });
});

describe('quiet_aged reopen plan', () => {
  const row = (id, call, code, resolvedAt, createdAt = '2026-10-20T00:00:00Z') => ({
    id, call_log_id: call, reason_code: code, created_at: createdAt, resolved_at: resolvedAt,
  });
  const twin = (id, call, code, status, createdAt) => ({ id, call_log_id: call, reason_code: code, status, created_at: createdAt });

  test('reopens each (call, reason) once, newest dismissal wins, skips a call with a live twin', () => {
    const rows = [
      row('a', 'c1', 'rental_or_tenant_occupied', '2026-11-01T00:00:00Z', '2026-10-20T00:00:00Z'),
      row('b', 'c1', 'rental_or_tenant_occupied', '2026-11-05T00:00:00Z', '2026-10-20T00:00:00Z'),
      row('c', 'c2', 'voicemail', '2026-11-02T00:00:00Z'),
      row('d', 'c3', 'second_service_address', '2026-11-03T00:00:00Z'),
    ];
    const plan = planQuietAgedReopen(rows, [twin('x', 'c3', 'second_service_address', 'open', '2026-11-04T00:00:00Z')]);
    expect(plan.reopen.map((r) => r.id).sort()).toEqual(['b', 'c']);
    expect(plan.skippedSuperseded).toBe(1);
    expect(plan.skippedDuplicate).toBe(1);
  });

  test.each(['resolved', 'dismissed'])('a NEWER %s card of the same reason on the call supersedes the dismissal', (status) => {
    const rows = [row('d', 'c1', 'voicemail', '2026-11-03T00:00:00Z', '2026-10-20T00:00:00Z')];
    const plan = planQuietAgedReopen(rows, [twin('n', 'c1', 'voicemail', status, '2026-11-04T00:00:00Z')]);
    expect(plan.reopen).toEqual([]);
    expect(plan.skippedSuperseded).toBe(1);
  });

  test('an OLDER settled card, another reason or another call does not block', () => {
    const rows = [row('d', 'c1', 'voicemail', '2026-11-03T00:00:00Z', '2026-10-20T00:00:00Z')];
    const plan = planQuietAgedReopen(rows, [
      twin('o', 'c1', 'voicemail', 'resolved', '2026-10-01T00:00:00Z'),
      twin('r', 'c1', 'second_service_address', 'resolved', '2026-11-04T00:00:00Z'),
      twin('k', 'c2', 'voicemail', 'resolved', '2026-11-04T00:00:00Z'),
      twin('d', 'c1', 'voicemail', 'dismissed', '2026-10-20T00:00:00Z'), // the row itself
    ]);
    expect(plan.reopen.map((r) => r.id)).toEqual(['d']);
    expect(plan.skippedSuperseded).toBe(0);
  });

  test('nothing to reopen is an empty plan', () => {
    expect(planQuietAgedReopen([], [])).toEqual({ reopen: [], skippedSuperseded: 0, skippedDuplicate: 0 });
  });
});

describe('rollback cutoff parsing', () => {
  test.each(['2026-11-10T03:00:00', '2026-11-10T03:00', '2026-11-10', 'yesterday', '', null, undefined, 12345, '2026-11-10 03:00:00Z', '2026-13-45T03:00:00Z'])(
    'refuses %p (no explicit zone, date only, or garbage)', (v) => {
      expect(() => parseRollbackSince(v)).toThrow(/explicit zone/);
    },
  );

  test.each([
    ['2026-11-10T08:00:00Z', '2026-11-10T08:00:00.000Z'],
    ['2026-11-10T03:00:00-05:00', '2026-11-10T08:00:00.000Z'],
    ['2026-11-10T03:00:00.5+00:00', '2026-11-10T03:00:00.500Z'],
  ])('accepts %s', (v, iso) => {
    expect(parseRollbackSince(v).toISOString()).toBe(iso);
  });

  test('accepts a Date, refuses an invalid Date', () => {
    const d = new Date('2026-11-10T08:00:00Z');
    expect(parseRollbackSince(d)).toBe(d);
    expect(() => parseRollbackSince(new Date('nope'))).toThrow(/explicit zone/);
  });
});

describe('fail-closed allowlist — cards other code reads as state are NEVER swept', () => {
  // Even ancient AND long-quiet: none of these is on QUIET_AGE_CODES (see the
  // 2026-11-09 reader audit in triage-auto-resolve.js).
  const stateCodes = [
    'cancellation_request', 'after_hours_emergency',
    'prior_complaint_unresolved',
    'auto_booking_skipped_after_approval', 'existing_appointment_same_date',
    'ambiguous_existing_appointment', 'outbound_booking_review',
    'attached_booking_followup_unbooked', 'on_file_house_number_conflict',
    'unassigned_auto_booking', 'booking_time_conflict',
    'extraction_failed_permanent',
    'v2_extraction_invalid', 'shared_phone_ambiguous',
    'do_not_contact_requested',
    'implied_consent_non_ani_recipient',
    'email_unverified', 'email_invalid', 'missing_unit_number',
    'secondary_contact_captured', 'property_role_confirm',
    'reschedule_or_cancel', 'existing_appointment_coordination',
    'callback_number_needed', 'text_number_differs', 'call_prepay_choice',
    'customer_creation_failed', 'family_account_candidates', 'reschedule_link_promise',
    'confirmed_without_start_time',
    // Read by this sweep's own claimant / contest / veto readers (2026-11-10 Codex round 1).
    'quote_promised', 'not_confirmed', 'name_email_mismatch',
    'some_future_unknown_code',
  ];
  // missing_last_name is never swept by the 30-day advisory rule (owed identity
  // task); only the moot rule (independent surname evidence) or, when nobody
  // touched it for 7 days, quiet_aged closes it. An untouched-clock-less row
  // (no updated_at) stays open.
  test('missing_last_name aged 31d with NO surname and no quiet clock stays open', () => {
    expect(classifyTriageItem(
      item({ reason_code: 'missing_last_name', customer_last_name: null, created_at: OLD_31D }),
      noBookings, { now: NOW },
    )).toBeNull();
  });
  // email_bounce_reverify never AGE-dismisses either; only bounced_email_replaced
  // closes it (asserted with that rule below).
  test('email_bounce_reverify aged 31d with the bounced address still on file stays open', () => {
    expect(classifyTriageItem(item({
      reason_code: 'email_bounce_reverify', created_at: OLD_31D, call_customer_id: 'cust-1', customer_email: 'm.sample@example.net',
      payload: { flag: 'email_bounce_reverify', bounced_email: 'm.sample@example.net', customer_id: 'cust-1' },
    }), noBookings, { now: NOW })).toBeNull();
  });
  test.each(stateCodes)('%s stays open even when ancient and quiet', (code) => {
    expect(QUIET_AGE_CODES.has(code)).toBe(false);
    expect(classifyTriageItem(item({ reason_code: code, created_at: OLD_31D, updated_at: OLD_31D }), noBookings, { now: NOW })).toBeNull();
    expect(classifyTriageItem(item({ reason_code: code, severity: 'blocking', created_at: OLD_31D, updated_at: OLD_31D }), noBookings, { now: NOW })).toBeNull();
  });

  test('commercial_requires_quote stays open when blocking, while advisory still quiet-ages after 7d', () => {
    expect(QUIET_AGE_CODES.has('commercial_requires_quote')).toBe(false);
    expect(classifyTriageItem(
      item({ reason_code: 'commercial_requires_quote', severity: 'blocking', created_at: OLD_31D, updated_at: OLD_31D }),
      noBookings, { now: NOW },
    )).toBeNull();
    expect(classifyTriageItem(
      item({ reason_code: 'commercial_requires_quote', severity: 'advisory', created_at: OLD_31D, updated_at: OLD_31D }),
      noBookings, { now: NOW },
    )).toEqual({ action: 'dismiss', rule: 'quiet_aged' });
  });

  test('a created booking does NOT clear cancellation/coordination transition requests', () => {
    const booked = bookedCtx();
    expect(classifyTriageItem(item({ reason_code: 'reschedule_or_cancel' }), booked, { now: NOW })).toBeNull();
    expect(classifyTriageItem(item({ reason_code: 'existing_appointment_coordination' }), booked, { now: NOW })).toBeNull();
  });

  test('low_extraction_confidence has no booking rule and no 30-day rule', () => {
    const booked = bookedCtx();
    expect(classifyTriageItem(item({ reason_code: 'low_extraction_confidence' }), booked, { now: NOW })).toBeNull();
    // No updated_at: the quiet clock cannot be read, so it stays open.
    expect(classifyTriageItem(item({ reason_code: 'low_extraction_confidence', created_at: OLD_31D }), noBookings, { now: NOW })).toBeNull();
  });

  test('in_progress (human-claimed) is untouchable regardless of rule match', () => {
    expect(classifyTriageItem(
      item({ status: 'in_progress', customer_address_line1: '123 Sample St', customer_zip: '34205' }),
      noBookings, { now: NOW },
    )).toBeNull();
  });
});

describe('rule notes', () => {
  test('every rule has a non-empty note within the 500-char column limit', () => {
    for (const note of Object.values(RULE_NOTES)) {
      expect(note.length).toBeGreaterThan(10);
      expect(note.length).toBeLessThanOrEqual(500);
    }
  });
});

describe('runTriageAutoResolve — gate', () => {
  const OLD_GATE = process.env.GATE_TRIAGE_AUTO_RESOLVE;
  afterEach(() => {
    jest.restoreAllMocks();
    if (OLD_GATE === undefined) delete process.env.GATE_TRIAGE_AUTO_RESOLVE;
    else process.env.GATE_TRIAGE_AUTO_RESOLVE = OLD_GATE;
  });

  test('master gate off (default) → sweeps callback_spam only, skipping general moot rules', async () => {
    delete process.env.GATE_TRIAGE_AUTO_RESOLVE;
    const db = require('../models/db');
    const cronLock = require('../utils/cron-lock');
    jest.spyOn(cronLock, 'runExclusive').mockImplementation((_job, fn) => fn());
    const mootItem = item({ customer_address_line1: '100 Main St', customer_zip: '34201' });
    const chain = (rows) => {
      const q = {};
      for (const m of ['join', 'leftJoin', 'joinRaw', 'where', 'whereIn', 'whereRaw', 'whereNull', 'orderBy', 'forShare', 'forUpdate', 'select']) q[m] = () => q;
      q.then = (res, rej) => Promise.resolve(rows).then(res, rej);
      return q;
    };
    db.mockImplementation((table) => (String(table).startsWith('triage_items') ? chain([mootItem]) : chain([])));
    db.raw = (sql) => sql;
    db.transaction = async (cb) => cb(db);
    const result = await runTriageAutoResolve({ now: NOW });
    expect(result).toEqual({ skipped: false, scanned: 1, applied: 0, deferred: 0, counts: {}, callsSynced: 0 });
  });
});

// ── Evidence rules (GATE_TRIAGE_AUTO_RESOLVE_EVIDENCE) ──────────────────────
// ctx.evidence is the per-item proof map loadEvidence() builds; the pure
// classifier only trusts flags on it, so these pin the rule wiring and the
// in-classifier guards (phone on a slot now, heard address ↔ on-file match).
const {
  heardAddressMatchesOnFile,
  callerPhoneOnFile,
  capturedEmails,
  requestedServiceTokens, stampSpecificServiceKeys, engineIdentityForCatalogKey,
  serviceTypeMatches,
  estimateCoversAsk,
  deliveredEstimateScope,
  requestedWindow,
  requestedAddressIsOnFile,
  bookingAtRequestedAddress,
  bookingCoversRequest,
  isBareNotConfirmedAsk,
  hasRawServiceAsk,
  notConfirmedClaimedBookings,
  computeContestedNotConfirmedIds,
  loadEvidence,
} = require('../services/triage-auto-resolve');

const evidenceFor = (id, flags) => ({ evidence: new Map([[id, flags]]) });

describe('evidence rules', () => {
  test('quote_promised resolves only on a DIRECT delivered estimate', () => {
    expect(classifyTriageItem(item({ reason_code: 'quote_promised' }), evidenceFor('t1', { estimate_direct: true }), { now: NOW }))
      .toEqual({ action: 'resolve', rule: 'quote_fulfilled' });
    expect(classifyTriageItem(item({ reason_code: 'quote_promised' }), evidenceFor('t1', {}), { now: NOW })).toBeNull();
    // Evidence keyed to ANOTHER card never leaks across items.
    expect(classifyTriageItem(item({ reason_code: 'quote_promised' }), evidenceFor('t2', { estimate_direct: true }), { now: NOW })).toBeNull();
  });

  test('email_unverified resolves on engagement evidence; email_invalid never does', () => {
    expect(classifyTriageItem(item({ reason_code: 'email_unverified' }), evidenceFor('t1', { email_engaged: true }), { now: NOW }))
      .toEqual({ action: 'resolve', rule: 'email_engaged' });
    expect(classifyTriageItem(item({ reason_code: 'email_invalid' }), evidenceFor('t1', { email_engaged: true }), { now: NOW })).toBeNull();
  });

  test('caller_not_authorized needs BOTH the human contact event and the number on a slot now', () => {
    const base = { reason_code: 'caller_not_authorized', call_direction: 'inbound', call_from_phone: '+19415550123', payload: { scheduling_window: { status: 'requested' } } };
    expect(classifyTriageItem(item({ ...base, customer_service_contact2_phone: '(941) 555-0123' }), evidenceFor('t1', { caller_phone_added: true }), { now: NOW }))
      .toEqual({ action: 'resolve', rule: 'caller_phone_added' });
    // Event logged but the number is no longer on any slot → stays open.
    expect(classifyTriageItem(item({ ...base, customer_phone: '+19415559999' }), evidenceFor('t1', { caller_phone_added: true }), { now: NOW })).toBeNull();
    // On a slot but no post-card human event (the pass itself may have written it) → stays open.
    expect(classifyTriageItem(item({ ...base, customer_phone: '+19415550123' }), evidenceFor('t1', {}), { now: NOW })).toBeNull();
    // A confirmed-but-unbooked call keeps its card: the appointment is still
    // owed. The CARD's filing-time status decides — the rolling extraction
    // (a reprocess may have rewritten it to 'requested') is never read.
    const confirmed = { ...base, customer_phone: '+19415550123', payload: { scheduling_window: { status: 'confirmed' } }, call_extraction: { ...NO_ADDR_EXTRACTION, scheduling: { status: 'requested' } } };
    expect(classifyTriageItem(item(confirmed), evidenceFor('t1', { caller_phone_added: true }), { now: NOW })).toBeNull();
    // Only a booking answering the snapshotted ask (the booking arm's
    // evidence) counts as the confirmed appointment.
    expect(classifyTriageItem(item(confirmed), evidenceFor('t1', { caller_phone_added: true, booking_after_card: true }), { now: NOW }))
      .toEqual({ action: 'resolve', rule: 'caller_phone_added' });
    // The base payload's scheduling_status serves when the card has no window.
    expect(classifyTriageItem(item({ ...base, customer_phone: '+19415550123', payload: { flag: 'caller_not_authorized', scheduling_status: 'confirmed' } }), evidenceFor('t1', { caller_phone_added: true }), { now: NOW })).toBeNull();
    expect(classifyTriageItem(item({ ...base, customer_phone: '+19415550123', payload: { flag: 'caller_not_authorized', scheduling_status: 'requested' } }), evidenceFor('t1', { caller_phone_added: true }), { now: NOW }))
      .toEqual({ action: 'resolve', rule: 'caller_phone_added' });
    // No status at all (a pre-snapshot card) → cannot prove it was not confirmed → stays open.
    expect(classifyTriageItem(item({ ...base, customer_phone: '+19415550123', payload: { flag: 'caller_not_authorized' } }), evidenceFor('t1', { caller_phone_added: true }), { now: NOW })).toBeNull();
  });

  test('not_confirmed resolves on a booking created after the card', () => {
    expect(classifyTriageItem(item({ reason_code: 'not_confirmed' }), evidenceFor('t1', { booking_after_card: true }), { now: NOW }))
      .toEqual({ action: 'resolve', rule: 'booking_created' });
    expect(classifyTriageItem(item({ reason_code: 'not_confirmed' }), noBookings, { now: NOW })).toBeNull();
  });

  test('address cards resolve on a completed visit only when every heard address matches the on-file street', () => {
    const heard = {
      reason_code: 'address_unverifiable',
      customer_address_line1: '1234 Palm Ave',
      customer_address_line2: 'Apt 2', // the raw reading names unit 2 — units are identity
      customer_created_at: CUSTOMER_AFTER, // customer born from the call — address_moot cannot fire
      payload: { scheduling_status: null, flag: 'address_unverifiable', address_as_heard: '1234 Palm Avenue', heard_address: { street_line_1: '1234 Palm Ave', raw_text: '1234 palm ave unit 2' } },
    };
    expect(classifyTriageItem(item(heard), evidenceFor('t1', { visit_completed_at_address: true }), { now: NOW }))
      .toEqual({ action: 'resolve', rule: 'visit_completed_at_address' });
    // A confirmed call held solely on its address card keeps it until a
    // booking answers the snapshotted ask — an unrelated visit completing
    // at the address is not the confirmed appointment.
    const confirmedHeard = { ...heard, payload: { ...heard.payload, scheduling_status: 'confirmed' } };
    expect(classifyTriageItem(item(confirmedHeard), evidenceFor('t1', { visit_completed_at_address: true }), { now: NOW })).toBeNull();
    expect(classifyTriageItem(item(confirmedHeard), evidenceFor('t1', { visit_completed_at_address: true, booking_after_card: true }), { now: NOW }))
      .toEqual({ action: 'resolve', rule: 'visit_completed_at_address' });
    // A different house number anywhere in the heard set fails closed.
    expect(classifyTriageItem(item({ ...heard, payload: { ...heard.payload, address_as_heard: '1236 Palm Ave' } }), evidenceFor('t1', { visit_completed_at_address: true }), { now: NOW })).toBeNull();
    // No heard address at all → nothing to prove (address_moot owns that shape).
    expect(classifyTriageItem(item({ ...heard, payload: { flag: 'address_unverifiable' } }), evidenceFor('t1', { visit_completed_at_address: true }), { now: NOW })).toBeNull();
    // The rolling extraction is never a reading — only the card's snapshot is.
    expect(classifyTriageItem(item({ ...heard, payload: { flag: 'address_unverifiable' }, call_extraction: { property: { service_address: { street_line_1: '1234 Palm Ave' } } } }), evidenceFor('t1', { visit_completed_at_address: true }), { now: NOW })).toBeNull();
    // No visit evidence → open.
    expect(classifyTriageItem(item(heard), evidenceFor('t1', {}), { now: NOW })).toBeNull();
  });

  test('no evidence map (gate off) → the evidence codes behave exactly as before', () => {
    for (const code of ['quote_promised', 'email_unverified', 'caller_not_authorized', 'not_confirmed']) {
      expect(classifyTriageItem(item({ reason_code: code, created_at: OLD_31D }), noBookings, { now: NOW })).toBeNull();
    }
  });
});

describe('evidence helpers', () => {
  test('heardAddressMatchesOnFile uses the shared suffix-aware street key, locality and unit, and fails closed', () => {
    const snap = (heard_address, over = {}) => item({ customer_address_line1: '77 Oak St', customer_city: 'Bradenton', customer_zip: '34205', payload: { heard_address }, ...over });
    const heard = (line) => snap({ street_line_1: line });
    expect(heardAddressMatchesOnFile(heard('77 oak street'))).toBe(true);
    expect(heardAddressMatchesOnFile(snap({ raw_text: '77 oak street, bradenton' }))).toBe(true);
    // Same number, different street type = a different street.
    expect(heardAddressMatchesOnFile(heard('77 Oak Ave'))).toBe(false);
    expect(heardAddressMatchesOnFile(heard('77 Oak'))).toBe(false);
    // A bare street with no house number proves nothing.
    expect(heardAddressMatchesOnFile(heard('Oak St'))).toBe(false);
    // No on-file street, no snapshot, or a snapshot with no readings → false.
    expect(heardAddressMatchesOnFile(snap({ street_line_1: '77 Oak St' }, { customer_address_line1: null }))).toBe(false);
    expect(heardAddressMatchesOnFile(item({ customer_address_line1: '77 Oak St', payload: {} }))).toBe(false);
    expect(heardAddressMatchesOnFile(snap({ street_line_1: null, raw_text: null }))).toBe(false);
    // A matching structured reading cannot hide an unkeyable raw reading.
    expect(heardAddressMatchesOnFile(snap({ street_line_1: '77 Oak Street', raw_text: 'Oak Street' }))).toBe(false);
    // Locality is compared when the reading carries it.
    expect(heardAddressMatchesOnFile(snap({ street_line_1: '77 Oak St', city: 'Bradenton', postal_code: '34205-1234' }))).toBe(true);
    expect(heardAddressMatchesOnFile(snap({ street_line_1: '77 Oak St', city: 'Tampa' }))).toBe(false);
    expect(heardAddressMatchesOnFile(snap({ street_line_1: '77 Oak St', postal_code: '33601' }))).toBe(false);
    expect(heardAddressMatchesOnFile(item({ customer_address_line1: '77 Oak St', customer_city: 'Bradenton', customer_zip: '34205', payload: { address_as_heard: '77 Oak St, Tampa FL 33601' } }))).toBe(false);
    expect(heardAddressMatchesOnFile(item({ customer_address_line1: '77 Oak St', customer_city: 'Bradenton', customer_zip: '34205', payload: { address_as_heard: '77 Oak Street, Bradenton, FL 34205' } }))).toBe(true);
    // A reading that carries a locality the file LACKS cannot be established.
    expect(heardAddressMatchesOnFile(snap({ street_line_1: '77 Oak St', city: 'Tampa' }, { customer_city: null, customer_zip: null }))).toBe(false);
    // Units are identity: a reading naming a unit the file lacks or differs from fails.
    expect(heardAddressMatchesOnFile(heard('77 Oak St Apt 4'))).toBe(false);
    expect(heardAddressMatchesOnFile(snap({ street_line_1: '77 Oak St', street_line_2: '#4' }, { customer_address_line2: 'Unit 4' }))).toBe(true);
    expect(heardAddressMatchesOnFile(snap({ street_line_1: '77 Oak St', street_line_2: 'Unit A' }, { customer_address_line2: 'Unit B' }))).toBe(false);
    // A unit-only fragment with no street is an ask about some address that cannot be keyed.
    expect(heardAddressMatchesOnFile(snap({ street_line_2: 'Unit 4' }))).toBe(false);
  });

  test('callerPhoneOnFile matches any of the five slots by digits, outbound uses to_phone', () => {
    expect(callerPhoneOnFile(item({ call_direction: 'inbound', call_from_phone: '19415550100', customer_secondary_phone: '(941) 555-0100' }))).toBe(true);
    expect(callerPhoneOnFile(item({ call_direction: 'outbound', call_to_phone: '+19415550100', call_from_phone: '+19415550999', customer_service_contact3_phone: '9415550100' }))).toBe(true);
    expect(callerPhoneOnFile(item({ call_direction: 'inbound', call_from_phone: '+19415550100', customer_phone: '+19415550101' }))).toBe(false);
  });

  test('capturedEmails is the card\'s filing-time release target only — never the candidates or the call extraction', () => {
    expect(capturedEmails(item({
      call_extraction_v1: JSON.stringify({ email: 'Other@Example.com' }),
      payload: { email_release_target: 'Pat@Example.com', email_candidates: [{ value: 'pat@example.com' }, { value: 'PAT.S@example.com' }] },
    }))).toEqual(['pat@example.com']);
    expect(capturedEmails(item({
      call_extraction_v1: JSON.stringify({ email: 'Other@Example.com' }),
      payload: { email_candidates: [{ value: 'pat@example.com' }] },
    }))).toEqual([]);
  });

  test('requested service tokens ignore generic words; service types match on a specific token', () => {
    const categories = requestedServiceTokens(item({ payload: { scheduling_window: { requested_service_categories: ['pest_control', 'mosquito_control', 'control'] } } }));
    // One requirement per category, each the token lists that answer it
    // (a stopword-only category yields none).
    expect(categories).toEqual([[['pest']], [['mosquito']]]);
    const [pest, mosquito] = categories;
    // The call's rolling extraction is never the source (a reprocess rewrites it).
    expect(requestedServiceTokens(item({ payload: { scheduling_window: {} }, call_extraction: { service_request: { primary_service_category: 'pest_control' } } }))).toEqual([]);
    expect(serviceTypeMatches('Quarterly Pest Control', pest)).toBe(true);
    expect(serviceTypeMatches('Mosquito Treatment', mosquito)).toBe(true);
    expect(serviceTypeMatches('Lawn Care', pest)).toBe(false);
    expect(serviceTypeMatches('Pest Control', [])).toBe(false);
    // EVERY token of the category must appear — a related service sharing
    // one token is not the requested one.
    const [drywood] = requestedServiceTokens(item({ payload: { scheduling_window: { requested_service_categories: ['drywood_termite'] } } }));
    expect(serviceTypeMatches('Subterranean Termite Treatment', drywood)).toBe(false);
    expect(serviceTypeMatches('Drywood Termite Treatment', drywood)).toBe(true);
    const [exclusion] = requestedServiceTokens(item({ payload: { scheduling_window: { requested_service_categories: ['rodent_exclusion'] } } }));
    expect(serviceTypeMatches('Rodent Control', exclusion)).toBe(false);
    expect(serviceTypeMatches('Rodent Control rodent_exclusion', exclusion)).toBe(true);
    // A category the catalog books under ONE service is answered by that
    // service's words too (v2PrimaryLabelForCategory): stinging_insect is
    // "Bee / Wasp Nest Removal" under specialty on a booking, while the
    // engine's own estimate line carries the enum (codex r22 P2).
    const [stinging] = requestedServiceTokens(item({ payload: { scheduling_window: { requested_service_categories: ['stinging_insect'] } } }));
    expect(stinging).toEqual([['stinging', 'insect'], ['wasp', 'nest'], ['bee', 'wasp', 'nest', 'removal']]);
    expect(serviceTypeMatches('Bee / Wasp Nest Removal specialty', stinging)).toBe(true);
    expect(serviceTypeMatches('Stinging Insect — Paper Wasp', stinging)).toBe(true);
    expect(serviceTypeMatches('Quarterly Pest Control specialty', stinging)).toBe(false);
    expect(serviceTypeMatches('Wasp Nest Removal', stinging)).toBe(true);
    expect(serviceTypeMatches('Wasp Removal', stinging)).toBe(false);
    // The words the compose path scans a category as answer it too: the
    // bundled WaveGuard category is pest control in both category maps, so
    // a pest booking or line answers a card that snapshotted the bundle
    // with no specific service (codex r27 P2). One answer per distinct list.
    const [bundled] = requestedServiceTokens(item({ payload: { scheduling_window: { requested_service_categories: ['bundled_waveguard'] } } }));
    expect(bundled).toEqual([['bundled', 'waveguard'], ['pest']]);
    expect(serviceTypeMatches('Quarterly Pest Control', bundled)).toBe(true);
    expect(serviceTypeMatches('Lawn Care', bundled)).toBe(false);
    expect(requestedServiceTokens(item({ payload: { scheduling_window: { requested_service_categories: ['pest_general'] } } }))).toEqual([[['pest']]]);
    // The specific service the caller named REPLACES the PRIMARY category
    // as one requirement: a flea treatment filed under pest_general is not
    // a generic pest booking, it is one ask, not two, and the exact
    // call-created booking ("Flea Treatment", specialty, no category
    // snapshot) answers it (codex r31 P2).
    // (a specific requirement also carries its registered identity beside
    // the token lists — compared as plain token lists here)
    const plain = (reqs) => reqs.map((r) => [...r]);
    const flea = requestedServiceTokens(item({ payload: { scheduling_window: { requested_service_categories: ['pest_general'], requested_specific_service: 'Flea Treatment' } } }));
    expect(plain(flea)).toEqual([[['flea', 'treatment']]]);
    expect(flea[0].family).toBe('flea');
    expect(serviceTypeMatches('Flea Treatment', flea[0])).toBe(true);
    expect(plain(requestedServiceTokens(item({ payload: { scheduling_window: { requested_service_categories: [], requested_specific_service: 'Flea Treatment' } } })))).toEqual([[['flea', 'treatment']]]);
    // A specific name keeps its subtype words — only connectors and the
    // bare "service" wrapper drop — so "Rodent Control" named by the
    // caller is not answered by a rodent exclusion (codex r34 P1).
    const [rodentControl] = requestedServiceTokens(item({ payload: { scheduling_window: { requested_service_categories: ['rodent'], requested_specific_service: 'Rodent Control Service' } } }));
    expect([...rodentControl]).toEqual([['rodent', 'control']]);
    expect(serviceTypeMatches('Rodent Exclusion rodent_exclusion', rodentControl)).toBe(false);
    expect(serviceTypeMatches('Rodent Control rodent', rodentControl)).toBe(true);
    expect(plain(requestedServiceTokens(item({ payload: { scheduling_window: { requested_service_categories: ['stinging_insect'], requested_specific_service: 'Yellow Jacket' } } })))).toEqual([[['yellow', 'jacket']]]);
    // quote_promised cards carry the same ask under quote_scope.
    expect(requestedServiceTokens(item({ payload: { quote_scope: { requested_service_categories: ['lawn_care'] } } }))).toEqual([[['lawn']]]);
    expect(flea.every((tokens) => serviceTypeMatches('Quarterly Pest Control pest_control', tokens))).toBe(false);
    expect(flea.every((tokens) => serviceTypeMatches('Flea Treatment pest_control', tokens))).toBe(true);
  });

  test('a delivered estimate keeps the quote only when distinct priced lines, at the asked cadence, cover every requested service at the asked address', () => {
    const none = { street_line_1: null, street_line_2: null, city: null, postal_code: null, raw_text: null, additional_properties: 0 };
    const base = { call_log_id: 'call-1', call_customer_id: 'cust-1', customer_address_line1: '77 Oak St', customer_city: 'Bradenton', customer_zip: '34205' };
    const card = (scope) => item({ ...base, reason_code: 'quote_promised', payload: { quote_scope: { requested_service_categories: ['pest_general', 'lawn_care'], requested_specific_service: 'Flea Treatment', requested_service_intent: 'preventative_one_time', requested_address: none, ...scope } } });
    // The engine's typed lines: a recurring pest program, a one-time flea
    // treatment and a one-time lawn treatment.
    // Every fixture is read as its send delivered it: the stamp the send
    // route writes beside the pricing bundle (codex r25 P1).
    const delivered = (row) => ({ ...row, estimate_data: { ...(row.estimate_data || {}), sendSnapshot: { scope: deliveredEstimateScope(row) } } });
    const est = (over) => delivered({ id: 'e1', service_interest: null, address: '77 Oak Street, Bradenton, FL 34205', estimate_data: { result: { recurring: { services: [{ name: 'Pest Control', mo: 40 }], grandTotal: 40 }, oneTime: { items: [{ service: 'Flea Treatment', price: 150 }, { service: 'One-Time Lawn Treatment', price: 90 }] } } }, ...over });
    expect(estimateCoversAsk(card({}), est({}))).toBe(true);
    // The live row is not the quote: a proposal re-authored in place after
    // the send (deliveryState kept, no new handoff) can widen its lines
    // past what went out — coverage reads the delivered stamp, and a row
    // (or sibling) with no stamp proves nothing (codex r25 P1).
    const fleaOnlyStamp = deliveredEstimateScope({ address: '77 Oak Street, Bradenton, FL 34205', estimate_data: { result: { oneTime: { items: [{ service: 'Flea Treatment', price: 150 }] } } } });
    expect(estimateCoversAsk(card({}), { ...est({}), estimate_data: { ...est({}).estimate_data, sendSnapshot: { scope: fleaOnlyStamp } } })).toBe(false);
    expect(estimateCoversAsk(card({}), { ...est({}), estimate_data: { ...est({}).estimate_data, sendSnapshot: {} } })).toBe(false);
    // A resend overwrites the latest scope; the stamp's scopeHistory keeps
    // the earlier complete revision, judged on its own — and a revision
    // delivered BEFORE the card never counts (codex r32 P2).
    const full = deliveredEstimateScope(est({}));
    const later = new Date(new Date(FRESH).getTime() + 3600 * 1000).toISOString();
    const earlier = new Date(new Date(FRESH).getTime() - 3600 * 1000).toISOString();
    const revised = (scopeHistory) => ({ ...est({}), estimate_data: { ...est({}).estimate_data, sendSnapshot: { scope: fleaOnlyStamp, scopeHistory } } });
    expect(estimateCoversAsk(card({}), revised([{ deliveredAt: later, scope: full }, { deliveredAt: later, scope: fleaOnlyStamp }]))).toBe(true);
    expect(estimateCoversAsk(card({}), revised([{ deliveredAt: earlier, scope: full }, { deliveredAt: later, scope: fleaOnlyStamp }]))).toBe(false);
    expect(estimateCoversAsk(card({}), revised([{ deliveredAt: earlier, scope: full }]))).toBe(false);
    // Two incomplete revisions never pool into one complete quote.
    const lawnOnlyStamp = deliveredEstimateScope({ address: '77 Oak Street, Bradenton, FL 34205', estimate_data: { result: { oneTime: { items: [{ service: 'One-Time Lawn Treatment', price: 90 }] } } } });
    expect(estimateCoversAsk(card({}), revised([{ deliveredAt: later, scope: fleaOnlyStamp }, { deliveredAt: later, scope: lawnOnlyStamp }]))).toBe(false);
    // A generic pest program is not the flea treatment, and the engine's
    // input flag beside typed lines selects a service without pricing it.
    const generic = { result: { recurring: { services: [{ name: 'Pest Control', mo: 40 }, { name: 'Lawn Care Program', mo: 60 }] }, oneTime: { items: [{ service: 'One-Time Lawn Treatment', price: 90 }] } } };
    expect(estimateCoversAsk(card({}), est({ estimate_data: generic }))).toBe(false);
    expect(estimateCoversAsk(card({}), est({ estimate_data: { ...generic, inputs: { svcFlea: true } }, onetime_total: 240 }))).toBe(false);
    // A legacy row with no typed lines is ONE line — service_interest, the
    // reader's families and the svc* flags — at the cadence its totals show.
    const legacy = (over) => est({ estimate_data: {}, service_interest: 'Flea Treatment', onetime_total: 150, ...over });
    const fleaOnly = card({ requested_service_categories: ['pest_general'] });
    expect(estimateCoversAsk(fleaOnly, legacy({}))).toBe(true);
    expect(estimateCoversAsk(fleaOnly, legacy({ onetime_total: null, monthly_total: 40 }))).toBe(false);
    // ...and a flag-only legacy row — the bare "Flea", no "treatment" word
    // — still answers it by IDENTITY: the compose vocabulary reads the flea
    // family from both the ask and the line (codex r37 P2).
    expect(estimateCoversAsk(fleaOnly, legacy({ estimate_data: { inputs: { svcFlea: true } }, service_interest: 'Pest Control' }))).toBe(true);
    expect(estimateCoversAsk(card({ requested_service_categories: ['pest_general'], requested_specific_service: null }), legacy({ estimate_data: { inputs: { svcFlea: true } }, service_interest: 'Pest Control' }))).toBe(true);
    // ...and one line answers one service: the lawn ask needs a sibling.
    expect(estimateCoversAsk(card({}), legacy({}))).toBe(false);
    // A service the estimate lacks counts when a sibling in its group prices
    // it — at the asked address (codex r18 P1) and at the asked cadence.
    const partial = est({ estimate_data: { result: { oneTime: { items: [{ service: 'Flea Treatment', price: 150 }] } } } });
    expect(estimateCoversAsk(card({}), partial)).toBe(false);
    const lawnSibling = (over) => delivered({ id: 'e2', service_interest: 'Lawn Care', estimate_data: {}, onetime_total: 90, address: '77 Oak Street, Bradenton, FL 34205', ...over });
    expect(estimateCoversAsk(card({}), partial, [lawnSibling({})])).toBe(true);
    expect(estimateCoversAsk(card({}), partial, [{ ...lawnSibling({}), estimate_data: {} }])).toBe(false);
    expect(estimateCoversAsk(card({}), partial, [lawnSibling({ address: '5 Pine Ave, Sarasota, FL 34236' })])).toBe(false);
    expect(estimateCoversAsk(card({}), partial, [lawnSibling({ address: null })])).toBe(false);
    expect(estimateCoversAsk(card({}), partial, [lawnSibling({ onetime_total: null })])).toBe(false);
    // Sibling revisions pair with the cited revision's GROUP handoff, never
    // with a later one: a flea-only anchor delivered at T1 beside a lawn
    // sibling delivered at T2 is two incomplete handoffs, not one quote
    // (codex r33 P1).
    const t2 = new Date(new Date(FRESH).getTime() + 2 * 3600 * 1000).toISOString();
    const withHistory = (row, scopeHistory) => ({ ...row, estimate_data: { ...row.estimate_data, sendSnapshot: { scope: scopeHistory.at(-1).scope, scopeHistory } } });
    const anchorT1 = withHistory(partial, [{ deliveredAt: later, scope: fleaOnlyStamp }]);
    const lawnScope = deliveredEstimateScope(lawnSibling({}));
    expect(estimateCoversAsk(card({}), anchorT1, [withHistory(lawnSibling({}), [{ deliveredAt: later, scope: lawnScope }])])).toBe(true);
    expect(estimateCoversAsk(card({}), anchorT1, [withHistory(lawnSibling({}), [{ deliveredAt: t2, scope: lawnScope }])])).toBe(false);
    expect(estimateCoversAsk(card({}), anchorT1, [withHistory(lawnSibling({}), [{ deliveredAt: t2, scope: lawnScope }, { deliveredAt: later, scope: lawnScope }])])).toBe(true);
    // Cadence binds to the LINE answering the service (codex r19 P1): a
    // recurring-plan ask for pest is not kept by a one-time pest job beside
    // a recurring lawn program; an explicit one-time ask is.
    const plan = { requested_service_categories: ['pest_general'], requested_specific_service: null, requested_service_intent: 'recurring_membership_inquiry' };
    const mixed = est({ estimate_data: { result: { recurring: { services: [{ name: 'Lawn Care Program', mo: 60 }] }, oneTime: { items: [{ service: 'One-Time Pest Treatment', price: 120 }] } } } });
    expect(estimateCoversAsk(card(plan), mixed)).toBe(false);
    expect(estimateCoversAsk(card(plan), est({}))).toBe(true);
    const oneTimePest = { ...plan, requested_service_intent: 'preventative_one_time' };
    expect(estimateCoversAsk(card(oneTimePest), mixed)).toBe(true);
    expect(estimateCoversAsk(card(oneTimePest), est({ estimate_data: generic }))).toBe(false);
    // Any other intent takes either cadence; a snapshot with no intent nothing.
    expect(estimateCoversAsk(card({ ...plan, requested_service_intent: 'active_infestation_treatment' }), mixed)).toBe(true);
    expect(estimateCoversAsk(card({ requested_service_intent: null }), est({}))).toBe(false);
    // An item included ON the program is priced into the recurring plan: it
    // quotes no standalone one-time job.
    const onProgram = est({ estimate_data: { result: { recurring: { services: [{ name: 'Pest Control', mo: 40 }] }, oneTime: { specItems: [{ name: 'Wasp/Bee', price: 0, det: 'Included on program', onProg: true }] } } } });
    const wasp = (intent) => card({ requested_service_categories: ['pest_general'], requested_specific_service: 'Wasp', requested_service_intent: intent });
    expect(estimateCoversAsk(wasp('preventative_one_time'), onProgram)).toBe(false);
    expect(estimateCoversAsk(wasp('recurring_membership_inquiry'), onProgram)).toBe(true);
    // A placeholder prices nothing (codex r20 P1): a quote-required or
    // manual-review entry, or one with no positive amount, is not a line —
    // even after the authoring route cleared its quote-required boolean.
    const oneTimePestAsk = card(oneTimePest);
    const withPlaceholder = (entry) => est({ estimate_data: { result: { recurring: { services: [{ name: 'Lawn Care Program', mo: 60 }] }, specItems: [entry] } } });
    expect(estimateCoversAsk(oneTimePestAsk, withPlaceholder({ service: 'commercial_pest', quoteRequired: true, price: null }))).toBe(false);
    expect(estimateCoversAsk(oneTimePestAsk, withPlaceholder({ service: 'commercial_pest', quoteRequired: false, requiresManualReview: true, price: null }))).toBe(false);
    expect(estimateCoversAsk(oneTimePestAsk, withPlaceholder({ service: 'commercial_pest', quoteRequired: false, price: null }))).toBe(false);
    expect(estimateCoversAsk(oneTimePestAsk, withPlaceholder({ service: 'One-Time Pest Treatment', requiresCustomQuote: true, price: 120 }))).toBe(false);
    // A PRICED line that only asked for review was acknowledged and sent —
    // the send gate refuses quoteRequired / requiresCustomQuote, not
    // requiresManualReview — so it stays in the delivered scope (codex r39 P2).
    expect(estimateCoversAsk(oneTimePestAsk, withPlaceholder({ service: 'One-Time Pest Treatment', requiresManualReview: true, price: 120 }))).toBe(true);
    expect(estimateCoversAsk(oneTimePestAsk, withPlaceholder({ service: 'One-Time Pest Treatment' }))).toBe(false);
    expect(estimateCoversAsk(oneTimePestAsk, withPlaceholder({ service: 'One-Time Pest Treatment', price: 120 }))).toBe(true);
    // An AUTHORED proposal is the quote: its programs / corrective work
    // replace the engine lines (the cleared placeholder AND the engine's
    // lawn program count for nothing) (codex r20 P1).
    const authored = est({ estimate_data: {
      proposal: { enabled: true, programs: [{ service: 'pest', label: 'Quarterly Pest Program', frequencyPerYear: 4, pricePerApplication: 100 }], correctiveWork: [{ label: 'Flea Treatment', amount: 150 }] },
      result: { recurring: { services: [{ name: 'Lawn Care Program', mo: 60 }] }, specItems: [{ service: 'commercial_pest', quoteRequired: false, price: null }] },
    } });
    expect(estimateCoversAsk(card(plan), authored)).toBe(true);
    expect(estimateCoversAsk(card({ requested_service_categories: ['pest_general'] }), authored)).toBe(true);
    expect(estimateCoversAsk(card({ requested_service_categories: ['lawn_care'], requested_specific_service: null }), authored)).toBe(false);
    expect(estimateCoversAsk(card({ ...plan, requested_service_categories: ['lawn_care'] }), authored)).toBe(false);
    // A legacy authored proposal itemizes per BUILDING: a line's service is
    // its description (the canonical normalizer's one name field) and the
    // building it sits under is a place, not a service (codex r22 P2).
    const towers = est({ estimate_data: { proposal: { enabled: true, buildings: [{ name: 'Lawn House', lineItems: [{ description: 'Monthly pest', unitPrice: 200, frequency: 'monthly' }] }] } } });
    expect(estimateCoversAsk(card(plan), towers)).toBe(true);
    expect(estimateCoversAsk(card({ ...plan, requested_service_categories: ['lawn_care'] }), towers)).toBe(false);
    // Authored text gains a family only where the compose path's
    // word-bounded scan vouches for it — the shared reader's pest pattern
    // reads the bare word "general" as Pest Control (and "advanced" as
    // termite): "General lawn maintenance" prices lawn care, not pest
    // control (codex r27 P1). A program's validated family still answers
    // through its catalog label; a corrective flea line still reads as
    // pest work (the reader's grouping, vouched by the scan's flea family).
    const lawnAsk = card({ ...plan, requested_service_categories: ['lawn_care'] });
    const generalLawn = est({ estimate_data: { proposal: { enabled: true, buildings: [{ name: 'Main', lineItems: [{ description: 'General lawn maintenance', unitPrice: 200, frequency: 'monthly' }] }] } } });
    expect(estimateCoversAsk(card(plan), generalLawn)).toBe(false);
    expect(estimateCoversAsk(lawnAsk, generalLawn)).toBe(true);
    const advancedTurf = est({ estimate_data: { proposal: { enabled: true, buildings: [{ name: 'Main', lineItems: [{ description: 'Advanced turf program', unitPrice: 200, frequency: 'monthly' }] }] } } });
    expect(estimateCoversAsk(card({ ...plan, requested_service_categories: ['termite'], requested_specific_service: null }), advancedTurf)).toBe(false);
    expect(estimateCoversAsk(lawnAsk, advancedTurf)).toBe(true);
    const turfProgram = est({ estimate_data: { proposal: { enabled: true, programs: [{ service: 'lawn', label: 'Bermuda program', frequencyPerYear: 8, pricePerApplication: 90 }] } } });
    expect(estimateCoversAsk(card(plan), turfProgram)).toBe(false);
    expect(estimateCoversAsk(lawnAsk, turfProgram)).toBe(true);
    expect(deliveredEstimateScope(turfProgram).lines).toEqual([{ names: ['Bermuda program', 'lawn', 'Lawn Care', 'Every 6 Weeks'], recurring: true, oneTime: false, authored: true, identity: { service: 'lawn_care', program: null, visits: 8 } }]);
    // The engine's stinging line carries the category enum as its service
    // key; the enum's own words answer it (codex r22 P2).
    const wasps = card({ requested_service_categories: ['stinging_insect'], requested_specific_service: null });
    expect(estimateCoversAsk(wasps, est({ estimate_data: { result: { oneTime: { items: [{ service: 'stinging_insect', name: 'Stinging Insect — Paper Wasp', price: 150 }] } } } }))).toBe(true);
    expect(estimateCoversAsk(wasps, est({ estimate_data: { result: { oneTime: { items: [{ service: 'One-Time Pest Treatment', price: 120 }] } } } }))).toBe(false);
    // The raw engine lineItems (no typed containers) mix cadences and are
    // read row by row: annual / monthly money is a program, any other
    // priced row a one-time job — a mixed quote keeps its one-time services
    // (codex r23 P2).
    const raw = est({ estimate_data: { engineResult: { lineItems: [{ service: 'pest_control', name: 'Quarterly Pest Control', annual: 480, monthly: 40 }, { service: 'flea', name: 'Flea Treatment', price: 150 }, { service: 'rodent_exclusion', name: 'Rodent Exclusion', total: 900 }] } } });
    // Components of ONE project share its service key and its words; they
    // are one line, not several — an exclusion quote's wire mesh + minimum
    // cannot answer "rodent exclusion" AND "rodent control" (codex r31 P1).
    const rodentAsk = card({ requested_service_categories: ['rodent_exclusion', 'rodent'], requested_specific_service: null, requested_service_intent: 'preventative_one_time' });
    const components = (extra) => est({ estimate_data: { engineResult: { lineItems: [{ service: 'rodent_exclusion', name: 'Rodent exclusion — wire mesh', price: 400 }, { service: 'rodent_exclusion', name: 'Rodent exclusion — minimum', price: 150 }, ...extra] } } });
    expect(estimateCoversAsk(rodentAsk, components([]))).toBe(false);
    expect(estimateCoversAsk(rodentAsk, components([{ service: 'rodent_control', name: 'Rodent Control', price: 200 }]))).toBe(true);
    expect(deliveredEstimateScope(components([])).lines).toEqual([{ names: ['rodent_exclusion', 'Rodent exclusion — wire mesh', 'Rodent exclusion — minimum'], recurring: false, oneTime: true, identity: { service: 'rodent_exclusion', program: null, visits: null }}]);
    expect(estimateCoversAsk(card({ requested_service_categories: ['pest_general'] }), raw)).toBe(true);
    expect(estimateCoversAsk(card(plan), raw)).toBe(true);
    expect(estimateCoversAsk(card({ ...plan, requested_specific_service: 'Flea Treatment' }), raw)).toBe(false);
    expect(estimateCoversAsk(card({ requested_service_categories: ['rodent_exclusion'], requested_specific_service: null }), raw)).toBe(true);
    expect(estimateCoversAsk(card({ ...plan, requested_service_categories: ['rodent_exclusion'] }), raw)).toBe(false);
    // ...a per-application-only row is a program; a row with only a generic
    // `amount` (a discount / credit line) prices nothing at either cadence.
    const perApp = est({ estimate_data: { engineResult: { lineItems: [{ service: 'lawn_care', name: 'Lawn Care Program', perApp: 60, visitsPerYear: 8 }, { service: 'waveguard_discount', name: 'Pest Control', amount: 25 }] } } });
    expect(estimateCoversAsk(card({ ...plan, requested_service_categories: ['lawn_care'] }), perApp)).toBe(true);
    expect(estimateCoversAsk(card({ requested_service_categories: ['lawn_care'], requested_specific_service: null }), perApp)).toBe(false);
    expect(estimateCoversAsk(card(plan), perApp)).toBe(false);
    expect(estimateCoversAsk(card({ requested_service_categories: ['pest_general'], requested_specific_service: null }), perApp)).toBe(false);
    // An estimate's address goes through the canonical estimates.address
    // parser: "77 Oak St, Unit 4, Bradenton, FL 34205" is the street, the
    // unit and the locality — not a city called "Unit 4" — so a unit
    // customer's quote prices the asked address, another unit's does not,
    // and a unit the file lacks cannot be established (codex r23 P2).
    const unitCard = item({ ...base, customer_address_line2: 'Unit 4', reason_code: 'quote_promised', payload: { quote_scope: { requested_service_categories: ['pest_general'], requested_specific_service: 'Flea Treatment', requested_service_intent: 'preventative_one_time', requested_address: none } } });
    expect(estimateCoversAsk(unitCard, est({ address: '77 Oak St, Unit 4, Bradenton, FL 34205' }))).toBe(true);
    expect(estimateCoversAsk(unitCard, est({ address: '77 Oak St, Unit 5, Bradenton, FL 34205' }))).toBe(false);
    expect(estimateCoversAsk(unitCard, est({}))).toBe(false);
    expect(estimateCoversAsk(card({ requested_service_categories: ['pest_general'] }), est({ address: '77 Oak St, Unit 4, Bradenton, FL 34205' }))).toBe(false);
    // An annual-only recurring row (a termite bond: annual set, mo zero) is
    // a priced recurring line (codex r21 P2).
    const bond = est({ estimate_data: { result: { recurring: { services: [{ name: 'Termite Bond (5-Year Term)', service: 'termite_bond_5', mo: 0, annual: 300 }, { name: 'Pest Control', mo: 40 }] } } } });
    expect(estimateCoversAsk(card({ ...plan, requested_service_categories: ['termite'] }), bond)).toBe(true);
    expect(estimateCoversAsk(card({ ...plan, requested_service_categories: ['termite'] }), est({ estimate_data: { result: { recurring: { services: [{ name: 'Termite Bond (5-Year Term)', mo: 0, annual: 0 }, { name: 'Pest Control', mo: 40 }] } } } }))).toBe(false);
    // ...an unpriced program is a placeholder too.
    const unpricedProgram = est({ estimate_data: { proposal: { enabled: true, programs: [{ service: 'pest', label: 'Quarterly Pest Program', frequencyPerYear: 4, pricePerApplication: 0 }] } } });
    expect(estimateCoversAsk(card(plan), unpricedProgram)).toBe(false);
    // Distinct requirements need distinct lines (codex r19 P1): a flea
    // treatment AND a separately requested general-pest quote are not both
    // answered by the one flea line, and the same entry persisted under both
    // result roots is one line, not two.
    const two = card({ requested_service_categories: ['pest_general', 'pest_general'] });
    expect(estimateCoversAsk(two, partial)).toBe(false);
    expect(estimateCoversAsk(two, est({ estimate_data: { result: { oneTime: { items: [{ service: 'Flea Treatment', price: 150 }, { service: 'General Pest Treatment', price: 120 }] } } } }))).toBe(true);
    const dup = { oneTime: { items: [{ service: 'Flea Treatment', price: 150 }] } };
    expect(estimateCoversAsk(two, est({ estimate_data: { result: dup, engineResult: dup } }))).toBe(false);
    // Another address, a street with no locality, or no address at all;
    // the property row it prices stands in for a missing address column.
    expect(estimateCoversAsk(card({}), est({ address: '5 Pine Ave, Sarasota, FL 34236' }))).toBe(false);
    expect(estimateCoversAsk(card({}), est({ address: '77 Oak Street' }))).toBe(false);
    expect(estimateCoversAsk(card({}), est({ address: null }))).toBe(false);
    expect(estimateCoversAsk(card({}), est({ address: null, property_address_line1: '77 Oak St', property_zip: '34205' }))).toBe(true);
    // ...and for a street-only column too — the property row proves WHICH
    // street (codex r24 P2); a street-only column with no property does not.
    expect(estimateCoversAsk(card({}), est({ address: '77 Oak Street', property_address_line1: '77 Oak St', property_city: 'Bradenton', property_zip: '34205' }))).toBe(true);
    expect(estimateCoversAsk(card({}), est({ address: '77 Oak Street', property_address_line1: '5 Pine Ave', property_city: 'Sarasota', property_zip: '34236' }))).toBe(false);
    // Intent on the estimate arm (codex r24 P1): an inspection ask is
    // answered only by an inspection line, a treatment ask never by one; a
    // quote-only ask by a line at either cadence.
    const termiteQuote = (intent) => card({ requested_service_categories: ['termite'], requested_specific_service: null, requested_service_intent: intent });
    const inspectionLine = est({ estimate_data: { result: { oneTime: { items: [{ service: 'WDO Inspection (Termite Letter)', price: 125 }] } } } });
    const treatmentLine = est({ estimate_data: { result: { oneTime: { items: [{ service: 'Termite Treatment', price: 900 }] } } } });
    expect(estimateCoversAsk(termiteQuote('inspection_only'), inspectionLine)).toBe(true);
    expect(estimateCoversAsk(termiteQuote('inspection_only'), treatmentLine)).toBe(false);
    expect(estimateCoversAsk(termiteQuote('preventative_one_time'), inspectionLine)).toBe(false);
    // The inspection_only CATEGORY (no specific service) asks with the
    // inspection vocabulary, not its enum spelling — "WDO Inspection" and
    // "Waves Assessment" carry no "only" (codex r39 P2).
    const inspectionCategory = (intent) => card({ requested_service_categories: ['inspection_only'], requested_specific_service: null, requested_service_intent: intent });
    expect(estimateCoversAsk(inspectionCategory('inspection_only'), inspectionLine)).toBe(true);
    expect(estimateCoversAsk(inspectionCategory('quote_only'), est({ estimate_data: { result: { oneTime: { items: [{ service: 'Waves Assessment', price: 75 }] } } } }))).toBe(true);
    expect(estimateCoversAsk(inspectionCategory('inspection_only'), treatmentLine)).toBe(false);
    // A recurring engine row carries its cadence as a number, never a
    // word; the frozen line spells it as the catalog does, so the catalog
    // name a card cites is answered at its cadence and no other (codex
    // r35 P2).
    const cadenceAsk = (name) => card({ requested_service_categories: ['pest_general'], requested_specific_service: name, requested_service_intent: 'recurring_membership_inquiry' });
    const rawQuarterly = est({ estimate_data: { engineResult: { lineItems: [{ service: 'pest_control', visitsPerYear: 4, monthly: 40 }] } } });
    const rawBiMonthly = est({ estimate_data: { result: { recurring: { services: [{ service: 'pest_control', name: 'Pest Control', frequency: 'bi_monthly', mo: 45 }] } } } });
    expect(estimateCoversAsk(cadenceAsk('Quarterly Pest Control Service'), rawQuarterly)).toBe(true);
    expect(estimateCoversAsk(cadenceAsk('Quarterly Pest Control Service'), rawBiMonthly)).toBe(false);
    expect(estimateCoversAsk(cadenceAsk('Bi-Monthly Pest Control Service'), rawBiMonthly)).toBe(true);
    // The seasonal mosquito program's structured identity beats its nine
    // visits (not "Every 6 Weeks"), and an authored program's
    // frequencyPerYear is its cadence (codex r36 P2 ×2).
    const mosquitoAsk = (name) => card({ requested_service_categories: ['mosquito'], requested_specific_service: name, requested_service_intent: 'recurring_membership_inquiry' });
    const seasonal = est({ estimate_data: { result: { recurring: { services: [{ service: 'mosquito', name: 'Mosquito (Seasonal)', selectedProgram: 'seasonal9', visits: 9, mo: 60 }] } } } });
    expect(estimateCoversAsk(mosquitoAsk('Seasonal Mosquito Control Service'), seasonal)).toBe(true);
    expect(estimateCoversAsk(mosquitoAsk('Monthly Mosquito Control Service'), seasonal)).toBe(false);
    const authoredQuarterly = est({ estimate_data: { proposal: { enabled: true, programs: [{ service: 'pest', label: 'Pest Control', frequencyPerYear: 4, pricePerApplication: 100 }] } } });
    expect(estimateCoversAsk(cadenceAsk('Quarterly Pest Control Service'), authoredQuarterly)).toBe(true);
    expect(estimateCoversAsk(cadenceAsk('Bi-Monthly Pest Control Service'), authoredQuarterly)).toBe(false);
    // Registered identity before spelling (codex r37): the card's catalog
    // service_key (stamped from the live catalog) resolves through the
    // public menu's request registry to the engine service + cadence, and
    // a frozen line's engine identity answers it with no words at all.
    const keyed = (c, key) => ({ ...c, requested_specific_service_key: key });
    const wordless = (over) => est({ estimate_data: { engineResult: { lineItems: [{ service: 'pest_control', monthly: 40, ...over }] } } });
    expect(estimateCoversAsk(keyed(cadenceAsk('Some Renamed Pest Product'), 'pest_general_quarterly'), wordless({ visitsPerYear: 4 }))).toBe(true);
    expect(estimateCoversAsk(keyed(cadenceAsk('Some Renamed Pest Product'), 'pest_general_quarterly'), wordless({ visitsPerYear: 6 }))).toBe(false);
    expect(estimateCoversAsk(keyed(cadenceAsk('Some Renamed Pest Product'), 'pest_general_quarterly'), wordless({}))).toBe(false);
    expect(estimateCoversAsk(cadenceAsk('Some Renamed Pest Product'), wordless({ visitsPerYear: 4 }))).toBe(false);
    // An authored mosquito program at nine visits is the seasonal program —
    // by identity (mosquito_seasonal → seasonal9 / 9 visits) and by word.
    const authoredSeasonal = est({ estimate_data: { proposal: { enabled: true, programs: [{ service: 'mosquito', label: 'Mosquito', frequencyPerYear: 9, pricePerApplication: 60 }] } } });
    expect(estimateCoversAsk(keyed(mosquitoAsk('Seasonal Mosquito Control Service'), 'mosquito_seasonal'), authoredSeasonal)).toBe(true);
    expect(estimateCoversAsk(mosquitoAsk('Seasonal Mosquito Control Service'), authoredSeasonal)).toBe(true);
    expect(estimateCoversAsk(keyed(mosquitoAsk('Monthly Mosquito Control Service'), 'mosquito_monthly'), authoredSeasonal)).toBe(false);
    // A building line item carries its cadence as a number too.
    const buildingLine = est({ estimate_data: { proposal: { enabled: true, buildings: [{ name: 'Main', lineItems: [{ description: 'Pest Control', frequency: 'per_application', visitsPerYear: 4, quantity: 1, unitPrice: 100 }] }] } } });
    expect(estimateCoversAsk(cadenceAsk('Quarterly Pest Control Service'), buildingLine)).toBe(true);
    expect(estimateCoversAsk(cadenceAsk('Monthly Pest Control Service'), buildingLine)).toBe(false);
    // A specialty family is an identity: the pricer's "Stinging Insect —
    // Paper Wasp" answers the catalog's "Bee / Wasp Nest Removal Service".
    const waspAsk = card({ requested_service_categories: ['stinging_insect'], requested_specific_service: 'Bee / Wasp Nest Removal Service', requested_service_intent: 'preventative_one_time' });
    const paperWasp = est({ estimate_data: { result: { oneTime: { items: [{ service: 'Stinging Insect — Paper Wasp', price: 175 }] } } } });
    expect(estimateCoversAsk(waspAsk, paperWasp)).toBe(true);
    expect(estimateCoversAsk(waspAsk, est({ estimate_data: { result: { oneTime: { items: [{ service: 'Flea Treatment', price: 150 }] } } } }))).toBe(false);
    // Numbers are words: a 10-year bond never closes a 5-year bond ask.
    const bondAsk = (name) => card({ requested_service_categories: ['termite'], requested_specific_service: name, requested_service_intent: 'quote_only' });
    const bondLine = (name) => est({ estimate_data: { result: { oneTime: { items: [{ service: name, price: 1200 }] } } } });
    expect(estimateCoversAsk(bondAsk('Termite Bond Service (5-Year Term)'), bondLine('Termite Bond (5-Year Term)'))).toBe(true);
    expect(estimateCoversAsk(bondAsk('Termite Bond Service (5-Year Term)'), bondLine('Termite Bond (10-Year Term)'))).toBe(false);
    // The catalog stamp: exact name or its rename counterpart → service_key.
    const catalog = [{ service_key: 'pest_general_quarterly', name: 'Quarterly Pest Control Service' }, { service_key: 'lawn_care_recurring', name: 'Bi-Monthly Lawn Care Service', engine_keys: '["lawn_care_x"]' }, { service_key: 'termite_slab_pretreat', name: 'Slab Pre-Treat Termite Service', engine_keys: ['pre_slab_termiticide', 'pre_slab_termidor'] }];
    const stamped = [cadenceAsk('quarterly pest control service'), cadenceAsk('Lawn Care Program Service'), cadenceAsk('Nothing Like It'), card({ requested_specific_service: null }), bondAsk('Slab Pre-Treat Termite Service')];
    stampSpecificServiceKeys(stamped, catalog);
    expect(stamped.map((i) => i.requested_specific_service_key)).toEqual(['pest_general_quarterly', 'lawn_care_recurring', null, undefined, 'termite_slab_pretreat']);
    expect(stamped.map((i) => i.requested_specific_service_engine_keys)).toEqual([[], ['lawn_care_x'], [], undefined, ['pre_slab_termiticide', 'pre_slab_termidor']]);
    expect(engineIdentityForCatalogKey('mosquito_seasonal')).toEqual({ services: ['mosquito'], program: 'seasonal9', visits: 9 });
    expect(engineIdentityForCatalogKey('rodent_trapping')).toBeNull();
    expect(engineIdentityForCatalogKey(null)).toBeNull();
    // A quote-on-request product has no public request; its catalog row's
    // registered engine keys are its identity, with no cadence of their own
    // (codex r39 P2): the engine's "Pre-Slab Termiticide Treatment" line
    // answers "Slab Pre-Treat Termite Service" by key, never by spelling.
    expect(engineIdentityForCatalogKey('termite_slab_pretreat', ['pre_slab_termiticide', 'pre_slab_termidor'])).toEqual({ services: ['pre_slab_termiticide', 'pre_slab_termidor'], program: null, visits: null });
    expect(engineIdentityForCatalogKey('termite_slab_pretreat', [])).toBeNull();
    const preSlabLine = est({ estimate_data: { engineResult: { lineItems: [{ service: 'pre_slab_termiticide', name: 'Pre-Slab Termiticide Treatment', price: 950 }] } } });
    expect(estimateCoversAsk(stamped[4], preSlabLine)).toBe(true);
    expect(estimateCoversAsk(bondAsk('Slab Pre-Treat Termite Service'), preSlabLine)).toBe(false);
    expect(estimateCoversAsk(stamped[4], bondLine('Termite Bond (5-Year Term)'))).toBe(false);
    // Only a UNIQUE live row is evidence (codex r40 P1): a name two live
    // rows share, a name whose rename counterpart is live too, and an
    // inactive row all stamp nothing — never the last row read.
    const ambiguous = [
      { service_key: 'pre_slab_a', name: 'Slab Pre-Treat Termite Service', engine_keys: ['pre_slab_termiticide'] },
      { service_key: 'pre_slab_b', name: 'Slab Pre-Treat Termite Service', engine_keys: ['termite_foam'] },
      { service_key: 'old_pest', name: 'Quarterly Pest Control Service', is_active: false, engine_keys: ['pest_control'] },
      { service_key: 'pest_general_quarterly', name: 'Quarterly Pest Control Service' },
      { service_key: 'lawn_care_recurring', name: 'Bi-Monthly Lawn Care Service' },
      { service_key: 'lawn_care_legacy', name: 'Lawn Care Program Service' },
    ];
    const ambiguousAsks = [bondAsk('Slab Pre-Treat Termite Service'), cadenceAsk('Lawn Care Program Service'), cadenceAsk('Quarterly Pest Control Service')];
    stampSpecificServiceKeys(ambiguousAsks, ambiguous);
    expect(ambiguousAsks.map((i) => [i.requested_specific_service_key, i.requested_specific_service_engine_keys])).toEqual([[null, []], [null, []], ['pest_general_quarterly', []]]);
    stampSpecificServiceKeys(ambiguousAsks, ambiguous.slice(2, 5));
    expect(ambiguousAsks.map((i) => i.requested_specific_service_key)).toEqual([null, 'lawn_care_recurring', 'pest_general_quarterly']);
    // An authored corrective line carries its engine service id as
    // identity, so the registered pre-slab identity answers through it
    // (codex r40 P2).
    const correctivePreSlab = est({ estimate_data: { proposal: { enabled: true, programs: [], correctiveWork: [{ service: 'pre_slab_termiticide', label: 'Pre-Slab Termiticide Treatment', amount: 950 }] } } });
    expect(estimateCoversAsk(stamped[4], correctivePreSlab)).toBe(true);
    expect(estimateCoversAsk(bondAsk('Slab Pre-Treat Termite Service'), correctivePreSlab)).toBe(false);
    // After a SERVER-authoritative reprice the old engineResult is stale:
    // a service the result no longer prices is not in the delivered scope;
    // any other row keeps the mixed shape (codex r40 P1).
    const rodentQuoteAsk = card({ requested_service_categories: ['rodent'], requested_specific_service: null, requested_service_intent: 'quote_only' });
    const repriced = { result: { oneTime: { items: [{ service: 'Flea Treatment', price: 150 }] } }, engineResult: { lineItems: [{ service: 'rodent_exclusion', name: 'Rodent Exclusion', total: 900 }] } };
    expect(estimateCoversAsk(rodentQuoteAsk, est({ pricing_authority: 'SERVER', estimate_data: repriced }))).toBe(false);
    expect(estimateCoversAsk(rodentQuoteAsk, est({ pricing_authority: 'CLIENT', estimate_data: repriced }))).toBe(true);
    expect(estimateCoversAsk(rodentQuoteAsk, est({ pricing_authority: 'SERVER', estimate_data: { engineResult: repriced.engineResult } }))).toBe(true);
    expect(estimateCoversAsk(termiteQuote('quote_only'), treatmentLine)).toBe(true);
    // A quote-only ask takes either subtype — the category / specific
    // service says what was quoted, so a delivered inspection quote closes
    // the inspection quote promise (codex r28 P2).
    expect(estimateCoversAsk(termiteQuote('quote_only'), inspectionLine)).toBe(true);
    expect(estimateCoversAsk(termiteQuote('quote_only'), est({ estimate_data: { result: { recurring: { services: [{ name: 'Termite Bond', annual: 300 }] } } } }))).toBe(true);
    expect(estimateCoversAsk(termiteQuote('complaint_or_callback'), treatmentLine)).toBe(false);
    // A call that named a second property is answered only when a delivered
    // estimate at EVERY property prices the ask (codex r24 P2) — the cited
    // row may be either property's; a second property the snapshot did not
    // record binds nothing.
    const pine = { street_line_1: '5 Pine Ave', street_line_2: null, city: 'Sarasota', postal_code: '34236', raw_text: null };
    const twoHomes = card({ requested_address: { ...none, additional_properties: 1, additional: [pine] } });
    const pineEstimate = est({ id: 'e2', address: '5 Pine Ave, Sarasota, FL 34236' });
    expect(estimateCoversAsk(twoHomes, est({}), [pineEstimate])).toBe(true);
    expect(estimateCoversAsk(twoHomes, pineEstimate, [est({})])).toBe(true);
    expect(estimateCoversAsk(twoHomes, est({}), [])).toBe(false);
    expect(estimateCoversAsk(twoHomes, est({}), [est({ id: 'e3', address: '9 Elm St, Venice, FL 34285' })])).toBe(false);
    expect(estimateCoversAsk(card({ requested_address: { ...none, additional_properties: 1 } }), est({}), [pineEstimate])).toBe(false);
    // The ask named another address: the estimate must price THAT one.
    const named = { ...none, street_line_1: '5 Pine Ave', city: 'Sarasota', postal_code: '34236' };
    expect(estimateCoversAsk(card({ requested_address: named }), est({}))).toBe(false);
    expect(estimateCoversAsk(card({ requested_address: named }), est({ address: '5 Pine Ave, Sarasota, FL 34236' }))).toBe(true);
    // A card filed before the snapshot existed has no ask to cover.
    expect(estimateCoversAsk(item({ ...base, reason_code: 'quote_promised', payload: { flag: 'quote_promised' } }), est({}))).toBe(false);
  });

  test('direct bookings are bound to the address the card asked for: on-file when none was named, the named address otherwise', () => {
    const none = { street_line_1: null, street_line_2: null, city: null, postal_code: null, raw_text: null, additional_properties: 0 };
    const base = { call_log_id: 'call-1', call_customer_id: 'cust-1', customer_address_line1: '77 Oak St', customer_city: 'Bradenton', customer_zip: '34205' };
    const card = (requested_address) => item({ ...base, reason_code: 'not_confirmed', created_at: FRESH, payload: { scheduling_window: { requested_date_range_start: '2026-07-30', requested_service_categories: ['pest_control'], requested_service_intent: 'preventative_one_time', requested_address } } });
    const places = new Map([['p1', { customer_id: 'cust-1', key: '77oakstreet', unit: '', city: 'Bradenton', zip: '34205' }]]);
    const later = new Date(new Date(FRESH).getTime() + 3600 * 1000).toISOString();
    const booking = (over) => ({ id: 'b1', source_call_log_id: 'call-1', parent_service_id: null, status: 'confirmed', service_type: 'Quarterly Pest Control', scheduled_date: '2026-07-30', created_at: later, ...over });
    const atOnFile = booking({ service_address_line1: '77 Oak Street', service_address_city: 'Bradenton', service_address_zip: '34205' });
    const atOther = booking({ service_address_line1: '5 Pine Ave', service_address_city: 'Sarasota', service_address_zip: '34236' });
    // Named nothing → the booking must be positively at the on-file address.
    expect(bookingAtRequestedAddress(card(none), atOnFile, places)).toBe(true);
    expect(bookingAtRequestedAddress(card(none), atOther, places)).toBe(false);
    expect(bookingAtRequestedAddress(card(none), booking({ property_id: 'p1' }), places)).toBe(true);
    expect(bookingAtRequestedAddress(card(none), booking({}), places)).toBe(false);
    // A street-only stamp (no city, no ZIP) proves no locality: it counts
    // only through a positively linked property.
    expect(bookingAtRequestedAddress(card(none), booking({ service_address_line1: '77 Oak Street' }), places)).toBe(false);
    expect(bookingAtRequestedAddress(card(none), booking({ service_address_line1: '77 Oak Street', property_id: 'p1' }), places)).toBe(true);
    // Named another address → the booking must be positively at THAT one.
    const named = { ...none, street_line_1: '5 Pine Ave', city: 'Sarasota', postal_code: '34236' };
    expect(bookingAtRequestedAddress(card(named), atOther, places)).toBe(true);
    expect(bookingAtRequestedAddress(card(named), atOnFile, places)).toBe(false);
    expect(bookingAtRequestedAddress(card(named), booking({ service_address_line1: '5 Pine Ave Unit 2', service_address_city: 'Sarasota' }), places)).toBe(false);
    expect(bookingAtRequestedAddress(card(named), booking({ service_address_line1: '5 Pine Ave', service_address_city: 'Venice' }), places)).toBe(false);
    // A street-only off-file ask (no city, no ZIP in any reading) cannot
    // prove WHICH street and binds nothing, even against a booking whose
    // stamp matches the street (codex r28 P1).
    const streetOnly = { ...none, street_line_1: '5 Pine Ave' };
    expect(bookingAtRequestedAddress(card(streetOnly), atOther, places)).toBe(false);
    expect(bookingAtRequestedAddress(card({ ...none, raw_text: '5 Pine Ave' }), atOther, places)).toBe(false);
    expect(bookingAtRequestedAddress(card({ ...none, raw_text: '5 Pine Ave, Sarasota FL 34236' }), atOther, places)).toBe(true);
    // A second-property ask binds nothing.
    expect(bookingAtRequestedAddress(card({ ...none, additional_properties: 1 }), atOnFile, places)).toBe(false);
    // The on-file address is the one the card SNAPSHOTTED at filing: a
    // customer moved to 5 Pine Ave since the card does not turn a booking
    // there into the answer to the implicit 77 Oak ask, and a card filed
    // without the snapshot binds nothing (codex r29 P1).
    const moved = { ...base, reason_code: 'not_confirmed', created_at: FRESH, customer_address_line1: '5 Pine Ave', customer_city: 'Sarasota', customer_zip: '34236', payload: { on_file_address: { address_line1: '77 Oak St', address_line2: null, city: 'Bradenton', zip: '34205' }, scheduling_window: { requested_date_range_start: '2026-07-30', requested_service_categories: ['pest_control'], requested_service_intent: 'preventative_one_time', requested_address: none } } };
    expect(bookingAtRequestedAddress(item(moved), atOnFile, places)).toBe(true);
    expect(bookingAtRequestedAddress(item(moved), atOther, places)).toBe(false);
    const unsnapshotted = { ...moved, payload: { ...moved.payload, on_file_address: null } };
    expect(bookingAtRequestedAddress(item(unsnapshotted), atOther, places)).toBe(false);
    expect(bookingAtRequestedAddress(item(unsnapshotted), atOnFile, places)).toBe(false);
    // Through the booking arm: this call's own booking at the wrong address
    // (a reprocess that moved the property) does not close the original ask.
    expect(bookingCoversRequest(card(none), [atOther], { singleProperty: true, places })).toBe(false);
    // A recurring series occurrence generated after the card (an existing
    // plan's next visit) is not a booking the call created (codex r31 P1).
    expect(bookingCoversRequest(card(none), [atOnFile], { singleProperty: true, places })).toBe(true);
    expect(bookingCoversRequest(card(none), [{ ...atOnFile, recurring_parent_id: 'series-1' }], { singleProperty: true, places })).toBe(false);
    expect(bookingCoversRequest(card(none), [atOnFile], { singleProperty: true, places })).toBe(true);
    // …and this call's own booking outside the requested days (a reprocess
    // that moved only the date) does not either.
    expect(bookingCoversRequest(card(none), [{ ...atOnFile, scheduled_date: '2026-08-02' }], { singleProperty: true, places })).toBe(false);
    expect(bookingCoversRequest(card(named), [atOther], { singleProperty: false, places })).toBe(true);
  });

  test('a CONFIRMED call is answered only by a booking at the confirmed ET hour; a recurring-plan ask only by a recurring series', () => {
    const none = { street_line_1: null, street_line_2: null, city: null, postal_code: null, raw_text: null, additional_properties: 0 };
    const base = { call_log_id: 'call-1', call_customer_id: 'cust-1', customer_address_line1: '77 Oak St', customer_city: 'Bradenton', customer_zip: '34205' };
    const places = new Map([['p1', { customer_id: 'cust-1', key: '77oakstreet', unit: '', city: 'Bradenton', zip: '34205' }]]);
    const ctx = { singleProperty: true, places };
    const later = new Date(new Date(FRESH).getTime() + 3600 * 1000).toISOString();
    const booking = (over) => ({ id: 'b1', source_call_log_id: 'call-1', parent_service_id: null, status: 'confirmed', service_type: 'Quarterly Pest Control', scheduled_date: '2026-07-30', window_start: '10:00:00', created_at: later, service_address_line1: '77 Oak Street', service_address_city: 'Bradenton', service_address_zip: '34205', ...over });
    const card = (window) => item({ ...base, reason_code: 'caller_not_authorized', created_at: FRESH, payload: { scheduling_window: { requested_service_categories: ['pest_control'], requested_service_intent: 'preventative_one_time', requested_address: none, ...window } } });
    const confirmed = card({ status: 'confirmed', confirmed_start_at: '2026-07-30T10:00:00-04:00' });
    expect(bookingCoversRequest(confirmed, [booking({})], ctx)).toBe(true);
    // Another booking that day at a different hour is not the appointment
    // the caller confirmed; a row with no window_start cannot prove the hour.
    expect(bookingCoversRequest(confirmed, [booking({ window_start: '14:00:00' })], ctx)).toBe(false);
    expect(bookingCoversRequest(confirmed, [booking({ window_start: null })], ctx)).toBe(false);
    // A UTC-encoded confirmed start is rendered in ET (14:00Z = 10:00 EDT).
    expect(bookingCoversRequest(card({ status: 'confirmed', confirmed_start_at: '2026-07-30T14:00:00Z' }), [booking({})], ctx)).toBe(true);
    // A day-only ask binds no hour.
    expect(bookingCoversRequest(card({ status: 'requested', requested_date_range_start: '2026-07-30' }), [booking({ window_start: '14:00:00' })], ctx)).toBe(true);
    // Cadence: a recurring-plan ask is not answered by a one-time visit in
    // the same category, only by a recurring series; a one-time ask is
    // still answered by a series (it delivers the visit); a snapshot with
    // no intent at all binds nothing.
    const plan = card({ requested_date_range_start: '2026-07-30', requested_service_intent: 'recurring_membership_inquiry' });
    expect(bookingCoversRequest(plan, [booking({})], ctx)).toBe(false);
    expect(bookingCoversRequest(plan, [booking({ is_recurring: true })], ctx)).toBe(true);
    // An explicit one-time ask is answered only by a single visit; an
    // active-infestation ask by either; a snapshot with no intent by nothing.
    expect(bookingCoversRequest(card({ requested_date_range_start: '2026-07-30' }), [booking({ is_recurring: true })], ctx)).toBe(false);
    expect(bookingCoversRequest(card({ requested_date_range_start: '2026-07-30' }), [booking({ is_recurring: false })], ctx)).toBe(true);
    // A day the caller excluded from the range is not answered by a booking
    // on it; the other days in the range still are; a booking with no date
    // cannot prove it avoided the excluded day (codex r16 P1).
    const skipping = card({ requested_date_range_start: '2026-07-28', requested_date_range_end: '2026-07-30', blackout_dates: ['2026-07-29'] });
    expect(bookingCoversRequest(skipping, [booking({ scheduled_date: '2026-07-29' })], ctx)).toBe(false);
    expect(bookingCoversRequest(skipping, [booking({ scheduled_date: '2026-07-30' })], ctx)).toBe(true);
    expect(bookingCoversRequest(skipping, [booking({ scheduled_date: '2026-07-28' })], ctx)).toBe(true);
    expect(bookingCoversRequest(skipping, [booking({ scheduled_date: null })], ctx)).toBe(false);
    // Two separate requests in one coarse category need two bookings: the
    // flea treatment (the primary narrowed by the specific service) and the
    // general-pest visit the model listed as a second request are not both
    // answered by the one flea booking (codex r17 P1).
    const two = card({ requested_date_range_start: '2026-07-30', requested_service_categories: ['pest_general', 'pest_general'], requested_specific_service: 'Flea Treatment' });
    const fleaVisit = booking({ id: 'b1', service_type: 'Flea Treatment', service_category_snapshot: 'pest_general' });
    const genericVisit = booking({ id: 'b2', service_type: 'Quarterly Pest Control', service_category_snapshot: 'pest_general' });
    expect(bookingCoversRequest(two, [fleaVisit], ctx)).toBe(false);
    expect(bookingCoversRequest(two, [genericVisit], ctx)).toBe(false);
    expect(bookingCoversRequest(two, [fleaVisit, genericVisit], ctx)).toBe(true);
    expect(bookingCoversRequest(card({ requested_date_range_start: '2026-07-30', requested_service_categories: ['pest_general'], requested_specific_service: 'Flea Treatment' }), [fleaVisit], ctx)).toBe(true);
    // A category the catalog books under another name and category: the
    // "Bee / Wasp Nest Removal" row stamped specialty answers a
    // stinging_insect ask; a pest booking does not (codex r22 P2).
    const waspVisit = booking({ id: 'b3', service_type: 'Bee / Wasp Nest Removal', service_category_snapshot: 'specialty' });
    const stingingAsk = card({ requested_date_range_start: '2026-07-30', requested_service_categories: ['stinging_insect'] });
    expect(bookingCoversRequest(stingingAsk, [waspVisit], ctx)).toBe(true);
    expect(bookingCoversRequest(stingingAsk, [genericVisit], ctx)).toBe(false);
    // A call that named a second property is answered only when EVERY
    // property has its covering booking (codex r24 P2); a card that counts
    // a second property its snapshot did not record binds nothing.
    const pine = { street_line_1: '5 Pine Ave', street_line_2: null, city: 'Sarasota', postal_code: '34236', raw_text: null };
    const twoHomes = card({ requested_date_range_start: '2026-07-30', requested_address: { ...none, additional_properties: 1, additional: [pine] } });
    const pineVisit = booking({ id: 'b4', service_address_line1: '5 Pine Ave', service_address_city: 'Sarasota', service_address_zip: '34236' });
    expect(bookingCoversRequest(twoHomes, [booking({}), pineVisit], ctx)).toBe(true);
    expect(bookingCoversRequest(twoHomes, [booking({})], ctx)).toBe(false);
    expect(bookingCoversRequest(twoHomes, [pineVisit], ctx)).toBe(false);
    expect(bookingCoversRequest(card({ requested_date_range_start: '2026-07-30', requested_address: { ...none, additional_properties: 1 } }), [booking({}), pineVisit], ctx)).toBe(false);
    const infestation = card({ requested_date_range_start: '2026-07-30', requested_service_intent: 'active_infestation_treatment' });
    expect(bookingCoversRequest(infestation, [booking({ is_recurring: true })], ctx)).toBe(true);
    expect(bookingCoversRequest(infestation, [booking({})], ctx)).toBe(true);
    expect(bookingCoversRequest(card({ requested_date_range_start: '2026-07-30', requested_service_intent: undefined }), [booking({})], ctx)).toBe(false);
    // Intent is more than cadence (codex r24 P1): an inspection ask is
    // answered only by an inspection, a treatment ask never by one; a
    // follow-up by a single visit, not a new series; a quote-only ask by no
    // booking; a complaint or a callback by nothing.
    const termite = (intent, over) => card({ requested_date_range_start: '2026-07-30', requested_service_categories: ['termite'], requested_service_intent: intent, ...over });
    const treatment = booking({ service_type: 'Termite Treatment', service_category_snapshot: 'termite' });
    const inspection = booking({ service_type: 'WDO Inspection (Termite Letter)', service_category_snapshot: 'termite' });
    expect(bookingCoversRequest(termite('inspection_only'), [treatment], ctx)).toBe(false);
    expect(bookingCoversRequest(termite('inspection_only'), [inspection], ctx)).toBe(true);
    expect(bookingCoversRequest(termite('preventative_one_time'), [inspection], ctx)).toBe(false);
    // The catalog's own consultation — the pipeline books an uncertain
    // "come look" ask as Waves Assessment (lawn_inspection) — answers an
    // inspection ask by its structured identity, and no treatment ask
    // (codex r35 P2).
    const assessmentAsk = (intent) => card({ requested_date_range_start: '2026-07-30', requested_service_categories: ['lawn_care'], requested_specific_service: 'Waves Assessment', requested_service_intent: intent });
    const assessment = booking({ service_type: 'Waves Assessment', service_category_snapshot: 'lawn_inspection' });
    expect(bookingCoversRequest(assessmentAsk('inspection_only'), [assessment], ctx)).toBe(true);
    expect(bookingCoversRequest(assessmentAsk('preventative_one_time'), [assessment], ctx)).toBe(false);
    // The inspection_only category with no specific service is answered by
    // any inspection booking, never by a treatment (codex r39 P2).
    const inspectionOnly = card({ requested_date_range_start: '2026-07-30', requested_service_categories: ['inspection_only'], requested_service_intent: 'inspection_only' });
    expect(bookingCoversRequest(inspectionOnly, [inspection], ctx)).toBe(true);
    expect(bookingCoversRequest(inspectionOnly, [assessment], ctx)).toBe(true);
    expect(bookingCoversRequest(inspectionOnly, [treatment], ctx)).toBe(false);
    expect(bookingCoversRequest(termite('active_infestation_treatment'), [inspection], ctx)).toBe(false);
    expect(bookingCoversRequest(termite('follow_up_existing_service'), [treatment], ctx)).toBe(true);
    expect(bookingCoversRequest(termite('follow_up_existing_service'), [booking({ service_type: 'Termite Treatment', service_category_snapshot: 'termite', is_recurring: true })], ctx)).toBe(false);
    expect(bookingCoversRequest(termite('quote_only'), [treatment], ctx)).toBe(false);
    expect(bookingCoversRequest(termite('complaint_or_callback'), [treatment], ctx)).toBe(false);
    expect(bookingCoversRequest(termite('cancellation_request'), [treatment], ctx)).toBe(false);
  });

  test('a requested morning / afternoon / evening preference binds the booking’s band; any / unspecified / none bind nothing', () => {
    const none = { street_line_1: null, street_line_2: null, city: null, postal_code: null, raw_text: null, additional_properties: 0 };
    const base = { call_log_id: 'call-1', call_customer_id: 'cust-1', customer_address_line1: '77 Oak St', customer_city: 'Bradenton', customer_zip: '34205' };
    const places = new Map([['p1', { customer_id: 'cust-1', key: '77oakstreet', unit: '', city: 'Bradenton', zip: '34205' }]]);
    const ctx = { singleProperty: true, places };
    const later = new Date(new Date(FRESH).getTime() + 3600 * 1000).toISOString();
    const booking = (over) => ({ id: 'b1', source_call_log_id: 'call-1', parent_service_id: null, status: 'confirmed', service_type: 'Quarterly Pest Control', scheduled_date: '2026-07-30', window_start: null, time_window: null, created_at: later, service_address_line1: '77 Oak Street', service_address_city: 'Bradenton', service_address_zip: '34205', ...over });
    const card = (preferred_time_of_day) => item({ ...base, reason_code: 'not_confirmed', created_at: FRESH, payload: { scheduling_window: { status: 'requested', requested_date_range_start: '2026-07-30', requested_service_categories: ['pest_control'], requested_service_intent: 'preventative_one_time', requested_address: none, preferred_time_of_day } } });
    // Tuesday morning is not answered by Tuesday afternoon, nor by a row
    // with no clock at all; the legacy time_window band counts.
    expect(bookingCoversRequest(card('morning'), [booking({ window_start: '09:00:00' })], ctx)).toBe(true);
    expect(bookingCoversRequest(card('morning'), [booking({ window_start: '14:00:00' })], ctx)).toBe(false);
    expect(bookingCoversRequest(card('morning'), [booking({})], ctx)).toBe(false);
    expect(bookingCoversRequest(card('morning'), [booking({ time_window: 'morning' })], ctx)).toBe(true);
    expect(bookingCoversRequest(card('evening'), [booking({ time_window: 'evening' })], ctx)).toBe(true);
    expect(bookingCoversRequest(card('evening'), [booking({ time_window: 'afternoon' })], ctx)).toBe(false);
    expect(bookingCoversRequest(card('afternoon'), [booking({ window_start: '12:00:00' })], ctx)).toBe(true);
    expect(bookingCoversRequest(card('afternoon'), [booking({ window_start: '17:00:00' })], ctx)).toBe(false);
    expect(bookingCoversRequest(card('evening'), [booking({ window_start: '17:30:00' })], ctx)).toBe(true);
    for (const pref of ['any', 'unspecified', null, undefined]) {
      expect(bookingCoversRequest(card(pref), [booking({ window_start: '14:00:00' })], ctx)).toBe(true);
      expect(bookingCoversRequest(card(pref), [booking({})], ctx)).toBe(true);
    }
  });

  test('requestedWindow is ET calendar days: confirmed start first, then the requested range, null without either', () => {
    expect(requestedWindow(item({ payload: { scheduling_window: { confirmed_start_at: '2026-08-04T14:00:00Z' } } }))).toEqual({ start: '2026-08-04', end: '2026-08-04' });
    // 01:00Z is still the previous ET evening.
    expect(requestedWindow(item({ payload: { scheduling_window: { confirmed_start_at: '2026-08-05T01:00:00Z' } } }))).toEqual({ start: '2026-08-04', end: '2026-08-04' });
    // An ET offset is the agreed wall clock verbatim, even a wrong-season
    // one (the booking path's reading): 23:30 with a winter offset in
    // August is still the 4th, not the instant's 5th.
    expect(requestedWindow(item({ payload: { scheduling_window: { confirmed_start_at: '2026-08-04T23:30:00-05:00' } } }))).toEqual({ start: '2026-08-04', end: '2026-08-04' });
    expect(requestedWindow(item({ payload: { scheduling_window: { requested_date_range_start: '2026-08-04', requested_date_range_end: '2026-08-06' } } }))).toEqual({ start: '2026-08-04', end: '2026-08-06' });
    // A confirmed start pins BOTH bounds to its day: a residual requested
    // range beside it is not the ask any more (codex r21 P1).
    expect(requestedWindow(item({ payload: { scheduling_window: { confirmed_start_at: '2026-08-04T14:00:00Z', requested_date_range_start: '2026-08-03', requested_date_range_end: '2026-08-06' } } }))).toEqual({ start: '2026-08-04', end: '2026-08-04' });
    expect(requestedWindow(item({ payload: { scheduling_window: { status: 'requested' } } }))).toBeNull();
  });

  test('requestedAddressIsOnFile reads only the filing-time ask: none named, or exactly the on-file address', () => {
    const onFile = { customer_address_line1: '77 Oak St', customer_city: 'Bradenton', customer_zip: '34205', call_extraction: { property: { service_address: { street_line_1: '999 Other Rd' } } } };
    const ask = (requested_address) => item({ ...onFile, payload: { scheduling_window: { requested_address } } });
    const none = { street_line_1: null, street_line_2: null, city: null, postal_code: null, raw_text: null, additional_properties: 0 };
    expect(requestedAddressIsOnFile(ask(none))).toBe(true);
    expect(requestedAddressIsOnFile(ask({ ...none, street_line_1: '77 Oak Street', city: 'Bradenton' }))).toBe(true);
    expect(requestedAddressIsOnFile(ask({ ...none, street_line_1: '78 Oak St' }))).toBe(false);
    expect(requestedAddressIsOnFile(ask({ ...none, additional_properties: 1 }))).toBe(false);
    expect(requestedAddressIsOnFile(ask({ ...none, street_line_2: 'Unit 4' }))).toBe(false);
    // No snapshot (a pre-snapshot card) → never on file, whatever the rolling extraction says.
    expect(requestedAddressIsOnFile(item({ ...onFile, payload: { scheduling_window: {} } }))).toBe(false);
  });

  // not_confirmed's bare-ask fallback (2026-09-26 prod audit): 74
  // not_confirmed cards filed since 08-01, 0 auto-resolved, because every
  // real payload carries no requested_service_categories and no
  // requested_service_intent at all — bookingCoversRequest returned false
  // on the categories check before ever looking at a booking. These pin
  // the fallback against the REAL payload shape: top-level
  // {flag, confidence, on_file_address, scheduling_status, scheduling_window},
  // scheduling_window {status, blackout_dates, requested_address,
  // confirmed_start_at: null, callback_window_start/end,
  // scheduling_notes_raw, preferred_time_of_day: 'unspecified',
  // requested_date_range_start/end} — never requested_service_categories,
  // requested_specific_service or requested_service_intent.
  test('not_confirmed with no requested service and no requested intent resolves on a live parent booking at the call\'s premise within 7 days', () => {
    const none = { street_line_1: null, street_line_2: null, city: null, postal_code: null, raw_text: null, additional_properties: 0 };
    const bareSchedulingWindow = (over = {}) => ({
      status: 'requested',
      blackout_dates: [],
      requested_address: none,
      confirmed_start_at: null,
      callback_window_start: null,
      callback_window_end: null,
      scheduling_notes_raw: 'caller said sometime next week, no specific day',
      preferred_time_of_day: 'unspecified',
      requested_date_range_start: null,
      requested_date_range_end: null,
      ...over,
    });
    const cardAt = (createdAt, over = {}) => item({
      reason_code: 'not_confirmed', call_log_id: 'call-1', call_customer_id: 'cust-1',
      created_at: createdAt,
      customer_address_line1: '77 Oak St', customer_city: 'Bradenton', customer_zip: '34205',
      payload: { flag: 'not_confirmed', confidence: 0.6, scheduling_status: 'requested', scheduling_window: bareSchedulingWindow(over) },
    });
    const CARD_AT = '2026-09-10T15:00:00Z';
    const card = cardAt(CARD_AT);
    const days = (n) => new Date(new Date(CARD_AT).getTime() + n * 24 * 3600 * 1000).toISOString();
    const places = new Map([['p1', { customer_id: 'cust-1', key: '77oakstreet', unit: '', city: 'Bradenton', zip: '34205' }]]);
    // A live parent booking, manually scheduled by staff off the card (no
    // source_call_log_id at all — the office read the card and booked by
    // hand), at the on-file address, 5 days after the card.
    const bareBooking = (over) => ({
      id: 'b1', parent_service_id: null, recurring_parent_id: null, status: 'confirmed',
      service_type: 'Bi-Monthly Pest Control', created_at: days(5), scheduled_date: '2026-09-15',
      service_address_line1: '77 Oak Street', service_address_city: 'Bradenton', service_address_zip: '34205',
      ...over,
    });
    // (b) no window at all, single property, created same day as the card,
    // scheduled the next day — resolves.
    expect(bookingCoversRequest(card, [bareBooking({ created_at: days(0.2), scheduled_date: days(1).slice(0, 10) })], { singleProperty: true, places })).toBe(true);
    // (d) no window, MULTI-property account, booked 5 days later AT THE
    // ON-FILE ADDRESS — the assignment's own instruction: multi-property is
    // fine here as long as the visit's own stamped address matches the
    // call's premise (no singleProperty guard on this fallback).
    expect(bookingCoversRequest(card, [bareBooking({})], { singleProperty: false, places })).toBe(true);
    // (c) a STATED window the booking lands exactly inside — still binds
    // (the fallback only lifts the service ask, not the date signals).
    const windowed = cardAt(CARD_AT, { requested_date_range_start: '2026-09-25', requested_date_range_end: '2026-09-25' });
    expect(bookingCoversRequest(windowed, [bareBooking({ scheduled_date: '2026-09-25', service_type: 'Bee / Wasp Nest Removal' })], { singleProperty: true, places })).toBe(true);
    // A stated window the booking lands OUTSIDE — the date signal the card
    // DID capture still binds; this fallback lifts the service ask only,
    // never the date protections (no principled tolerance for an off-window
    // day exists elsewhere in this file).
    expect(bookingCoversRequest(windowed, [bareBooking({ scheduled_date: '2026-09-26' })], { singleProperty: true, places })).toBe(false);
    // A stated requested_service_intent (even with empty categories) is
    // still an ask to check cadence against — the strict path applies, and
    // a bare booking answers nothing without a category to match.
    const withIntent = cardAt(CARD_AT, {}).payload;
    withIntent.scheduling_window.requested_service_intent = 'preventative_one_time';
    expect(bookingCoversRequest({ ...card, payload: withIntent }, [bareBooking({})], { singleProperty: true, places })).toBe(false);
    // A requested_service_intent value with no entry in INTENT_RULES
    // (complaint_or_callback, cancellation_request) still asked something
    // specific — intentRule() returning null for it must NOT be read as
    // "no ask at all" and fall into the bypass (codex pre-push P1).
    for (const unmapped of ['complaint_or_callback', 'cancellation_request']) {
      const unmappedPayload = cardAt(CARD_AT, {}).payload;
      unmappedPayload.scheduling_window.requested_service_intent = unmapped;
      expect(bookingCoversRequest({ ...card, payload: unmappedPayload }, [bareBooking({})], { singleProperty: true, places })).toBe(false);
    }

    // ── Negatives ──────────────────────────────────────────────────────
    // Booking created 8+ days after the card → outside
    // NOT_CONFIRMED_BOOKING_MAX_AGE_DAYS, stays open.
    expect(bookingCoversRequest(card, [bareBooking({ created_at: days(8) })], { singleProperty: true, places })).toBe(false);
    // Booking for a DIFFERENT property on a multi-property account (the
    // visit's own stamp does not match the call's premise) → stays open.
    expect(bookingCoversRequest(card, [bareBooking({ service_address_line1: '5 Pine Ave', service_address_city: 'Sarasota', service_address_zip: '34236' })], { singleProperty: false, places })).toBe(false);
    // Booking created BEFORE the card → not evidence this call was
    // answered, stays open.
    expect(bookingCoversRequest(card, [bareBooking({ created_at: days(-1) })], { singleProperty: true, places })).toBe(false);
    // A follow-up child or a recurring series occurrence is not a booking
    // the office made in response to this card (codex r31 P1 — kept for
    // the fallback too).
    expect(bookingCoversRequest(card, [bareBooking({ parent_service_id: 'parent-1' })], { singleProperty: true, places })).toBe(false);
    expect(bookingCoversRequest(card, [bareBooking({ recurring_parent_id: 'series-1' })], { singleProperty: true, places })).toBe(false);
    // (e)-shaped: no property_id / no address stamp at all cannot be
    // positively placed anywhere, even well within the age window.
    expect(bookingCoversRequest(card, [bareBooking({ service_address_line1: null, service_address_city: null, service_address_zip: null, property_id: null })], { singleProperty: true, places })).toBe(false);
  });

  // codex pre-push P1 (2026-09-26): the bare fallback must apply only when
  // the card's OWN filing-time status says the caller actually asked for a
  // time. call-recording-processor's noSchedulingAsk already stopped
  // filing not_confirmed cards with status 'none' — this pins the ones a
  // legacy card (or another status the extraction schema allows) still
  // carries.
  test('the bare fallback applies only to a real scheduling ask (requested / offered), never none/null or a differently-shaped status', () => {
    const none = { street_line_1: null, street_line_2: null, city: null, postal_code: null, raw_text: null, additional_properties: 0 };
    const CARD_AT = '2026-09-10T15:00:00Z';
    const days = (n) => new Date(new Date(CARD_AT).getTime() + n * 24 * 3600 * 1000).toISOString();
    const cardWithStatus = (status) => item({
      reason_code: 'not_confirmed', call_log_id: 'call-1', call_customer_id: 'cust-1',
      created_at: CARD_AT,
      customer_address_line1: '77 Oak St', customer_city: 'Bradenton', customer_zip: '34205',
      payload: {
        flag: 'not_confirmed', confidence: 0.6,
        scheduling_status: status,
        scheduling_window: {
          status, blackout_dates: [], requested_address: none, confirmed_start_at: null,
          callback_window_start: null, callback_window_end: null,
          scheduling_notes_raw: null, preferred_time_of_day: 'unspecified',
          requested_date_range_start: null, requested_date_range_end: null,
        },
      },
    });
    const places = new Map();
    const booking = { id: 'b1', parent_service_id: null, recurring_parent_id: null, status: 'confirmed',
      service_type: 'Bi-Monthly Pest Control', created_at: days(5), scheduled_date: '2026-09-15',
      service_address_line1: '77 Oak Street', service_address_city: 'Bradenton', service_address_zip: '34205' };
    // 'none' — a legacy card the processor no longer files, and legacy
    // '' / null / undefined the same processor guard already excluded.
    for (const noAsk of ['none', '', null, undefined]) {
      expect(isBareNotConfirmedAsk(cardWithStatus(noAsk))).toBe(false);
      expect(bookingCoversRequest(cardWithStatus(noAsk), [booking], { singleProperty: true, places })).toBe(false);
    }
    // The schema's other scheduling.status values (call-extraction.persisted
    // .schema.json) are each a different, more specific situation than a
    // plain unconfirmed time ask — not this fallback's job either.
    for (const otherStatus of ['ambiguous', 'canceled', 'reschedule_requested']) {
      expect(isBareNotConfirmedAsk(cardWithStatus(otherStatus))).toBe(false);
      expect(bookingCoversRequest(cardWithStatus(otherStatus), [booking], { singleProperty: true, places })).toBe(false);
    }
    // 'requested' and 'offered' are the real ask — both still resolve.
    for (const realAsk of ['requested', 'offered']) {
      expect(isBareNotConfirmedAsk(cardWithStatus(realAsk))).toBe(true);
      expect(bookingCoversRequest(cardWithStatus(realAsk), [booking], { singleProperty: true, places })).toBe(true);
    }
  });

  // codex pre-push P1 (2026-09-26, round 2, finding 3): a card that names
  // requested_specific_service with no requested_service_categories ARRAY
  // was classified bare, because requestedServiceTokens() returns []
  // before ever reading requested_specific_service. isBareNotConfirmedAsk
  // now reads the RAW fields directly (hasRawServiceAsk) and must reject
  // any of the three, in any shape.
  test('a card naming ANY raw service ask field is never bare, whatever shape requested_service_categories takes', () => {
    const none = { street_line_1: null, street_line_2: null, city: null, postal_code: null, raw_text: null, additional_properties: 0 };
    const CARD_AT = '2026-09-10T15:00:00Z';
    const days = (n) => new Date(new Date(CARD_AT).getTime() + n * 24 * 3600 * 1000).toISOString();
    const cardWithAsk = (askOverride) => item({
      reason_code: 'not_confirmed', call_log_id: 'call-1', call_customer_id: 'cust-1',
      created_at: CARD_AT,
      customer_address_line1: '77 Oak St', customer_city: 'Bradenton', customer_zip: '34205',
      payload: {
        flag: 'not_confirmed', confidence: 0.6, scheduling_status: 'requested',
        scheduling_window: {
          status: 'requested', blackout_dates: [], requested_address: none, confirmed_start_at: null,
          callback_window_start: null, callback_window_end: null, scheduling_notes_raw: null,
          preferred_time_of_day: 'unspecified', requested_date_range_start: null, requested_date_range_end: null,
          ...askOverride,
        },
      },
    });
    const places = new Map();
    const booking = { id: 'b1', parent_service_id: null, recurring_parent_id: null, status: 'confirmed',
      source_call_log_id: null, service_type: 'Flea Treatment', created_at: days(5), scheduled_date: '2026-09-15',
      service_address_line1: '77 Oak Street', service_address_city: 'Bradenton', service_address_zip: '34205' };
    // requested_specific_service alone, no categories ARRAY at all — the
    // exact shape requestedServiceTokens() missed.
    expect(hasRawServiceAsk(cardWithAsk({ requested_specific_service: 'Flea Treatment' }))).toBe(true);
    expect(isBareNotConfirmedAsk(cardWithAsk({ requested_specific_service: 'Flea Treatment' }))).toBe(false);
    expect(bookingCoversRequest(cardWithAsk({ requested_specific_service: 'Flea Treatment' }), [booking], { singleProperty: true, places })).toBe(false);
    // requested_service_categories in a non-array truthy shape (defensive
    // — "any shape" per the instruction) also disqualifies.
    expect(hasRawServiceAsk(cardWithAsk({ requested_service_categories: 'pest_general' }))).toBe(true);
    expect(isBareNotConfirmedAsk(cardWithAsk({ requested_service_categories: 'pest_general' }))).toBe(false);
    // An EMPTY categories array with nothing else is still bare.
    expect(hasRawServiceAsk(cardWithAsk({ requested_service_categories: [] }))).toBe(false);
    expect(isBareNotConfirmedAsk(cardWithAsk({ requested_service_categories: [] }))).toBe(true);
    // No ask fields at all — bare, as before.
    expect(hasRawServiceAsk(cardWithAsk({}))).toBe(false);
    expect(isBareNotConfirmedAsk(cardWithAsk({}))).toBe(true);
    expect(bookingCoversRequest(cardWithAsk({}), [booking], { singleProperty: true, places })).toBe(true);
  });

  // codex pre-push P1 (2026-09-26, round 2, finding 2): a later call that
  // successfully booked the appointment creates no triage sibling at all,
  // but its booking still carries THAT call's source_call_log_id — it
  // answers nothing about a DIFFERENT not_confirmed call, even at the same
  // address and within the 7-day span. A hand-made booking (null source)
  // or one this SAME call created both still count.
  test('the bare fallback rejects a booking whose source_call_log_id points at a DIFFERENT call', () => {
    const none = { street_line_1: null, street_line_2: null, city: null, postal_code: null, raw_text: null, additional_properties: 0 };
    const CARD_AT = '2026-09-10T15:00:00Z';
    const days = (n) => new Date(new Date(CARD_AT).getTime() + n * 24 * 3600 * 1000).toISOString();
    const card = item({
      reason_code: 'not_confirmed', call_log_id: 'call-1', call_customer_id: 'cust-1',
      created_at: CARD_AT,
      customer_address_line1: '77 Oak St', customer_city: 'Bradenton', customer_zip: '34205',
      payload: {
        flag: 'not_confirmed', confidence: 0.6, scheduling_status: 'requested',
        scheduling_window: {
          status: 'requested', blackout_dates: [], requested_address: none, confirmed_start_at: null,
          callback_window_start: null, callback_window_end: null, scheduling_notes_raw: null,
          preferred_time_of_day: 'unspecified', requested_date_range_start: null, requested_date_range_end: null,
        },
      },
    });
    const places = new Map();
    const bookingWith = (source) => ({ id: 'b1', parent_service_id: null, recurring_parent_id: null, status: 'confirmed',
      source_call_log_id: source, service_type: 'Bi-Monthly Pest Control', created_at: days(5), scheduled_date: '2026-09-15',
      service_address_line1: '77 Oak Street', service_address_city: 'Bradenton', service_address_zip: '34205' });
    // A DIFFERENT call's booking (the caller phoned back, that SECOND call
    // got booked — no triage sibling exists for it) — stays open.
    expect(notConfirmedClaimedBookings(card, [bookingWith('call-2')], places)).toEqual([]);
    expect(bookingCoversRequest(card, [bookingWith('call-2')], { singleProperty: true, places })).toBe(false);
    // Hand-made (null source) — resolves, same as before.
    expect(bookingCoversRequest(card, [bookingWith(null)], { singleProperty: true, places })).toBe(true);
    // This SAME call's own booking — resolves.
    expect(bookingCoversRequest(card, [bookingWith('call-1')], { singleProperty: true, places })).toBe(true);
  });

  // codex pre-push P1 (2026-09-26, round 2, finding 1): the contest map
  // used to include only OTHER bare cards, so a service-specific sibling
  // (or a booking whose source_call_log_id pointed at that sibling's own
  // call) was invisible and BOTH cards could get booking_after_card.
  // computeContestedNotConfirmedIds now treats every not_confirmed card —
  // bare or service-specific — as a potential claimant, by timing +
  // address + provenance alone (never by category), so this subsumes the
  // bare-vs-bare case below as one mechanism.
  test('a service-specific not_confirmed sibling contests the SAME booking as a bare card too', () => {
    const none = { street_line_1: null, street_line_2: null, city: null, postal_code: null, raw_text: null, additional_properties: 0 };
    const CARD_AT = '2026-09-10T15:00:00Z';
    const days = (n) => new Date(new Date(CARD_AT).getTime() + n * 24 * 3600 * 1000).toISOString();
    const bareCard = item({
      id: 't1', reason_code: 'not_confirmed', call_log_id: 'call-1', call_customer_id: 'cust-1',
      created_at: CARD_AT,
      customer_address_line1: '77 Oak St', customer_city: 'Bradenton', customer_zip: '34205',
      payload: {
        flag: 'not_confirmed', confidence: 0.6, scheduling_status: 'requested',
        scheduling_window: {
          status: 'requested', blackout_dates: [], requested_address: none, confirmed_start_at: null,
          callback_window_start: null, callback_window_end: null, scheduling_notes_raw: null,
          preferred_time_of_day: 'unspecified', requested_date_range_start: null, requested_date_range_end: null,
        },
      },
    });
    // A DIFFERENT call from the same customer, that DID name a service —
    // its OWN 7-day span (from ITS OWN created_at) still overlaps the same
    // later booking, at the same address.
    const specificCard = item({
      id: 't2', reason_code: 'not_confirmed', call_log_id: 'call-2', call_customer_id: 'cust-1',
      created_at: '2026-09-11T15:00:00Z',
      customer_address_line1: '77 Oak St', customer_city: 'Bradenton', customer_zip: '34205',
      payload: {
        flag: 'not_confirmed', confidence: 0.6, scheduling_status: 'requested',
        scheduling_window: {
          status: 'requested', blackout_dates: [], requested_address: none, confirmed_start_at: null,
          callback_window_start: null, callback_window_end: null, scheduling_notes_raw: null,
          preferred_time_of_day: 'unspecified', requested_date_range_start: null, requested_date_range_end: null,
          requested_service_categories: ['pest_general'], requested_service_intent: 'preventative_one_time',
        },
      },
    });
    const places = new Map();
    // Hand-made (null source), so both cards' provenance filter admits it.
    const sharedBooking = { id: 'b1', customer_id: 'cust-1', parent_service_id: null, recurring_parent_id: null, status: 'confirmed',
      source_call_log_id: null, service_type: 'Bi-Monthly Pest Control', created_at: days(5), scheduled_date: '2026-09-15',
      service_address_line1: '77 Oak Street', service_address_city: 'Bradenton', service_address_zip: '34205' };
    const mine = [sharedBooking];
    const visitsByCustomer = new Map([['cust-1', mine]]);
    // In isolation the bare card resolves — the ambiguity only exists
    // because a sibling of a different shape ALSO plausibly claims it.
    expect(bookingCoversRequest(bareCard, mine, { singleProperty: true, places })).toBe(true);
    const contested = computeContestedNotConfirmedIds([bareCard, specificCard], visitsByCustomer, places);
    expect(contested.has('t1')).toBe(true);
    expect(contested.has('t2')).toBe(true);
    expect(bookingCoversRequest(bareCard, mine, { singleProperty: true, places }) && !contested.has(bareCard.id)).toBe(false);
  });

  // codex pre-push P1 (2026-09-26, round 3, finding 1): a service-specific
  // sibling's own REAL resolution (bookingCoversRequest's strict path) has
  // no 7-day age cap at all — only strictlyAfter. A claim check that
  // imposed the BARE fallback's own 7-day cap on every sibling could miss
  // a service-specific card created MORE than 7 days before the shared
  // booking, undetected, exactly the gap that let a service-specific
  // sibling and a bare card both resolve on it. notConfirmedClaimedBookings
  // now skips the age cap (and the source_call_log_id filter) for any
  // sibling that is not itself a bare card.
  test('a service-specific sibling created MORE than 7 days before the booking still contests a bare card created within 7 days of it', () => {
    const none = { street_line_1: null, street_line_2: null, city: null, postal_code: null, raw_text: null, additional_properties: 0 };
    const BOOKING_CREATED_AT = '2026-09-10T09:00:00Z';
    const bareCard = item({
      id: 't1', reason_code: 'not_confirmed', call_log_id: 'call-1', call_customer_id: 'cust-1',
      // 2 days before the booking — comfortably inside the bare card's own
      // 7-day span.
      created_at: '2026-09-08T15:00:00Z',
      customer_address_line1: '77 Oak St', customer_city: 'Bradenton', customer_zip: '34205',
      payload: {
        flag: 'not_confirmed', confidence: 0.6, scheduling_status: 'requested',
        scheduling_window: {
          status: 'requested', blackout_dates: [], requested_address: none, confirmed_start_at: null,
          callback_window_start: null, callback_window_end: null, scheduling_notes_raw: null,
          preferred_time_of_day: 'unspecified', requested_date_range_start: null, requested_date_range_end: null,
        },
      },
    });
    const specificCard = item({
      id: 't2', reason_code: 'not_confirmed', call_log_id: 'call-2', call_customer_id: 'cust-1',
      // 10 days before the booking — OUTSIDE NOT_CONFIRMED_BOOKING_MAX_AGE_DAYS,
      // but its OWN real resolution path has no such cap.
      created_at: '2026-08-31T15:00:00Z',
      customer_address_line1: '77 Oak St', customer_city: 'Bradenton', customer_zip: '34205',
      payload: {
        flag: 'not_confirmed', confidence: 0.6, scheduling_status: 'requested',
        scheduling_window: {
          status: 'requested', blackout_dates: [], requested_address: none, confirmed_start_at: null,
          callback_window_start: null, callback_window_end: null, scheduling_notes_raw: null,
          preferred_time_of_day: 'unspecified', requested_date_range_start: null, requested_date_range_end: null,
          requested_service_categories: ['pest_general'], requested_service_intent: 'preventative_one_time',
        },
      },
    });
    const places = new Map();
    const sharedBooking = { id: 'b1', customer_id: 'cust-1', parent_service_id: null, recurring_parent_id: null, status: 'confirmed',
      source_call_log_id: null, service_type: 'Bi-Monthly Pest Control', created_at: BOOKING_CREATED_AT, scheduled_date: '2026-09-15',
      service_address_line1: '77 Oak Street', service_address_city: 'Bradenton', service_address_zip: '34205' };
    const mine = [sharedBooking];
    const visitsByCustomer = new Map([['cust-1', mine]]);
    // The specific card's claim is NOT age-capped — it sees the booking
    // despite the 10-day gap.
    expect(notConfirmedClaimedBookings(specificCard, mine, places)).toEqual([sharedBooking]);
    const contested = computeContestedNotConfirmedIds([bareCard, specificCard], visitsByCustomer, places);
    expect(contested.has('t1')).toBe(true);
    expect(contested.has('t2')).toBe(true);
  });

  // codex pre-push P1 (2026-09-26): the bare fallback ignores
  // source_call_log_id and doesn't consume bookings one-to-one, so two
  // bare not_confirmed cards for the same customer/address within 7 days
  // could both see the same later booking and both resolve, though it may
  // answer only one. computeContestedNotConfirmedIds is the guard
  // loadVisitEvidence applies before flagging booking_after_card.
  test('computeContestedNotConfirmedIds leaves BOTH sibling bare cards open when they compete for the same booking', () => {
    const none = { street_line_1: null, street_line_2: null, city: null, postal_code: null, raw_text: null, additional_properties: 0 };
    const bareCard = (id, createdAt) => item({
      id, reason_code: 'not_confirmed', call_log_id: `call-${id}`, call_customer_id: 'cust-1',
      created_at: createdAt,
      customer_address_line1: '77 Oak St', customer_city: 'Bradenton', customer_zip: '34205',
      payload: {
        flag: 'not_confirmed', confidence: 0.6, scheduling_status: 'requested',
        scheduling_window: { status: 'requested', blackout_dates: [], requested_address: none, confirmed_start_at: null,
          callback_window_start: null, callback_window_end: null, scheduling_notes_raw: null,
          preferred_time_of_day: 'unspecified', requested_date_range_start: null, requested_date_range_end: null },
      },
    });
    const places = new Map();
    const bookingAt = (createdAt, id = 'b1') => ({ id, parent_service_id: null, recurring_parent_id: null, status: 'confirmed',
      service_type: 'Bi-Monthly Pest Control', created_at: createdAt, scheduled_date: '2026-09-15',
      service_address_line1: '77 Oak Street', service_address_city: 'Bradenton', service_address_zip: '34205' });
    // Two calls from the same customer, three days apart, neither ever
    // confirmed a time. ONE booking lands after BOTH cards and within
    // both cards' 7-day span — it can only be the answer to one of them.
    const cardA = bareCard('t1', '2026-09-10T15:00:00Z');
    const cardB = bareCard('t2', '2026-09-13T15:00:00Z');
    const sharedBooking = bookingAt('2026-09-16T09:00:00Z');
    const mine = [sharedBooking];
    const visitsByCustomer = new Map([['cust-1', mine]]);
    // In isolation each card would resolve — the ambiguity only exists
    // because they're siblings.
    expect(bookingCoversRequest(cardA, mine, { singleProperty: true, places })).toBe(true);
    expect(bookingCoversRequest(cardB, mine, { singleProperty: true, places })).toBe(true);
    const contested = computeContestedNotConfirmedIds([cardA, cardB], visitsByCustomer, places);
    expect(contested.has('t1')).toBe(true);
    expect(contested.has('t2')).toBe(true);
    // Mirrors the gate loadVisitEvidence applies: neither actually flags.
    expect(bookingCoversRequest(cardA, mine, { singleProperty: true, places }) && !contested.has(cardA.id)).toBe(false);
    expect(bookingCoversRequest(cardB, mine, { singleProperty: true, places }) && !contested.has(cardB.id)).toBe(false);

    // Two INDEPENDENT bookings, one per card, are not a contest — both
    // resolve normally. bookingForB is dated outside cardA's own 7-day
    // span (9 days after cardA, but only 6 after cardB) so it answers only
    // cardB — a genuine non-overlap, not just two dates close together.
    const bookingForA = bookingAt('2026-09-11T09:00:00Z', 'bA');
    const bookingForB = bookingAt('2026-09-19T09:00:00Z', 'bB');
    const separateMine = [bookingForA, bookingForB];
    const separateByCustomer = new Map([['cust-1', separateMine]]);
    const notContested = computeContestedNotConfirmedIds([cardA, cardB], separateByCustomer, places);
    expect(notContested.size).toBe(0);
    expect(bookingCoversRequest(cardA, separateMine, { singleProperty: true, places })).toBe(true);
    expect(bookingCoversRequest(cardB, separateMine, { singleProperty: true, places })).toBe(true);

    // A single bare card has nothing to contest against — never flagged.
    const solo = computeContestedNotConfirmedIds([cardA], visitsByCustomer, places);
    expect(solo.size).toBe(0);

    // Two bare cards for DIFFERENT customers never contest each other, even
    // over an (impossible in practice) shared booking id.
    const cardC = { ...bareCard('t3', '2026-09-10T15:00:00Z'), call_customer_id: 'cust-2' };
    const crossCustomer = computeContestedNotConfirmedIds(
      [cardA, cardC],
      new Map([['cust-1', mine], ['cust-2', mine]]),
      places,
    );
    expect(crossCustomer.size).toBe(0);
  });

  // codex pre-push P1 (2026-09-26, round 2): loadCandidateItems' open-only
  // query means an in_progress (human-claimed) sibling never reaches
  // computeContestedNotConfirmedIds through the normal candidate list
  // — but it can still be the card a shared booking actually answers, so
  // the OPEN sibling must not auto-close as if it were uncontested. Loader
  // level: exercises loadEvidence end to end against a stub connection.
  test('loader: a HUMAN-CLAIMED (in_progress) sibling contests the booking too, even though the open-only query never lists it', async () => {
    const none = { street_line_1: null, street_line_2: null, city: null, postal_code: null, raw_text: null, additional_properties: 0 };
    const bareSchedulingWindow = {
      status: 'requested', blackout_dates: [], requested_address: none, confirmed_start_at: null,
      callback_window_start: null, callback_window_end: null, scheduling_notes_raw: null,
      preferred_time_of_day: 'unspecified', requested_date_range_start: null, requested_date_range_end: null,
    };
    const CARD_AT = '2026-09-10T15:00:00Z';
    const openCard = item({
      id: 't1', reason_code: 'not_confirmed', call_log_id: 'call-1', call_customer_id: 'cust-1',
      created_at: CARD_AT, customer_address_line1: '77 Oak St', customer_city: 'Bradenton', customer_zip: '34205',
      payload: { flag: 'not_confirmed', confidence: 0.6, scheduling_status: 'requested', scheduling_window: bareSchedulingWindow },
    });
    // The claimed sibling, exactly as loadInProgressNotConfirmedSiblings'
    // SELECT would shape it — never in the `items` handed to loadEvidence,
    // the open-only candidate list a real sweep run builds.
    const inProgressSibling = {
      id: 't2', reason_code: 'not_confirmed', call_customer_id: 'cust-1', created_at: '2026-09-11T15:00:00Z',
      payload: JSON.stringify({
        flag: 'not_confirmed', confidence: 0.6, scheduling_status: 'requested', scheduling_window: bareSchedulingWindow,
        // The sibling's own filing-time on-file snapshot — read from the
        // payload (never the live customer columns), same as openCard's.
        on_file_address: { address_line1: '77 Oak St', address_line2: null, city: 'Bradenton', zip: '34205' },
      }),
    };
    const sharedBooking = {
      id: 'b1', customer_id: 'cust-1', parent_service_id: null, recurring_parent_id: null, status: 'confirmed',
      service_type: 'Bi-Monthly Pest Control', created_at: '2026-09-16T09:00:00Z', scheduled_date: '2026-09-18',
      service_address_line1: '77 Oak Street', service_address_city: 'Bradenton', service_address_zip: '34205',
    };
    const chainable = (rows) => {
      const c = { leftJoin: () => c, where: () => c, whereIn: () => c, whereNot: () => c, whereNull: () => c, orderBy: () => c, select: async () => rows };
      return c;
    };
    const fakeConn = ({ inProgress }) => (table) => {
      if (table === 'customer_properties') return chainable([]);
      if (table === 'scheduled_services') return chainable([sharedBooking]);
      if (table === 'triage_items as t') return chainable(inProgress);
      return chainable([]); // 'services' (stampSpecificServiceKeys) and any other lookup
    };
    // Contested: the claimed sibling answers with the SAME booking →
    // the open card must stay unflagged.
    const contestedEvidence = await loadEvidence(fakeConn({ inProgress: [inProgressSibling] }), [openCard], { ignoreGate: true });
    expect(contestedEvidence.get('t1')?.booking_after_card).toBeUndefined();
    // Control: no in_progress sibling at all → the same booking resolves
    // the open card normally (proves the stub, not just a bug, drove the
    // contested case above).
    const uncontestedEvidence = await loadEvidence(fakeConn({ inProgress: [] }), [openCard], { ignoreGate: true });
    expect(uncontestedEvidence.get('t1')?.booking_after_card).toBe(true);
  });

  // codex pre-push P1 (2026-09-26, round 3, finding 2): a FAILED
  // in_progress-sibling lookup is not the same claim as an EMPTY one — []
  // says "checked, nothing there", a thrown query says nothing at all, and
  // treating it as "safe to proceed" would let a not_confirmed card
  // resolve on a booking that might belong to a sibling the lookup simply
  // couldn't see. Uncertainty must never authorize a close.
  test('loader: a FAILED in_progress-sibling lookup fails the not_confirmed booking evidence closed, not open', async () => {
    const none = { street_line_1: null, street_line_2: null, city: null, postal_code: null, raw_text: null, additional_properties: 0 };
    const openCard = item({
      id: 't1', reason_code: 'not_confirmed', call_log_id: 'call-1', call_customer_id: 'cust-1',
      created_at: '2026-09-10T15:00:00Z', customer_address_line1: '77 Oak St', customer_city: 'Bradenton', customer_zip: '34205',
      payload: {
        flag: 'not_confirmed', confidence: 0.6, scheduling_status: 'requested',
        scheduling_window: {
          status: 'requested', blackout_dates: [], requested_address: none, confirmed_start_at: null,
          callback_window_start: null, callback_window_end: null, scheduling_notes_raw: null,
          preferred_time_of_day: 'unspecified', requested_date_range_start: null, requested_date_range_end: null,
        },
      },
    });
    const sharedBooking = {
      id: 'b1', customer_id: 'cust-1', parent_service_id: null, recurring_parent_id: null, status: 'confirmed',
      service_type: 'Bi-Monthly Pest Control', created_at: '2026-09-16T09:00:00Z', scheduled_date: '2026-09-18',
      service_address_line1: '77 Oak Street', service_address_city: 'Bradenton', service_address_zip: '34205',
    };
    const chainable = (rows) => {
      const c = { leftJoin: () => c, where: () => c, whereIn: () => c, whereNot: () => c, whereNull: () => c, orderBy: () => c, select: async () => rows };
      return c;
    };
    const throwingChain = () => {
      const c = { leftJoin: () => c, where: () => c, whereIn: () => c, whereNot: () => c, whereNull: () => c, orderBy: () => c, select: async () => { throw new Error('connection reset'); } };
      return c;
    };
    const fakeConn = (table) => {
      if (table === 'customer_properties') return chainable([]);
      if (table === 'scheduled_services') return chainable([sharedBooking]);
      if (table === 'triage_items as t') return throwingChain(); // the sibling lookup fails
      return chainable([]);
    };
    // The booking would otherwise plainly resolve this card (same shape as
    // the loader test above's uncontested control) — but the lookup that
    // would tell us whether a sibling contests it failed, so it must NOT
    // resolve.
    const evidence = await loadEvidence(fakeConn, [openCard], { ignoreGate: true });
    expect(evidence.get('t1')?.booking_after_card).toBeUndefined();
  });

  // codex pre-push P1 (2026-09-26, round 4): loadInProgressNotConfirmedSiblings'
  // SELECT omitted t.call_log_id, so an in_progress BARE sibling could
  // never match a booking's source_call_log_id back to ITS OWN call — the
  // one exact case notConfirmedClaimedBookings' source filter exists to
  // recognize for a bare card. That broke the contest silently: an OPEN
  // service-specific card claiming the SAME booking through its
  // association arm (which never checks source_call_log_id at all) saw no
  // contest and would auto-close on a booking that actually belongs to the
  // in_progress sibling's own call.
  test('loader: an in_progress BARE sibling still contests a booking sourced from ITS OWN call, against an open service-specific card', async () => {
    const none = { street_line_1: null, street_line_2: null, city: null, postal_code: null, raw_text: null, additional_properties: 0 };
    // The open card DID name a service, so it resolves (if at all) through
    // association, not direct — the booking's source points elsewhere.
    const specificCard = item({
      id: 't1', reason_code: 'not_confirmed', call_log_id: 'call-2', call_customer_id: 'cust-1',
      created_at: '2026-09-10T15:00:00Z', customer_address_line1: '77 Oak St', customer_city: 'Bradenton', customer_zip: '34205',
      payload: {
        flag: 'not_confirmed', confidence: 0.6, scheduling_status: 'requested',
        scheduling_window: {
          status: 'requested', blackout_dates: [], requested_address: none, confirmed_start_at: null,
          callback_window_start: null, callback_window_end: null, scheduling_notes_raw: null,
          preferred_time_of_day: 'unspecified',
          // A window the booking's own date lands inside — required for
          // the association arm to engage at all.
          requested_date_range_start: '2026-09-18', requested_date_range_end: '2026-09-18',
          requested_service_categories: ['pest_general'], requested_service_intent: 'preventative_one_time',
        },
      },
    });
    // The in_progress sibling's OWN call booked this appointment live —
    // its booking's source_call_log_id is THIS sibling's call, 'call-1'.
    const inProgressBareSibling = {
      id: 't2', call_log_id: 'call-1', reason_code: 'not_confirmed', call_customer_id: 'cust-1', created_at: '2026-09-11T15:00:00Z',
      payload: JSON.stringify({
        flag: 'not_confirmed', confidence: 0.6, scheduling_status: 'requested',
        scheduling_window: {
          status: 'requested', blackout_dates: [], requested_address: none, confirmed_start_at: null,
          callback_window_start: null, callback_window_end: null, scheduling_notes_raw: null,
          preferred_time_of_day: 'unspecified', requested_date_range_start: null, requested_date_range_end: null,
        },
        on_file_address: { address_line1: '77 Oak St', address_line2: null, city: 'Bradenton', zip: '34205' },
      }),
    };
    const sharedBooking = {
      id: 'b1', customer_id: 'cust-1', parent_service_id: null, recurring_parent_id: null, status: 'confirmed',
      source_call_log_id: 'call-1', service_type: 'Bi-Monthly Pest Control', created_at: '2026-09-16T09:00:00Z', scheduled_date: '2026-09-18',
      service_address_line1: '77 Oak Street', service_address_city: 'Bradenton', service_address_zip: '34205',
    };
    const chainable = (rows) => {
      const c = { leftJoin: () => c, where: () => c, whereIn: () => c, whereNot: () => c, whereNull: () => c, orderBy: () => c, select: async () => rows };
      return c;
    };
    // A PROJECTING chain for triage_items — it actually cuts each row down
    // to the columns SELECTed (by their final alias), the same way real
    // SQL would, so a regression that drops a column from the query (the
    // exact bug here) reproduces here too rather than silently passing
    // because the test fixture happened to carry the field anyway.
    const projectingChain = (rows) => {
      const alias = (col) => (col.includes(' as ') ? col.split(' as ')[1].trim() : col.split('.').pop());
      const c = {
        leftJoin: () => c, where: () => c, whereIn: () => c, whereNot: () => c, whereNull: () => c, orderBy: () => c,
        select: async (...cols) => rows.map((r) => Object.fromEntries(cols.map((col) => [alias(col), r[alias(col)]]))),
      };
      return c;
    };
    const fakeConn = (table) => {
      if (table === 'customer_properties') return chainable([]);
      if (table === 'scheduled_services') return chainable([sharedBooking]);
      if (table === 'triage_items as t') return projectingChain([inProgressBareSibling]);
      return chainable([]);
    };
    // In isolation the specific card resolves through association (source
    // doesn't gate that arm) — the ambiguity only exists because the
    // in_progress sibling's own call actually booked it.
    const isolatedPlaces = new Map();
    expect(bookingCoversRequest(specificCard, [sharedBooking], { singleProperty: true, places: isolatedPlaces })).toBe(true);
    const evidence = await loadEvidence(fakeConn, [specificCard], { ignoreGate: true });
    expect(evidence.get('t1')?.booking_after_card).toBeUndefined();
  });

  test('loadEvidence is an empty map with the evidence gate off — no DB access', async () => {
    const OLD = process.env.GATE_TRIAGE_AUTO_RESOLVE_EVIDENCE;
    delete process.env.GATE_TRIAGE_AUTO_RESOLVE_EVIDENCE;
    try {
      const conn = jest.fn(() => { throw new Error('must not query'); });
      const map = await loadEvidence(conn, [item({ reason_code: 'quote_promised' })]);
      expect(map.size).toBe(0);
      expect(conn).not.toHaveBeenCalled();
    } finally {
      if (OLD === undefined) delete process.env.GATE_TRIAGE_AUTO_RESOLVE_EVIDENCE;
      else process.env.GATE_TRIAGE_AUTO_RESOLVE_EVIDENCE = OLD;
    }
  });
});

describe('email_dictation_unambiguous (GATE_FIRST_TOUCH_AUTO_RELEASE)', () => {
  const V2 = (email, flags = ['no_sms_consent_captured']) => ({ caller: { email }, triage_flags: flags, property: NO_ADDR_EXTRACTION.property });
  const V1 = (email) => JSON.stringify({ first_name: 'Pat', last_name: 'Lee', email });
  const cardFor = (email, over = {}) => item({
    reason_code: 'email_unverified', call_customer_id: 'cust-1',
    payload: { flag: 'email_unverified', email_release_target: email, email_candidates: [{ value: email, confidence: 0.95 }] },
    call_extraction: V2(email),
    call_extraction_v1: V1(email),
    ...over,
  });
  const card = (over = {}) => cardFor('pat.lee@example.com', over);
  test('the classify rule resolves on the evidence flag', () => {
    expect(classifyTriageItem(card(), evidenceFor('t1', { email_unambiguous: true }), { now: NOW }))
      .toEqual({ action: 'resolve', rule: 'email_dictation_unambiguous' });
    expect(classifyTriageItem(card({ reason_code: 'email_invalid' }), evidenceFor('t1', { email_unambiguous: true }), { now: NOW })).toBeNull();
  });
  test('three-way agreement with no arbiter doubt yields the target', () => {
    expect(unambiguousDictationTarget(card(), { now: NOW })).toBe('pat.lee@example.com');
  });
  test('an arbiter that asked for confirmation, or reviewed, or rejected, keeps the read-back', () => {
    for (const verdict of ['adopt_with_confirmation', 'review', 'reject']) {
      const c = card(); c.payload.arbiter = { verdict, chosen_value: 'pat.lee@example.com' };
      expect(unambiguousDictationTarget(c, { now: NOW })).toBeNull();
    }
    const adopted = card(); adopted.payload.arbiter = { verdict: 'adopt', chosen_value: 'pat.lee@example.com' };
    expect(unambiguousDictationTarget(adopted, { now: NOW })).toBe('pat.lee@example.com');
  });
  test('V1 / V2 / target disagreement keeps the read-back', () => {
    expect(unambiguousDictationTarget(card({ call_extraction_v1: V1('pat.lee77@example.com') }), { now: NOW })).toBeNull();
    expect(unambiguousDictationTarget(card({ call_extraction: V2('patlee@example.com') }), { now: NOW })).toBeNull();
    const c = card(); c.payload.email_candidates = [{ value: 'other@example.com', confidence: 0.95 }];
    expect(unambiguousDictationTarget(c, { now: NOW })).toBeNull();
  });
  test('low candidate confidence, two candidates, or a name/email mismatch keeps the read-back', () => {
    const low = card(); low.payload.email_candidates = [{ value: 'pat.lee@example.com', confidence: 0.6 }];
    expect(unambiguousDictationTarget(low, { now: NOW })).toBeNull();
    const two = card(); two.payload.email_candidates = [{ value: 'pat.lee@example.com', confidence: 0.95 }, { value: 'pat.lee@example.org', confidence: 0.4 }];
    expect(unambiguousDictationTarget(two, { now: NOW })).toBeNull();
    expect(unambiguousDictationTarget(card({ call_extraction: V2('pat.lee@example.com', ['name_email_mismatch']) }), { now: NOW })).toBeNull();
  });
  test('a card older than the first-touch window is stale work for a human, never an automatic send', () => {
    expect(unambiguousDictationTarget(card({ created_at: OLD_8D }), { now: NOW })).toBeNull();
    expect(unambiguousDictationTarget(card({ created_at: OLD_8D }), { now: NOW, maxAgeDays: 30 })).toBe('pat.lee@example.com');
  });
  test('an unlinked call gets no evidence', () => {
    expect(unambiguousDictationTarget(card({ call_customer_id: null }), { now: NOW })).toBeNull();
    // …and an ARCHIVED customer's card never auto-resolves (codex #4622 r4 P1).
    expect(unambiguousDictationTarget(card({ customer_deleted_at: '2026-09-19T00:00:00Z' }), { now: NOW })).toBeNull();
  });
  test('a card with no filing-time release target never auto-resolves (candidates are spellings awaiting read-back)', () => {
    const c = card(); delete c.payload.email_release_target;
    expect(unambiguousDictationTarget(c, { now: NOW })).toBeNull();
  });
  test('the shelf life is aged from the CALL too — a force-reprocessed old call gets no fresh window', () => {
    const oldCall = new Date(NOW.getTime() - 40 * 24 * 3600 * 1000).toISOString();
    expect(unambiguousDictationTarget(card({ created_at: FRESH, call_created_at: oldCall }), { now: NOW })).toBeNull();
  });

  // A clearly spelled address files a card with NO candidates — only a
  // confidence and the release target.
  describe('spelled address, no candidates', () => {
    const spelledCard = (payloadOver = {}, over = {}) => {
      const c = card(over);
      c.payload = { flag: 'email_unverified', confidence: 0.95, on_file_address: null, scheduling_status: 'requested', email_release_target: 'pat.lee@example.com', ...payloadOver };
      return c;
    };
    test('confidence 0.95 and a valid release target qualifies (missing or empty candidates)', () => {
      expect(unambiguousDictationTarget(spelledCard(), { now: NOW })).toBe('pat.lee@example.com');
      expect(unambiguousDictationTarget(spelledCard({ email_candidates: [] }), { now: NOW })).toBe('pat.lee@example.com');
      expect(unambiguousDictationTarget(spelledCard({ confidence: 0.9 }), { now: NOW })).toBe('pat.lee@example.com');
    });
    test('confidence below 0.9, missing or non-numeric confidence does not qualify', () => {
      expect(unambiguousDictationTarget(spelledCard({ confidence: 0.85 }), { now: NOW })).toBeNull();
      expect(unambiguousDictationTarget(spelledCard({ confidence: '0.95' }), { now: NOW })).toBeNull();
      const c = spelledCard(); delete c.payload.confidence;
      expect(unambiguousDictationTarget(c, { now: NOW })).toBeNull();
    });
    test('an email_invalid card, an email disagreement, or a bad / missing target does not qualify', () => {
      expect(unambiguousDictationTarget(spelledCard({}, { reason_code: 'email_invalid' }), { now: NOW })).toBeNull();
      expect(unambiguousDictationTarget(spelledCard({ email_disagreement: { v1: 'pat.lee@example.com', v2: 'patlee@example.com' } }), { now: NOW })).toBeNull();
      expect(unambiguousDictationTarget(spelledCard({ email_disagreement: true }), { now: NOW })).toBeNull();
      expect(unambiguousDictationTarget(spelledCard({ email_release_target: 'not-an-email' }), { now: NOW })).toBeNull();
      expect(unambiguousDictationTarget(spelledCard({ email_release_target: null }), { now: NOW })).toBeNull();
    });
    test('every other check still applies (arbiter doubt, V1/V2 disagreement, mismatch flag, age, archived customer)', () => {
      expect(unambiguousDictationTarget(spelledCard({ arbiter: { verdict: 'review' } }), { now: NOW })).toBeNull();
      expect(unambiguousDictationTarget(spelledCard({}, { call_extraction_v1: V1('pat.lee77@example.com') }), { now: NOW })).toBeNull();
      expect(unambiguousDictationTarget(spelledCard({}, { call_extraction: V2('patlee@example.com') }), { now: NOW })).toBeNull();
      expect(unambiguousDictationTarget(spelledCard({}, { call_extraction: V2('pat.lee@example.com', ['name_email_mismatch']) }), { now: NOW })).toBeNull();
      expect(unambiguousDictationTarget(spelledCard({}, { created_at: OLD_8D }), { now: NOW })).toBeNull();
      expect(unambiguousDictationTarget(spelledCard({}, { customer_deleted_at: '2026-09-19T00:00:00Z' }), { now: NOW })).toBeNull();
      expect(unambiguousDictationTarget(spelledCard({}, { call_customer_id: null }), { now: NOW })).toBeNull();
    });
    test('the candidate paths behave exactly as today (one candidate qualifies, two do not)', () => {
      expect(unambiguousDictationTarget(card(), { now: NOW })).toBe('pat.lee@example.com');
      const low = card(); low.payload.email_candidates = [{ value: 'pat.lee@example.com', confidence: 0.6 }];
      // A low-confidence candidate is not rescued by a high card confidence.
      low.payload.confidence = 0.95;
      expect(unambiguousDictationTarget(low, { now: NOW })).toBeNull();
      const two = card(); two.payload.email_candidates = [{ value: 'pat.lee@example.com', confidence: 0.5 }, { value: 'pat.lee@example.org', confidence: 0.5 }];
      two.payload.confidence = 0.95;
      expect(unambiguousDictationTarget(two, { now: NOW })).toBeNull();
    });
  });

  // The loader's external checks, with a stub connection + injected predicates.
  // Each loader case uses its own domain: MX verdicts are cached process-wide.
  let n = 0;
  const nextEmail = () => `pat.lee@mx${++n}.example`;
  const fakeConn = ({ holds = null, mismatch = [] } = {}) => (table) => {
    const rows = table === 'first_touch_holds' ? (holds || [{ call_log_id: 'call-1', held_email: fakeConn.current, customer_id: 'cust-1' }]) : (table === 'triage_items' ? mismatch : []);
    const chain = {
      whereIn: () => chain, where: () => chain, whereNot: () => chain, whereNull: () => chain, orWhereNot: () => chain,
      select: async () => rows,
    };
    return chain;
  };
  const notFound = async () => { const e = new Error('ENOTFOUND'); e.code = 'ENOTFOUND'; throw e; };
  const dns = (resolveMx) => ({ resolveMx, resolve4: notFound, resolve6: notFound });
  const mx = dns(async () => [{ exchange: 'mx.example.com', priority: 10 }]);
  const noSuppression = async () => false;
  const notOwned = async () => false;
  const run = async (conn, opts = {}) => {
    const flags = [];
    const email = nextEmail();
    fakeConn.current = email;
    await loadUnambiguousEmailEvidence(conn, [cardFor(email)], (id, key) => flags.push([id, key]), {
      now: NOW, dnsDeps: mx, suppressed: noSuppression, ownedByOther: notOwned, enabled: () => true, ...opts,
    });
    return flags;
  };
  test('loader: gated off → no evidence at all', async () => {
    expect(await run(fakeConn(), { enabled: () => false })).toEqual([]);
  });
  test('loader: a pending hold on the exact address + MX → evidence', async () => {
    expect(await run(fakeConn())).toEqual([['t1', 'email_unambiguous']]);
  });
  test('loader: no pending hold, or a hold aimed elsewhere → no evidence', async () => {
    expect(await run(fakeConn({ holds: [] }))).toEqual([]);
    expect(await run(fakeConn({ holds: [{ call_log_id: 'call-1', held_email: 'other@example.com' }] }))).toEqual([]);
  });
  test('loader: a hold that no longer belongs to the call\'s current customer (relinked call) → no evidence', async () => {
    const conn = fakeConn({ holds: null });
    const flags = [];
    const email = nextEmail(); fakeConn.current = email;
    const relinked = (table) => (table === 'first_touch_holds'
      ? { whereIn: () => relinked(table), where: () => relinked(table), whereNot: () => relinked(table), whereNull: () => relinked(table), orWhereNot: () => relinked(table), select: async () => [{ call_log_id: 'call-1', held_email: email, customer_id: 'cust-OLD' }] }
      : conn(table));
    await loadUnambiguousEmailEvidence(relinked, [cardFor(email)], (id, key) => flags.push([id, key]), { now: NOW, dnsDeps: mx, suppressed: noSuppression, ownedByOther: notOwned, enabled: () => true });
    expect(flags).toEqual([]);
  });
  test('loader: a live name_email_mismatch card keeps the read-back', async () => {
    expect(await run(fakeConn({ mismatch: [{ call_log_id: 'call-1' }] }))).toEqual([]);
  });
  test('loader: a suppressed address, an address owned by another customer, or a failing check → no evidence', async () => {
    expect(await run(fakeConn(), { suppressed: async () => true })).toEqual([]);
    expect(await run(fakeConn(), { ownedByOther: async () => true })).toEqual([]);
    expect(await run(fakeConn(), { ownedByOther: async () => { throw new Error('db'); } })).toEqual([]);
  });
  test('loader: a null MX record, an unresolvable domain, or a transient resolver error is not deliverable', async () => {
    expect(await run(fakeConn(), { dnsDeps: dns(async () => [{ exchange: '.', priority: 0 }]) })).toEqual([]);
    expect(await run(fakeConn(), { dnsDeps: dns(notFound) })).toEqual([]);
    expect(await run(fakeConn(), { dnsDeps: dns(async () => { const e = new Error('timeout'); e.code = 'ETIMEOUT'; throw e; }) })).toEqual([]);
  });
  test('loader: a spelled no-candidate card passes the same MX check — MX releases, a domain with no MX stays unreleased', async () => {
    const runSpelled = async (dnsDeps) => {
      const flags = [];
      const email = nextEmail(); fakeConn.current = email;
      const c = cardFor(email);
      c.payload = { flag: 'email_unverified', confidence: 0.95, email_release_target: email };
      await loadUnambiguousEmailEvidence(fakeConn(), [c], (id, key) => flags.push([id, key]), {
        now: NOW, dnsDeps, suppressed: noSuppression, ownedByOther: notOwned, enabled: () => true,
      });
      return flags;
    };
    expect(await runSpelled(mx)).toEqual([['t1', 'email_unambiguous']]);
    expect(await runSpelled(dns(notFound))).toEqual([]); // NXDOMAIN
    expect(await runSpelled(dns(async () => [{ exchange: '.', priority: 0 }]))).toEqual([]); // null MX
  });
  test('loader: an apex A record (implicit MX) is deliverable, as the intake arbiter already rules', async () => {
    expect(await run(fakeConn(), { dnsDeps: { resolveMx: notFound, resolve4: async () => ['203.0.113.10'], resolve6: notFound } })).toEqual([['t1', 'email_unambiguous']]);
  });
});

describe('staff-work rules (quote_sent_to_customer / staff_booked_after_card / staff_booked_at_account_address)', () => {
  const { staffBookingsAfterCard, visitAtSoleProperty, soleClaimant, filedAgainstProperty, STAFF_WORK_MAX_AGE_DAYS } = require('../services/triage-auto-resolve');
  const ctxOf = (flags, id = 't1') => ({ evidence: new Map([[id, flags]]) });
  const CARD_AT = '2026-09-10T15:00:00Z';
  const after = (hours) => new Date(new Date(CARD_AT).getTime() + hours * 3600 * 1000).toISOString();
  const visit = (over = {}) => ({ id: 'v1', customer_id: 'c1', status: 'confirmed', created_at: after(1), parent_service_id: null, recurring_parent_id: null, source_call_log_id: null, service_type: 'Anything', ...over });
  const card = (over = {}) => item({ id: 't1', call_log_id: 'call-1', call_customer_id: 'c1', created_at: CARD_AT, call_created_at: '2026-09-10T14:50:00Z', ...over });

  test('each rule fires only on its own card and evidence flag', () => {
    expect(classifyTriageItem(card({ reason_code: 'quote_promised' }), ctxOf({ estimate_sent_to_customer: true }), { now: NOW }))
      .toEqual({ action: 'resolve', rule: 'quote_sent_to_customer' });
    expect(classifyTriageItem(card({ reason_code: 'not_confirmed' }), ctxOf({ staff_booked_after_card: true }), { now: NOW }))
      .toEqual({ action: 'resolve', rule: 'staff_booked_after_card' });
    // The flag does nothing on another card type.
    for (const code of ['not_confirmed', 'email_unverified', 'cancellation_request']) {
      expect(classifyTriageItem(card({ reason_code: code }), ctxOf({ estimate_sent_to_customer: true }), { now: NOW })).toBeNull();
    }
    expect(classifyTriageItem(card({ reason_code: 'quote_promised' }), ctxOf({ staff_booked_after_card: true }), { now: NOW })).toBeNull();
    // Gate off (no evidence): nothing.
    expect(classifyTriageItem(card({ reason_code: 'quote_promised' }), noBookings, { now: NOW })).toBeNull();
    expect(classifyTriageItem(card({ reason_code: 'not_confirmed' }), noBookings, { now: NOW })).toBeNull();
  });

  test('a soft-deleted customer keeps the quote and booking cards', () => {
    expect(classifyTriageItem(card({ reason_code: 'quote_promised', customer_deleted_at: CARD_AT }), ctxOf({ estimate_sent_to_customer: true }), { now: NOW })).toBeNull();
    expect(classifyTriageItem(card({ reason_code: 'not_confirmed', customer_deleted_at: CARD_AT }), ctxOf({ staff_booked_after_card: true }), { now: NOW })).toBeNull();
  });

  test.each(['caller_not_authorized', 'commercial_requires_quote', 'out_of_service_area', 'out_of_area', 'do_not_contact_requested'])(
    '%s is never closed by any staff-work flag', (code) => {
      const all = ctxOf({ estimate_sent_to_customer: true, staff_booked_after_card: true, staff_booked_at_account_address: true });
      expect(classifyTriageItem(card({ reason_code: code }), all, { now: NOW })).toBeNull();
    });

  test('address cards close on the account-address flag only when the call named no other address', () => {
    const flags = ctxOf({ staff_booked_at_account_address: true });
    const base = { reason_code: 'missing_service_address', customer_pipeline_stage: 'new_lead', payload: { flag: 'missing_service_address', scheduling_status: 'requested' } };
    expect(classifyTriageItem(card(base), flags, { now: NOW })).toEqual({ action: 'resolve', rule: 'staff_booked_at_account_address' });
    // The call named an address that is not the on-file one: still held for validation.
    const heardElsewhere = card({ ...base, customer_address_line1: '10 Oak St', customer_zip: '34205', payload: { flag: 'address_unverifiable', scheduling_status: 'requested', address_as_heard: '99 Elsewhere Rd, Bradenton, FL 34205' } });
    expect(classifyTriageItem(heardElsewhere, flags, { now: NOW })).toBeNull();
    // The call supplied an address and the card cannot show it is the on-file one.
    expect(classifyTriageItem(card({ ...base, call_extraction: { property: { service_address: { street_line_1: '5 Pine Ave' } } } }), flags, { now: NOW })).toBeNull();
    // A confirmed call still needs a booking matching its ask.
    expect(classifyTriageItem(card({ ...base, payload: { flag: 'missing_service_address', scheduling_status: 'confirmed' } }), flags, { now: NOW })).toBeNull();
    // No flag, no close.
    expect(classifyTriageItem(card(base), noBookings, { now: NOW })).toBeNull();
  });

  test('staffBookingsAfterCard: parent rows created after the card inside the window, never another call\'s', () => {
    const c = card({ reason_code: 'not_confirmed' });
    const ok = visit();
    const kept = staffBookingsAfterCard(c, [
      ok,
      visit({ id: 'early', created_at: after(-1) }),
      visit({ id: 'late', created_at: after((STAFF_WORK_MAX_AGE_DAYS + 1) * 24) }),
      visit({ id: 'child', parent_service_id: 'p' }),
      visit({ id: 'series', recurring_parent_id: 'p' }),
      visit({ id: 'other_call', source_call_log_id: 'call-9' }),
      visit({ id: 'own_call', source_call_log_id: 'call-1' }),
    ]).map((v) => v.id);
    expect(kept).toEqual(['v1', 'own_call']);
  });

  test('staffBookingsAfterCard keeps the card\'s confirmed hour and requested days binding', () => {
    const none = { street_line_1: null, street_line_2: null, city: null, postal_code: null, raw_text: null, additional_properties: 0 };
    const c = card({ reason_code: 'not_confirmed', payload: { flag: 'not_confirmed', scheduling_status: 'requested', scheduling_window: {
      status: 'requested', blackout_dates: [], requested_address: none, confirmed_start_at: null, preferred_time_of_day: 'unspecified',
      requested_date_range_start: '2026-09-12', requested_date_range_end: '2026-09-12' } } });
    expect(staffBookingsAfterCard(c, [visit({ scheduled_date: '2026-09-12' })]).length).toBe(1);
    expect(staffBookingsAfterCard(c, [visit({ scheduled_date: '2026-09-20' })]).length).toBe(0);
  });

  test('visitAtSoleProperty: this property or no property, never a stamp for another address', () => {
    const prop = { id: 'p1', address_line1: '10 Oak St', address_line2: null, zip: '34205' };
    expect(visitAtSoleProperty(visit({ property_id: null }), prop)).toBe(true);
    expect(visitAtSoleProperty(visit({ property_id: 'p1' }), prop)).toBe(true);
    expect(visitAtSoleProperty(visit({ property_id: 'p2' }), prop)).toBe(false);
    expect(visitAtSoleProperty(visit({ service_address_line1: '10 Oak Street', service_address_zip: '34205' }), prop)).toBe(true);
    expect(visitAtSoleProperty(visit({ service_address_line1: '99 Elm St', service_address_zip: '34205' }), prop)).toBe(false);
    expect(visitAtSoleProperty(visit({ service_address_line1: '10 Oak St', service_address_zip: '34211' }), prop)).toBe(false);
    // Locality must be carried and agree, whichever side lacks a ZIP; a conflicting stamp beats a matching property_id.
    const noZip = { ...prop, zip: null, city: 'Bradenton' };
    expect(visitAtSoleProperty(visit({ service_address_line1: '10 Oak St', service_address_city: 'Bradenton' }), noZip)).toBe(true);
    expect(visitAtSoleProperty(visit({ service_address_line1: '10 Oak St', service_address_city: 'Sarasota' }), noZip)).toBe(false);
    expect(visitAtSoleProperty(visit({ service_address_line1: '10 Oak St', service_address_zip: '34205' }), noZip)).toBe(false);
    expect(visitAtSoleProperty(visit({ service_address_line1: '10 Oak St', service_address_city: 'Sarasota' }), { ...prop, zip: '34205' })).toBe(false);
    expect(visitAtSoleProperty(visit({ service_address_line1: '10 Oak St' }), prop)).toBe(false);
    expect(visitAtSoleProperty(visit({ property_id: 'p1', service_address_line1: '10 Oak St', service_address_city: 'Sarasota' }), noZip)).toBe(false);
    expect(visitAtSoleProperty(visit({ property_id: 'p1', service_address_line1: '10 Oak St', service_address_zip: '34211' }), prop)).toBe(false);
    expect(visitAtSoleProperty(visit({ property_id: 'p1', service_address_line1: '10 Oak St', service_address_zip: '34205' }), prop)).toBe(true);
    expect(visitAtSoleProperty(visit({ service_address_line1: '10 Oak St', service_address_line2: 'Apt 4' }), prop)).toBe(false);
    expect(visitAtSoleProperty(visit({ service_address_line1: 'Main Street' }), prop)).toBe(false);
    expect(visitAtSoleProperty(visit(), null)).toBe(false);
  });

  test('soleClaimant: exactly this card among table and batch; a failed lookup is never sole', () => {
    const me = card({ reason_code: 'quote_promised' });
    expect(soleClaimant(me, new Map([['c1', new Set(['t1'])]]), [me])).toBe(true);
    expect(soleClaimant(me, new Map(), [me])).toBe(true);
    expect(soleClaimant(me, new Map([['c1', new Set(['t1', 't2'])]]), [me])).toBe(false);
    const sibling = card({ id: 't3', reason_code: 'quote_promised' });
    expect(soleClaimant(me, new Map(), [me, sibling])).toBe(false);
    expect(soleClaimant(me, new Map(), [me, card({ id: 't4', reason_code: 'quote_promised', call_customer_id: 'c2' })])).toBe(true);
    expect(soleClaimant(me, null, [me])).toBe(false);
  });

  test('filedAgainstProperty: the card\'s own on-file snapshot must key, unit and locality-match the sole property', () => {
    const prop = { id: 'p1', address_line1: '10 Oak St', address_line2: null, city: 'Bradenton', zip: '34205' };
    const filed = (a) => card({ payload: { flag: 'missing_service_address', on_file_address: a } });
    const snap = { address_line1: '10 Oak Street', address_line2: null, city: 'Bradenton', zip: '34205' };
    expect(filedAgainstProperty(filed(snap), prop)).toBe(true);
    expect(filedAgainstProperty(filed({ ...snap, address_line2: 'Apt 2' }), prop)).toBe(false);
    expect(filedAgainstProperty(filed({ ...snap, zip: '34211' }), prop)).toBe(false);
    expect(filedAgainstProperty(filed({ ...snap, zip: null }), prop)).toBe(false);
    expect(filedAgainstProperty(filed({ ...snap, address_line1: '12 Oak St' }), prop)).toBe(false);
    expect(filedAgainstProperty(filed({ ...snap, address_line1: 'Oak St' }), prop)).toBe(false);
    expect(filedAgainstProperty(filed(null), prop)).toBe(false);
    // No ZIP anywhere: only a matching city can show the locality.
    const noZip = { ...prop, zip: null };
    expect(filedAgainstProperty(filed({ ...snap, zip: null }), noZip)).toBe(true);
    expect(filedAgainstProperty(filed({ ...snap, zip: null, city: 'Sarasota' }), noZip)).toBe(false);
    expect(filedAgainstProperty(filed({ ...snap, zip: null, city: null }), { ...noZip, city: null })).toBe(false);
  });
});

// 2026-10-19 call audit (calls fcc1aa1c, 08c56b2a, b0c32964, 714b22a8): the
// overlap / out-of-hours note stayed open on visits that were already done.
describe('visit_passed (booking_time_conflict / booking_out_of_hours on a done visit)', () => {
  const TODAY = '2026-07-31';
  const slotCard = (code, payload = {}, over = {}) => item({
    id: 'n1', reason_code: code, call_log_id: 'call-1', severity: 'advisory',
    payload: { flag: code, scheduled_service_id: 'v1', ...payload }, ...over,
  });
  const visit = (over = {}) => ({ id: 'v1', status: 'completed', scheduled_date: '2026-07-20', source_call_log_id: 'call-1', ...over });
  const chainable = (rows) => {
    const c = { leftJoin: () => c, where: () => c, whereIn: () => c, whereNot: () => c, whereNull: () => c, orderBy: () => c, select: async () => rows };
    return c;
  };
  const connWith = (rows) => (table) => (table === 'scheduled_services' ? chainable(rows) : chainable([]));
  const evidenceOf = async (card, rows) => (await loadEvidence(connWith(rows), [card], { ignoreGate: true, now: NOW })).get('n1');

  test('the rule wiring: the evidence flag resolves both codes with visit_passed', () => {
    for (const code of ['booking_time_conflict', 'booking_out_of_hours']) {
      expect(classifyTriageItem(slotCard(code), evidenceFor('n1', { slot_note_visit_done: true }), { now: NOW }))
        .toEqual({ action: 'resolve', rule: 'visit_passed' });
      expect(classifyTriageItem(slotCard(code), noBookings, { now: NOW })).toBeNull();
    }
    // Never for another code, and never for a claimed card.
    expect(classifyTriageItem(item({ id: 'n1', reason_code: 'unassigned_auto_booking' }), evidenceFor('n1', { slot_note_visit_done: true }), { now: NOW })).toBeNull();
    expect(classifyTriageItem(slotCard('booking_time_conflict', {}, { status: 'in_progress' }), evidenceFor('n1', { slot_note_visit_done: true }), { now: NOW })).toBeNull();
  });

  test('a completed visit of this call closes the card', async () => {
    expect((await evidenceOf(slotCard('booking_time_conflict'), [visit({ scheduled_date: '2026-08-20' })]))?.slot_note_visit_done).toBe(true);
  });

  test('a live visit whose day has passed closes the card; today or later keeps it', async () => {
    for (const status of ['pending', 'confirmed', 'en_route', 'on_site']) {
      expect((await evidenceOf(slotCard('booking_out_of_hours'), [visit({ status, scheduled_date: '2026-07-30' })]))?.slot_note_visit_done).toBe(true);
    }
    expect(await evidenceOf(slotCard('booking_out_of_hours'), [visit({ status: 'confirmed', scheduled_date: TODAY })])).toBeUndefined();
    expect(await evidenceOf(slotCard('booking_out_of_hours'), [visit({ status: 'confirmed', scheduled_date: '2026-08-05' })])).toBeUndefined();
  });

  test('a cancelled, rescheduled, skipped or no-show visit proves nothing, even in the past', async () => {
    for (const status of ['cancelled', 'rescheduled', 'skipped', 'no_show']) {
      expect(await evidenceOf(slotCard('booking_time_conflict'), [visit({ status, scheduled_date: '2026-07-01' })])).toBeUndefined();
    }
  });

  test('a visit from another call, a missing visit, or a card that names no visit keeps the card', async () => {
    expect(await evidenceOf(slotCard('booking_time_conflict'), [visit({ source_call_log_id: 'call-9' })])).toBeUndefined();
    expect(await evidenceOf(slotCard('booking_time_conflict'), [visit({ source_call_log_id: null })])).toBeUndefined();
    expect(await evidenceOf(slotCard('booking_time_conflict'), [])).toBeUndefined();
    expect(await evidenceOf(slotCard('booking_time_conflict', { scheduled_service_id: null }), [visit()])).toBeUndefined();
  });

  test('only the visits the card names must be done: overlaps_visit tags decide (Codex #6347 r3)', async () => {
    const followUp = (over = {}) => ({ id: 'v2', status: 'confirmed', scheduled_date: '2026-08-14', source_call_log_id: 'call-1', ...over });
    const fu = { follow_up: { scheduled_service_id: 'v2' } };
    // A primary-only clash closes when the primary is done, whatever the follow-up does.
    const primaryOnly = slotCard('booking_time_conflict', { ...fu, conflicting_visits: [{ overlaps_visit: 'primary' }] });
    expect((await evidenceOf(primaryOnly, [visit(), followUp()]))?.slot_note_visit_done).toBe(true);
    expect((await evidenceOf(primaryOnly, [visit(), followUp({ status: 'cancelled' })]))?.slot_note_visit_done).toBe(true);
    // A follow-up-only clash waits for the follow-up, not the primary.
    const followOnly = slotCard('booking_time_conflict', { ...fu, conflicting_visits: [{ overlaps_visit: 'follow_up' }] });
    expect(await evidenceOf(followOnly, [visit({ status: 'confirmed', scheduled_date: '2026-08-01' }), followUp()])).toBeUndefined();
    expect((await evidenceOf(followOnly, [visit({ status: 'confirmed', scheduled_date: '2026-08-01' }), followUp({ scheduled_date: '2026-07-28' })]))?.slot_note_visit_done).toBe(true);
    // Both tagged: both must be done. A follow-up clash with no follow-up id stays open.
    const both = slotCard('booking_time_conflict', { ...fu, conflicting_visits: [{ overlaps_visit: 'primary' }, { overlaps_visit: 'follow_up' }] });
    expect(await evidenceOf(both, [visit(), followUp()])).toBeUndefined();
    expect(await evidenceOf(slotCard('booking_time_conflict', { conflicting_visits: [{ overlaps_visit: 'follow_up' }] }), [visit()])).toBeUndefined();
    // A follow-up-only clash beside primary time-sanity warnings needs the primary done too.
    const mixed = slotCard('booking_time_conflict', { ...fu, conflicting_visits: [{ overlaps_visit: 'follow_up' }], time_sanity_flags: ['after_hours_start'] });
    expect(await evidenceOf(mixed, [visit({ status: 'confirmed', scheduled_date: '2026-08-01' }), followUp({ scheduled_date: '2026-07-28' })])).toBeUndefined();
    expect((await evidenceOf(mixed, [visit(), followUp({ scheduled_date: '2026-07-28' })]))?.slot_note_visit_done).toBe(true);
    // Untagged (an out-of-hours note) is about the primary only.
    expect((await evidenceOf(slotCard('booking_out_of_hours', fu), [visit(), followUp()]))?.slot_note_visit_done).toBe(true);
  });

  test('the stored payload may be a JSON string', async () => {
    const card = slotCard('booking_time_conflict');
    card.payload = JSON.stringify({ flag: 'booking_time_conflict', scheduled_service_id: 'v1' });
    expect((await evidenceOf(card, [visit()]))?.slot_note_visit_done).toBe(true);
  });

  test('the evidence gate off: no lookup, no evidence', async () => {
    const conn = jest.fn(() => { throw new Error('no db access expected'); });
    const { isEnabled } = require('../config/feature-gates');
    if (isEnabled('triageAutoResolveEvidence')) return;
    const map = await loadEvidence(conn, [slotCard('booking_time_conflict')], { now: NOW });
    expect(map.size).toBe(0);
    expect(conn).not.toHaveBeenCalled();
  });

  test('the note carries the rule name', () => {
    expect(RULE_NOTES.visit_passed).toMatch(/^Auto-resolved/);
  });
});

// Owner 2026-11-03: a hand-fixed email left the bounce card open with a stale
// guess. It closes once the card's customer holds a different working email.
describe('bounced_email_replaced — a bounce card closes once its customer holds a different email', () => {
  const bounceCard = (over = {}, payload = {}) => item({
    reason_code: 'email_bounce_reverify', call_customer_id: 'cust-1', customer_email: 'msample@example.net', ...over,
    payload: { flag: 'email_bounce_reverify', bounced_email: 'm.sample@example.net', customer_id: 'cust-1', email_candidates: [{ value: 'sample@example.net', confidence: 0.85 }], ...payload },
  });
  const RESOLVED = { action: 'resolve', rule: 'bounced_email_replaced' };
  const verdict = (card) => classifyTriageItem(card, noBookings, { now: NOW });

  test('a different valid email on the record resolves it, with an audit note', () => {
    expect(verdict(bounceCard())).toEqual(RESOLVED);
    expect(verdict(bounceCard({ payload: JSON.stringify({ flag: 'email_bounce_reverify', bounced_email: 'm.sample@example.net', customer_id: 'cust-1' }) }))).toEqual(RESOLVED);
    expect(RULE_NOTES.bounced_email_replaced).toBeTruthy();
  });

  test('the bounced address still on any email field of the record keeps it open', () => {
    expect(verdict(bounceCard({ customer_email: 'M.Sample@example.net' }))).toBeNull();
    for (const field of ['customer_service_contact_email', 'customer_service_contact2_email', 'customer_service_contact3_email', 'customer_billing_email']) {
      expect(verdict(bounceCard({ [field]: 'm.sample@example.net' }))).toBeNull();
    }
    // A Gmail spelling of the bounced inbox is that inbox.
    expect(verdict(bounceCard({ customer_email: 'msample@gmail.com' }, { bounced_email: 'm.sample@gmail.com' }))).toBeNull();
    // An annotated second bounced address counts too.
    expect(verdict(bounceCard({ customer_email: 'second@example.net' }, { additional_bounced_emails: ['second@example.net'] }))).toBeNull();
    expect(verdict(bounceCard({}, { additional_bounced_emails: ['second@example.net'] }))).toEqual(RESOLVED);
  });

  test('an emptied or invalid email keeps it open: nobody has a working address yet', () => {
    for (const customer_email of [null, '', 'not-an-email']) expect(verdict(bounceCard({ customer_email }))).toBeNull();
  });

  test('never judged while the re-listen is analyzing, for another customer, or with the customer gone', () => {
    expect(verdict(bounceCard({}, { analyzing: true }))).toBeNull();
    expect(verdict(bounceCard({}, { customer_id: null }))).toBeNull();
    expect(verdict(bounceCard({ call_customer_id: 'cust-2' }))).toBeNull();
    expect(verdict(bounceCard({ customer_deleted_at: FRESH }))).toBeNull();
  });

  test('no other card closes on this rule', () => {
    expect(verdict(bounceCard({ reason_code: 'email_unverified' }))).toBeNull();
  });
});

describe('Florida state highway normalization in addressKey and CC scopeHistory matching', () => {
  const { addressKey, normalizeHighwayStreet, estimateCoversAsk } = require('../services/triage-auto-resolve');

  test('equates Florida state road spellings while preserving directionals and non-highway streets', () => {
    const canonical = addressKey('10106 SR 64 E, Bradenton, FL');
    expect(canonical).toBeTruthy();
    for (const variant of [
      '10106 Florida 64 East',
      '10106 State Road 64 E',
      '10106 State Route 64 East',
      '10106 S.R. 64 E',
      '10106 FL-64 E',
      '10106 Sr 64 East',
    ]) {
      expect(addressKey(variant)).toBe(canonical);
    }
    // Directionals stay strict: North never matches East.
    expect(addressKey('10106 North State Route 64')).not.toBe(canonical);
    expect(addressKey('10106 West Florida 64')).not.toBe(canonical);
    // Non-highway streets and 5-digit ZIP codes stay untouched.
    expect(normalizeHighwayStreet('10106 Florida Blvd')).toBe('10106 Florida Blvd');
    expect(normalizeHighwayStreet('100 Oak St FL 34205')).toBe('100 Oak St FL 34205');
    expect(normalizeHighwayStreet('100 Florida Ave Apt 64')).toBe('100 Florida Ave Apt 64');
    expect(normalizeHighwayStreet('100 Florida 34205')).toBe('100 Florida 34205');
    expect(normalizeHighwayStreet('10106 US 41')).toBe('10106 US 41');
  });

  test('estimateCoversAsk with sentAt only evaluates the scopeHistory revision matching that send', () => {
    const card = {
      created_at: '2026-12-01T10:00:00Z',
      payload: {
        on_file_address: { address_line1: '10106 Florida 64 East', city: 'Bradenton', zip: '34212' },
        quote_scope: {
          requested_service_categories: ['pest_control'],
          requested_specific_service: null,
          requested_service_intent: 'preventative_one_time',
          requested_address: { street_line_1: null, street_line_2: null, city: null, postal_code: null, raw_text: null, additional_properties: 0 },
        },
      },
    };
    const est = {
      estimate_data: {
        sendSnapshot: {
          scope: { address: '10106 SR 64 E, Bradenton, FL', property: null, lines: [{ names: ['Lawn Care'], oneTime: true, recurring: false }] },
          scopeHistory: [
            { deliveredAt: '2026-12-01T12:00:00Z', scope: { address: '10106 SR 64 E, Bradenton, FL', property: null, lines: [{ names: ['Pest Control'], oneTime: true, recurring: false }] } },
            { deliveredAt: '2026-12-03T15:54:00Z', scope: { address: '10106 SR 64 E, Bradenton, FL', property: null, lines: [{ names: ['Lawn Care'], oneTime: true, recurring: false }] } },
          ],
        },
      },
    };
    // Without sentAt, any post-card revision covers the pest ask.
    expect(estimateCoversAsk(card, est, [])).toBe(true);
    // With sentAt on Dec 3 (Lawn Care resend), must NOT borrow Dec 1's Pest revision.
    expect(estimateCoversAsk(card, est, [], { sentAt: '2026-12-03T15:54:10Z' })).toBe(false);
    // With sentAt matching Dec 1, covers the pest ask (and equates Florida 64 East == SR 64 E).
    expect(estimateCoversAsk(card, est, [], { sentAt: '2026-12-01T12:00:05Z' })).toBe(true);
    // Two sends within 5 minutes are ambiguous for a CC recipient: fail closed.
    const ambiguous = {
      estimate_data: {
        sendSnapshot: {
          scope: est.estimate_data.sendSnapshot.scope,
          scopeHistory: [
            { deliveredAt: '2026-12-03T15:52:00Z', scope: { address: '10106 SR 64 E, Bradenton, FL', property: null, lines: [{ names: ['Pest Control'], oneTime: true, recurring: false }] } },
            { deliveredAt: '2026-12-03T15:54:00Z', scope: { address: '10106 SR 64 E, Bradenton, FL', property: null, lines: [{ names: ['Lawn Care'], oneTime: true, recurring: false }] } },
          ],
        },
      },
    };
    expect(estimateCoversAsk(card, ambiguous, [], { sentAt: '2026-12-03T15:53:00Z' })).toBe(false);
    // Two sends straddling card creation are also ambiguous: fail closed.
    const straddlingCard = { ...card, created_at: '2026-12-03T15:53:00Z' };
    const straddling = {
      estimate_data: {
        sendSnapshot: {
          scope: est.estimate_data.sendSnapshot.scope,
          scopeHistory: [
            { deliveredAt: '2026-12-03T15:52:00Z', scope: { address: '10106 SR 64 E, Bradenton, FL', property: null, lines: [{ names: ['Lawn Care'], oneTime: true, recurring: false }] } },
            { deliveredAt: '2026-12-03T15:54:00Z', scope: { address: '10106 SR 64 E, Bradenton, FL', property: null, lines: [{ names: ['Pest Control'], oneTime: true, recurring: false }] } },
          ],
        },
      },
    };
    expect(estimateCoversAsk(straddlingCard, straddling, [], { sentAt: '2026-12-03T15:53:30Z' })).toBe(false);
    // Missing scopeHistory cannot uniquely attribute a CC email to a revision: fail closed.
    const noHistory = {
      estimate_data: {
        sendSnapshot: {
          scope: { address: '10106 SR 64 E, Bradenton, FL', property: null, lines: [{ names: ['Pest Control'], oneTime: true, recurring: false }] },
        },
      },
    };
    expect(estimateCoversAsk(card, noHistory, [], { sentAt: '2026-12-03T15:54:00Z' })).toBe(false);
  });
});

describe('customer_left (owner 2026-12-28)', () => {
  const left = (over) => ({
    id: 'c1', status: 'open', reason_code: 'quote_promised', severity: 'blocking', payload: {},
    created_at: '2026-12-01T15:00:00Z', call_created_at: '2026-12-01T14:55:00Z', updated_at: '2026-12-01T15:00:00Z',
    customer_pipeline_stage: 'churned', customer_churned_at: '2026-12-05', customer_stage_changed_at: '2026-12-05T16:00:00Z', customer_deleted_at: null, ...over,
  });
  const verdict = (over) => classifyTriageItem(left(over), { evidence: new Map() }, { now: new Date('2026-12-06T15:00:00Z') });

  test('a quote or visit card closes once its customer left', () => {
    for (const reason_code of ['quote_promised', 'not_confirmed', 'booking_time_conflict']) {
      expect(verdict({ reason_code })).toEqual({ action: 'resolve', rule: 'customer_left' });
    }
  });
  test('stays: a call after they left, a customer who came back, a merged record, and every card about something else', () => {
    expect(verdict({ created_at: '2026-12-06T14:00:00Z' })).toBeNull();
    expect(verdict({ customer_pipeline_stage: 'active_customer' })).toBeNull();
    expect(verdict({ customer_deleted_at: '2026-12-05T16:00:00Z' })).toBeNull();
    for (const reason_code of ['cancellation_request', 'complaint_or_callback', 'billing_or_account', 'caller_not_authorized', 'missing_service_address']) {
      expect(verdict({ reason_code })).toBeNull();
    }
  });
});
