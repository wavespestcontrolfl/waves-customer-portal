/**
 * PUT /admin/triage/:id/resolve on a callback_number_needed card (codex
 * round-2 finding #2, PR #4807).
 *
 * Resolving this card is the office's word that a usable callback number is
 * now confirmed — it must lift the callback_number_needed SMS hold
 * (scheduled_services.callback_number_hold_at) on every LIVE visit the call
 * created, in the SAME transaction as the resolve. Dismissing the card must
 * NOT clear anything: "leave the note" is not a verified number.
 */
// The /verdict clear check's lazy require of call-recording-processor.js
// (finding #3, round 4) pulls in that file's own huge require graph — a
// one-time Babel transform cost the FIRST test to reach it pays, which can
// exceed Jest's default 5000ms on a cold run. Same fix as the other slow
// first-import suites in this repo (see jest.setTimeout usage elsewhere).
jest.setTimeout(30000);
jest.mock('../models/db', () => {
  const fn = jest.fn();
  return fn;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/audit-log', () => ({ recordAuditEvent: jest.fn(async () => {}) }));
jest.mock('../utils/triage-locks', () => ({ lockTriageCall: jest.fn(async () => {}) }));
let mockRole = 'admin';
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => {
    req.technician = { id: 'tech-1', role: mockRole };
    req.technicianId = 'tech-1';
    req.techRole = mockRole;
    next();
  },
  requireTechOrAdmin: (_req, _res, next) => next(),
  // Finding #3 (round 4 P1, PR #4807): the /verdict route's callback-number
  // clear check now lazily requires call-recording-processor.js (for its
  // direction-aware resolveCallContactPhone) — that module's own require
  // chain (messaging/send-customer-message -> twilio-sms -> twilio.js)
  // reaches routes/admin-sms-templates.js, which destructures requireAdmin
  // from this same mock at its own require time. Without it here the whole
  // chain throws at require() (undefined route middleware), not inside this
  // test's own code.
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
}));

const express = require('express');
const db = require('../models/db');
const triageRouter = require('../routes/admin-triage');

// Same minimal knex-shaped in-memory simulator as
// admin-triage-reschedule-promise.test.js, extended with whereNotNull.
function makeFakeDb(seed = {}) {
  const tables = {};
  for (const [name, rows] of Object.entries(seed)) tables[name] = rows.map((r) => ({ ...r }));
  const ensure = (name) => tables[name] || (tables[name] = []);

  function builder(tableName) {
    const rows = ensure(tableName);
    const eq = {};
    const notNullCols = [];
    const whereInClauses = [];
    const whereNotInClauses = [];
    const orPredicates = [];
    const rawPredicates = [];
    const applyEq = (a, b) => { if (a && typeof a === 'object') Object.assign(eq, a); else eq[a] = b; };
    const matches = (row) => Object.entries(eq).every(([k, v]) => row[k] === v)
      && notNullCols.every((col) => row[col] != null)
      && whereInClauses.every(({ col, vals }) => vals.includes(row[col]))
      && whereNotInClauses.every(({ col, vals }) => !vals.includes(row[col]))
      && rawPredicates.every((fn) => fn(row))
      && (orPredicates.length === 0 || orPredicates.some((fn) => fn(row)));
    let order = null;
    const filtered = () => {
      const found = rows.filter(matches);
      if (!order) return found;
      return [...found].sort((x, y) => (String(x[order.col]) < String(y[order.col]) ? -1 : 1) * (order.dir === 'desc' ? -1 : 1));
    };
    const api = {
      where(a, b) {
        if (typeof a === 'function') {
          a({
            whereNull: (col) => { orPredicates.push((row) => row[col] == null); return api; },
            orWhere: (col, val) => { orPredicates.push((row) => row[col] === val); return api; },
          });
        } else applyEq(a, b);
        return api;
      },
      whereIn(col, vals) { whereInClauses.push({ col, vals }); return api; },
      whereNotIn(col, vals) { whereNotInClauses.push({ col, vals }); return api; },
      // Only the /verdict route's own reschedule-proposal exclusion uses
      // whereRaw against this table (same shape as
      // admin-triage-reschedule-promise.test.js's builder).
      whereRaw(sql) {
        // The street-level address-hold exclusion: none of these fixtures holds one.
        if (sql.includes('street_level_address')) return api;
        if (sql === "COALESCE(payload->>'no_text_hold', '') <> 'true'") {
          rawPredicates.push((row) => row.payload?.no_text_hold !== true);
          return api;
        }
        // disclaimedCardOpen: a plain disclaimer card, or a dual-signal card marked ownership_disclaimed
        if (sql === require('../services/disclaimed-number-holds').OWNERSHIP_DISCLAIMER_CARD_SQL) {
          rawPredicates.push((row) => row.payload?.no_text_hold !== true || row.payload?.ownership_disclaimed === true);
          return api;
        }
        const staged = /^payload->'(reschedule_proposal|cancel_proposal)' IS NULL$/.exec(sql);
        if (!staged) throw new Error(`Unsupported test query: ${sql}`);
        rawPredicates.push((row) => row.payload?.[staged[1]] == null);
        return api;
      },
      whereNull(col) { eq[col] = null; return api; },
      whereNotNull(col) { notNullCols.push(col); return api; },
      forUpdate() { return api; },
      forShare() { return api; },
      orderBy(col, dir) { order = { col, dir }; return api; },
      limit() { return api; },
      join() { return api; },
      leftJoin() { return api; },
      modify(fn) { fn(api); return api; },
      first: async () => filtered()[0] || null,
      pluck: async (col) => filtered().map((r) => r[col]),
      select: async () => filtered(),
      count: () => ({ first: async () => ({ n: filtered().length }) }),
      update: async (patch, returning) => {
        const found = filtered();
        for (const row of found) Object.assign(row, patch);
        if (returning) return found.map((row) => Object.fromEntries(returning.map((col) => [col, row[col]])));
        return found.length;
      },
      insert(data) {
        const row = { ...data };
        rows.push(row);
        return {
          then: (resolve) => resolve([row]),
          onConflict: () => ({ ignore: async () => 1, merge: async () => 1 }),
          returning: async () => [row],
        };
      },
    };
    return api;
  }
  const conn = (table) => builder(String(table).split(' ')[0]);
  conn.transaction = async (fn) => fn(conn);
  // boundCardsForActiveHolds (the real SQL is pinned by no-text-held-lines-postgres.test.js): a text card binds a
  // hold when its hold_bindings list names (line, held_at); a card with no list and no ani_phone (the shape most
  // fixtures here use) stands for every hold of its call.
  const sameInstant = (a, b) => new Date(a).getTime() === new Date(b).getTime();
  const bindsHold = (card, hold) => {
    const list = card.payload?.hold_bindings;
    if (list) return list.some((b) => b.line_e164 === hold.phone_e164 && sameInstant(b.held_at, hold.held_at));
    return card.payload?.ani_phone ? String(card.payload.ani_phone).replace(/\D/g, '').slice(-10) === hold.phone_e164.replace(/\D/g, '').slice(-10) : true;
  };
  conn.raw = (sql, bindings) => {
    if (/FROM disclaimed_number_holds h\s+JOIN triage_items t ON/.test(sql)) {
      const pairs = [];
      for (const hold of ensure('disclaimed_number_holds').filter((h) => h.source_call_log_id === bindings[0] && h.cleared_at == null)) {
        const cards = ensure('triage_items').filter((t) => t.call_log_id === hold.source_call_log_id && t.reason_code === 'text_number_differs' && bindsHold(t, hold))
          .sort((x, y) => (String(x.created_at) < String(y.created_at) ? 1 : -1));
        for (const card of cards) pairs.push({ phone_e164: hold.phone_e164, card_id: card.id });
      }
      return { rows: pairs.sort((x, y) => (x.phone_e164 < y.phone_e164 ? -1 : x.phone_e164 > y.phone_e164 ? 1 : 0)) };
    }
    return { __raw: sql, bindings };
  };
  conn.schema = { hasTable: async () => false };
  return { conn, tables };
}

function wireDb(dbMock, { conn }) {
  dbMock.mockImplementation(conn);
  dbMock.transaction = conn.transaction;
  dbMock.schema = conn.schema;
  dbMock.raw = conn.raw;
}

function appServer() {
  const app = express();
  app.use(express.json());
  app.use('/admin/triage', triageRouter);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return { server, baseUrl };
}

async function withServer(fn) {
  const { server, baseUrl } = appServer();
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function put(baseUrl, path, body = {}) {
  return fetch(`${baseUrl}/admin/triage${path}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}

function post(baseUrl, path, body = {}) {
  return fetch(`${baseUrl}/admin/triage${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}

const CALL_ID = 'call-1';
const CARD_ID = 'card-1';
const HELD_VISIT_ID = 'svc-held';
const OTHER_CALL_VISIT_ID = 'svc-other-call';
const CANCELLED_VISIT_ID = 'svc-cancelled';
const EN_ROUTE_VISIT_ID = 'svc-en-route';
const RESCHEDULED_VISIT_ID = 'svc-rescheduled';
const CUSTOMER_ID = 'cust-1';
// The number the caller disclaimed (call_log.from_phone) — the /verdict
// route's phone-verification gate (codex round-4 P2) compares the
// customer's on-file phone against this ANI.
const DISCLAIMED_ANI = '9415551234';

function fixture(extra = {}) {
  return makeFakeDb({
    triage_items: [{
      id: CARD_ID, call_log_id: CALL_ID, reason_code: 'callback_number_needed', status: 'open',
      updated_at: '2030-01-07T12:00:00.000Z', category: 'customer_followup', severity: 'advisory', payload: {},
    }],
    // customer phone defaults to the disclaimed ANI itself (the pre-#4807
    // state — no correction on file yet); /verdict tests override this via
    // the `customers` key in `extra`.
    call_log: [{ id: CALL_ID, review_status: 'open', from_phone: DISCLAIMED_ANI, customer_id: CUSTOMER_ID }],
    customers: [{ id: CUSTOMER_ID, phone: DISCLAIMED_ANI }],
    scheduled_services: [
      // The visit this call created — held, live.
      { id: HELD_VISIT_ID, source_call_log_id: CALL_ID, status: 'confirmed', callback_number_hold_at: new Date('2030-01-07T10:00:00Z'), call_sms_cleared_at: null },
      // A visit created by a DIFFERENT call — never touched by this resolve.
      { id: OTHER_CALL_VISIT_ID, source_call_log_id: 'call-other', status: 'confirmed', callback_number_hold_at: new Date('2030-01-07T10:00:00Z'), call_sms_cleared_at: null },
      // Same call, but cancelled — not live, must not be touched.
      { id: CANCELLED_VISIT_ID, source_call_log_id: CALL_ID, status: 'cancelled', callback_number_hold_at: new Date('2030-01-07T10:00:00Z'), call_sms_cleared_at: null },
      // Same call, tech already rolling — codex round-3 P2: this is still a
      // LIVE (nonterminal) visit and must clear along with 'confirmed'.
      { id: EN_ROUTE_VISIT_ID, source_call_log_id: CALL_ID, status: 'en_route', callback_number_hold_at: new Date('2030-01-07T10:00:00Z'), call_sms_cleared_at: null },
      // Same call, rebooked to a new date (status flips to 'rescheduled') —
      // codex round-5 P2: this row can still be a GROUPED SIBLING of the
      // visit the customer was rebooked onto (resolveCallbackNumberHoldRows
      // checks every row sharing visit_id), so it must clear too, or the
      // group-wide hold predicate keeps reading the new row as held even
      // after the office confirms the number here.
      { id: RESCHEDULED_VISIT_ID, source_call_log_id: CALL_ID, status: 'rescheduled', callback_number_hold_at: new Date('2030-01-07T10:00:00Z'), call_sms_cleared_at: null },
    ],
    // Round 6 (structural): the NUMBER-keyed hold this call placed — the
    // row every SMS `to` is actually checked against. Plus a hold a
    // DIFFERENT call placed on another number, which no action on this
    // card may touch.
    disclaimed_number_holds: [
      { id: 'hold-1', phone_e164: '+19415551234', source_call_log_id: CALL_ID, customer_id: CUSTOMER_ID, cleared_at: null },
      { id: 'hold-other', phone_e164: '+19415550000', source_call_log_id: 'call-other', customer_id: 'cust-other', cleared_at: null },
    ],
    ...extra,
  });
}

const numberHold = (tables, id = 'hold-1') => tables.disclaimed_number_holds.find((h) => h.id === id);

beforeEach(() => { db.mockReset(); mockRole = 'admin'; });

describe('PUT /admin/triage/:id/resolve on a callback_number_needed card', () => {
  test('lifts the hold on every LIVE visit this call created, and no other', async () => {
    const { conn, tables } = fixture();
    wireDb(db, { conn });
    await withServer(async (baseUrl) => {
      const res = await put(baseUrl, `/${CARD_ID}/resolve`, { note: 'Confirmed her cell — texts should go there now.' });
      expect(res.status).toBe(200);
    });
    expect(tables.triage_items[0].status).toBe('resolved');
    const held = tables.scheduled_services.find((s) => s.id === HELD_VISIT_ID);
    expect(held.call_sms_cleared_at).toEqual({ __raw: 'GREATEST(callback_number_hold_at, now())', bindings: undefined });
    // A different call's held visit is untouched.
    const other = tables.scheduled_services.find((s) => s.id === OTHER_CALL_VISIT_ID);
    expect(other.call_sms_cleared_at).toBeNull();
    // A cancelled (non-live) visit from the SAME call is untouched.
    const cancelled = tables.scheduled_services.find((s) => s.id === CANCELLED_VISIT_ID);
    expect(cancelled.call_sms_cleared_at).toBeNull();
  });

  test('round 6: resolving lifts the NUMBER hold this call placed (cleared_at + who + why), and no other call\'s', async () => {
    const { conn, tables } = fixture();
    wireDb(db, { conn });
    await withServer(async (baseUrl) => {
      const res = await put(baseUrl, `/${CARD_ID}/resolve`, { note: 'Confirmed her cell — texts should go there now.' });
      expect(res.status).toBe(200);
    });
    expect(numberHold(tables).cleared_at).toBeInstanceOf(Date);
    expect(numberHold(tables).cleared_by).toBe('tech-1');
    // Round 7 P1: the single-card Resolve is the explicit "this SAME number
    // is actually fine" verification — named as such on the row.
    expect(numberHold(tables).clear_reason).toBe('verified_same_number');
    expect(numberHold(tables, 'hold-other').cleared_at).toBeNull();
  });

  test('round 7 P1: the reply names the verified-same-number meaning — the disclaimed number is cleared', async () => {
    const { conn } = fixture();
    wireDb(db, { conn });
    await withServer(async (baseUrl) => {
      const res = await put(baseUrl, `/${CARD_ID}/resolve`, { note: 'Called back — this IS her number.' });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.callback_number).toMatchObject({
        verdict: 'verified_same_number', disclaimed_number_hold: 'cleared', number_holds_cleared: 1,
      });
    });
  });

  test('codex round-3 P2: an en_route visit (tech already rolling) still clears — nonterminal, not just pending/confirmed', async () => {
    const { conn, tables } = fixture();
    wireDb(db, { conn });
    await withServer(async (baseUrl) => {
      const res = await put(baseUrl, `/${CARD_ID}/resolve`, { note: 'Confirmed her cell — texts should go there now.' });
      expect(res.status).toBe(200);
    });
    const enRoute = tables.scheduled_services.find((s) => s.id === EN_ROUTE_VISIT_ID);
    expect(enRoute.call_sms_cleared_at).toEqual({ __raw: 'GREATEST(callback_number_hold_at, now())', bindings: undefined });
  });

  test('codex round-5 P2: a rescheduled visit (rebooked, grouped sibling) still clears — CLEARABLE, not just NONTERMINAL', async () => {
    const { conn, tables } = fixture();
    wireDb(db, { conn });
    await withServer(async (baseUrl) => {
      const res = await put(baseUrl, `/${CARD_ID}/resolve`, { note: 'Confirmed her cell — texts should go there now.' });
      expect(res.status).toBe(200);
    });
    const rescheduled = tables.scheduled_services.find((s) => s.id === RESCHEDULED_VISIT_ID);
    expect(rescheduled.call_sms_cleared_at).toEqual({ __raw: 'GREATEST(callback_number_hold_at, now())', bindings: undefined });
  });

  test('a card with no held visit is a no-op on scheduled_services (nothing to clear)', async () => {
    const { conn, tables } = fixture({
      scheduled_services: [
        { id: 'svc-never-held', source_call_log_id: CALL_ID, status: 'confirmed', callback_number_hold_at: null, call_sms_cleared_at: null },
      ],
    });
    wireDb(db, { conn });
    await withServer(async (baseUrl) => {
      const res = await put(baseUrl, `/${CARD_ID}/resolve`);
      expect(res.status).toBe(200);
    });
    expect(tables.scheduled_services[0].call_sms_cleared_at).toBeNull();
  });
});

describe('PUT /admin/triage/:id/dismiss on a callback_number_needed card', () => {
  test('never clears the hold — "leave the note" is not a verified number', async () => {
    const { conn, tables } = fixture();
    wireDb(db, { conn });
    await withServer(async (baseUrl) => {
      const res = await put(baseUrl, `/${CARD_ID}/dismiss`, { note: 'Left a note for the tech; number unconfirmed.' });
      expect(res.status).toBe(200);
    });
    expect(tables.triage_items[0].status).toBe('dismissed');
    const held = tables.scheduled_services.find((s) => s.id === HELD_VISIT_ID);
    expect(held.call_sms_cleared_at).toBeNull();
    expect(numberHold(tables).cleared_at).toBeNull();
  });
});

/**
 * Codex round-4 P2, PR #4807: TriageInboxTabV2 renders callback_number_needed
 * as a generic call-verdict card (Accept/Deny → POST /:id/verdict), not
 * through the single-card /resolve action above. Accept there is a
 * whole-call routing judgment, not a deliberate "I confirmed this number"
 * click, so the route must independently verify a corrected number is
 * actually on file before it clears the hold — refusing 409
 * CALLBACK_NUMBER_UNVERIFIED instead of trusting the verdict alone.
 */
describe('POST /admin/triage/:id/verdict on a callback_number_needed card', () => {
  test('Accept with a corrected customer phone clears the hold on every live visit', async () => {
    const { conn, tables } = fixture({
      customers: [{ id: CUSTOMER_ID, phone: '9415559999' }],
    });
    wireDb(db, { conn });
    await withServer(async (baseUrl) => {
      const res = await post(baseUrl, `/${CARD_ID}/verdict`, { verdict: 'accept' });
      expect(res.status).toBe(200);
    });
    expect(tables.triage_items[0].status).toBe('resolved');
    const held = tables.scheduled_services.find((s) => s.id === HELD_VISIT_ID);
    expect(held.call_sms_cleared_at).toEqual({ __raw: 'GREATEST(callback_number_hold_at, now())', bindings: undefined });
    const enRoute = tables.scheduled_services.find((s) => s.id === EN_ROUTE_VISIT_ID);
    expect(enRoute.call_sms_cleared_at).toEqual({ __raw: 'GREATEST(callback_number_hold_at, now())', bindings: undefined });
    // Round 7 P1 (supersedes round 6's "the verdict clears the number
    // too"): this verdict's prerequisite only proved the customer's phone
    // MOVED to a replacement — the OLD disclaimed number was never verified,
    // and the send predicate checks its row globally (duplicate customers,
    // leads, queued messages to that shared/office line). It stays held.
    expect(numberHold(tables).cleared_at).toBeNull();
    expect(numberHold(tables, 'hold-other').cleared_at).toBeNull();
  });

  test('round 7 P1: bulk verdict after a replacement keeps the OLD ANI blocked and says so; a later sender to that ANI is still refused', async () => {
    const { conn, tables } = fixture({
      customers: [{ id: CUSTOMER_ID, phone: '9415559999' }],
    });
    wireDb(db, { conn });
    await withServer(async (baseUrl) => {
      const res = await post(baseUrl, `/${CARD_ID}/verdict`, { verdict: 'accept' });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.callback_number).toMatchObject({
        verdict: 'replacement_number', disclaimed_number_hold: 'kept', number_holds_cleared: 0,
      });
      expect(body.callback_number.message).toMatch(/stays blocked/);
    });
    expect(tables.triage_items[0].status).toBe('resolved');
    const row = numberHold(tables);
    expect(row.cleared_at).toBeNull();
    expect(row.clear_reason == null).toBe(true);
    // The global send predicate, reading the same table: the old ANI (any
    // formatting) is still refused, the replacement is not held.
    const Holds = require('../services/disclaimed-number-holds');
    expect(await Holds.disclaimedNumberBlocksSend({ to: DISCLAIMED_ANI, conn })).toBe(true);
    expect(await Holds.disclaimedNumberBlocksSend({ to: '(941) 555-1234', conn })).toBe(true);
    expect(await Holds.disclaimedNumberBlocksSend({ to: '9415559999', conn })).toBe(false);
  });

  test('round 7 P1: single-card Resolve after the same replacement DOES clear the old ANI (explicit same-number verification)', async () => {
    const { conn, tables } = fixture({
      customers: [{ id: CUSTOMER_ID, phone: '9415559999' }],
    });
    wireDb(db, { conn });
    await withServer(async (baseUrl) => {
      const res = await put(baseUrl, `/${CARD_ID}/resolve`, { note: 'Confirmed the office line is fine too.' });
      expect(res.status).toBe(200);
    });
    expect(numberHold(tables).cleared_at).toBeInstanceOf(Date);
    expect(numberHold(tables).clear_reason).toBe('verified_same_number');
  });

  test('Accept with the customer phone still == the disclaimed ANI refuses 409 CALLBACK_NUMBER_UNVERIFIED — nothing resolves, nothing clears', async () => {
    // Default fixture: customers.phone === DISCLAIMED_ANI (no correction).
    const { conn, tables } = fixture();
    wireDb(db, { conn });
    await withServer(async (baseUrl) => {
      const res = await post(baseUrl, `/${CARD_ID}/verdict`, { verdict: 'accept' });
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.code).toBe('CALLBACK_NUMBER_UNVERIFIED');
    });
    // The whole verdict is refused, not just the clearing: the card stays
    // open for a retry once the number is actually fixed.
    expect(tables.triage_items[0].status).toBe('open');
    const held = tables.scheduled_services.find((s) => s.id === HELD_VISIT_ID);
    expect(held.call_sms_cleared_at).toBeNull();
    expect(numberHold(tables).cleared_at).toBeNull();
  });

  test('a differently-formatted but equal ANI (dashes, leading 1) still counts as unverified — digits compare, not string compare', async () => {
    const { conn, tables } = fixture({
      customers: [{ id: CUSTOMER_ID, phone: '1-941-555-1234' }],
    });
    wireDb(db, { conn });
    await withServer(async (baseUrl) => {
      const res = await post(baseUrl, `/${CARD_ID}/verdict`, { verdict: 'accept' });
      expect(res.status).toBe(409);
    });
    expect(tables.triage_items[0].status).toBe('open');
  });

  /**
   * Finding #3 (round 4 P1, PR #4807): an OUTBOUND auto-booking call has
   * from_phone as the Waves Twilio number, not the caller's disclaimed
   * number — the processor's resolveCallContactPhone uses to_phone for
   * outbound. Comparing the customer's on-file phone against a bare
   * from_phone made an unchanged phone look like a verified replacement.
   */
  const WAVES_NUMBER = '9412975749'; // TWILIO_NUMBERS.mainLine, an internal/owned number.
  const DISCLAIMED_DESTINATION = '9415557777'; // to_phone on the outbound leg — the disclaimed number.

  test('outbound call: customer phone unchanged from the DIALED (to_phone) number still refuses 409 — from_phone (Waves) is not the disclaimed number', async () => {
    const { conn, tables } = fixture({
      call_log: [{
        id: CALL_ID, review_status: 'open', customer_id: CUSTOMER_ID,
        direction: 'outbound-api', from_phone: WAVES_NUMBER, to_phone: DISCLAIMED_DESTINATION,
      }],
      customers: [{ id: CUSTOMER_ID, phone: DISCLAIMED_DESTINATION }],
    });
    wireDb(db, { conn });
    await withServer(async (baseUrl) => {
      const res = await post(baseUrl, `/${CARD_ID}/verdict`, { verdict: 'accept' });
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.code).toBe('CALLBACK_NUMBER_UNVERIFIED');
    });
    expect(tables.triage_items[0].status).toBe('open');
    const held = tables.scheduled_services.find((s) => s.id === HELD_VISIT_ID);
    expect(held.call_sms_cleared_at).toBeNull();
  });

  test('outbound call: a genuinely corrected phone (different from to_phone) clears the hold', async () => {
    const { conn, tables } = fixture({
      call_log: [{
        id: CALL_ID, review_status: 'open', customer_id: CUSTOMER_ID,
        direction: 'outbound-api', from_phone: WAVES_NUMBER, to_phone: DISCLAIMED_DESTINATION,
      }],
      customers: [{ id: CUSTOMER_ID, phone: '9415559999' }],
    });
    wireDb(db, { conn });
    await withServer(async (baseUrl) => {
      const res = await post(baseUrl, `/${CARD_ID}/verdict`, { verdict: 'accept' });
      expect(res.status).toBe(200);
    });
    expect(tables.triage_items[0].status).toBe('resolved');
    const held = tables.scheduled_services.find((s) => s.id === HELD_VISIT_ID);
    expect(held.call_sms_cleared_at).toEqual({ __raw: 'GREATEST(callback_number_hold_at, now())', bindings: undefined });
  });
});

/**
 * text_number_differs (owner ruling 2026-10-08): the no-text hold this call armed must not
 * outlive its card. Resolve AND Dismiss lift it through the same release path as the
 * callback_number_needed card; the access rule is that card's rule (tech-or-admin, no extra
 * role gate), and no new endpoint exists.
 */
describe('text_number_differs card: Resolve keeps the no-text hold, only "Line can get texts" releases it', () => {
  const base = { call_log_id: CALL_ID, status: 'open', updated_at: '2030-01-07T12:00:00.000Z', category: 'customer_followup', severity: 'advisory' };
  const textCard = (over = {}) => ({ id: CARD_ID, reason_code: 'text_number_differs', payload: { no_text_hold: true }, ...base, ...over });
  const cbCard = (over = {}) => ({ id: 'card-cb', reason_code: 'callback_number_needed', payload: {}, ...base, ...over });
  const visitCleared = (tables) => tables.scheduled_services.find((s) => s.id === HELD_VISIT_ID).call_sms_cleared_at;
  const CLEARED = { __raw: 'GREATEST(callback_number_hold_at, now())', bindings: undefined };
  const run = async (triage_items, action, id, body) => {
    const fx = fixture({ triage_items });
    wireDb(db, { conn: fx.conn });
    let json;
    await withServer(async (baseUrl) => {
      const res = await put(baseUrl, `/${id}/${action}`, { expected_updated_at: base.updated_at, ...body });
      expect(res.status).toBe(200);
      json = await res.json();
    });
    return { ...fx, json };
  };

  test('RESOLVE (phones updated): the number hold stays, the visits\' clearance lifts, no other call is touched', async () => {
    const { tables, json } = await run([textCard()], 'resolve', CARD_ID);
    expect(tables.triage_items[0].status).toBe('resolved');
    expect(json.callback_number).toMatchObject({ disclaimed_number_hold: 'kept', number_holds_cleared: 0 });
    expect(numberHold(tables).cleared_at).toBeNull();
    expect(visitCleared(tables)).toEqual(CLEARED);
    expect(tables.scheduled_services.find((s) => s.id === OTHER_CALL_VISIT_ID).call_sms_cleared_at).toBeNull();
  });

  test('DISMISS just closes the card: the hold and the visits are untouched', async () => {
    const { tables, json } = await run([textCard()], 'dismiss', CARD_ID);
    expect(tables.triage_items[0].status).toBe('dismissed');
    expect(json.callback_number).toBeUndefined();
    expect(numberHold(tables).cleared_at).toBeNull();
    expect(visitCleared(tables)).toBeNull();
  });

  test('"Line can get texts" (resolve + line_can_get_texts) closes the card and releases this call\'s hold, no other call\'s', async () => {
    const { tables, json } = await run([textCard()], 'resolve', CARD_ID, { line_can_get_texts: true });
    expect(tables.triage_items[0].status).toBe('resolved');
    expect(json.callback_number).toMatchObject({ disclaimed_number_hold: 'cleared', number_holds_cleared: 1 });
    expect(numberHold(tables).cleared_at).toBeInstanceOf(Date);
    expect(numberHold(tables).clear_reason).toBe('verified_same_number');
    expect(numberHold(tables, 'hold-other').cleared_at).toBeNull();
    expect(visitCleared(tables)).toEqual(CLEARED);
  });

  test('line_can_get_texts on any other card, or on a dismiss, does nothing', async () => {
    const other = await run([cbCard({ payload: {} })], 'resolve', 'card-cb', { line_can_get_texts: true });
    expect(other.tables.triage_items[0].status).toBe('resolved'); // its own Resolve (verified-same-number) as always
    const dismissed = await run([textCard()], 'dismiss', CARD_ID, { line_can_get_texts: true });
    expect(numberHold(dismissed.tables).cleared_at).toBeNull();
  });

  test('"Line can get texts" with a plain disclaimed callback card still open keeps the hold (that card\'s own Resolve decides)', async () => {
    const { tables } = await run([textCard(), cbCard({ payload: {} })], 'resolve', CARD_ID, { line_can_get_texts: true });
    expect(numberHold(tables).cleared_at).toBeNull();
  });

  test('"Line can get texts" keeps the hold while a DUAL-signal callback card (disclaimed AND cannot text) is open: it proves the line, not the owner', async () => {
    const { tables } = await run([textCard(), cbCard({ payload: { no_text_hold: true, ownership_disclaimed: true } })], 'resolve', CARD_ID, { line_can_get_texts: true });
    expect(numberHold(tables).cleared_at).toBeNull();
  });

  test('"Line can get texts" releases when the only other callback card is a pure no-text mark (no ownership disclaimer)', async () => {
    const { tables } = await run([textCard(), cbCard({ payload: { no_text_hold: true } })], 'resolve', CARD_ID, { line_can_get_texts: true });
    expect(numberHold(tables).cleared_at).not.toBeNull();
  });

  describe('closing callback_number_needed never clears a no-text hold (either order, any state of the text card)', () => {
    test.each(['open', 'in_progress', 'dismissed', 'resolved'])('callback card marked no_text_hold, text card %s', async (status) => {
      const { tables } = await run([cbCard({ payload: { no_text_hold: true } }), textCard({ id: 'card-text', status })], 'resolve', 'card-cb');
      expect(numberHold(tables).cleared_at).toBeNull();
      expect(visitCleared(tables)).toEqual(CLEARED);
    });

    test('callback card marked no_text_hold with NO text card on the call', async () => {
      const { tables } = await run([cbCard({ payload: { no_text_hold: true } })], 'resolve', 'card-cb');
      expect(numberHold(tables).cleared_at).toBeNull();
    });

    test('order 1: callback closed first, then the text card is Resolved: still held', async () => {
      const fx = fixture({ triage_items: [cbCard({ payload: { no_text_hold: true } }), textCard({ id: 'card-text' })] });
      wireDb(db, { conn: fx.conn });
      await withServer(async (baseUrl) => {
        expect((await put(baseUrl, '/card-cb/resolve')).status).toBe(200);
        expect((await put(baseUrl, '/card-text/resolve', { expected_updated_at: base.updated_at })).status).toBe(200);
      });
      expect(numberHold(fx.tables).cleared_at).toBeNull();
    });

    test('order 2: text card Resolved first, then the callback card: still held', async () => {
      const fx = fixture({ triage_items: [cbCard({ payload: { no_text_hold: true } }), textCard({ id: 'card-text' })] });
      wireDb(db, { conn: fx.conn });
      await withServer(async (baseUrl) => {
        expect((await put(baseUrl, '/card-text/resolve', { expected_updated_at: base.updated_at })).status).toBe(200);
        expect((await put(baseUrl, '/card-cb/resolve')).status).toBe(200);
      });
      expect(numberHold(fx.tables).cleared_at).toBeNull();
    });

    test('a plain disclaimed callback card (no marker) still clears as before', async () => {
      const { tables } = await run([cbCard({ payload: {} })], 'resolve', 'card-cb');
      expect(numberHold(tables).cleared_at).toBeInstanceOf(Date);
    });
  });

  test.each(['resolved', 'dismissed'])('"Line can get texts" still works on a card already %s (Resolve/Dismiss leave the hold in place): version-checked release', async (status) => {
    const fx = fixture({ triage_items: [textCard({ status })] });
    wireDb(db, { conn: fx.conn });
    await withServer(async (baseUrl) => {
      const stale = await put(baseUrl, `/${CARD_ID}/resolve`, { expected_updated_at: '2030-01-01T00:00:00.000Z', line_can_get_texts: true });
      expect(stale.status).toBe(409);
      expect(numberHold(fx.tables).cleared_at).toBeNull();
      const res = await put(baseUrl, `/${CARD_ID}/resolve`, { expected_updated_at: base.updated_at, line_can_get_texts: true });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.status).toBe(status);
      expect(body.callback_number).toMatchObject({ disclaimed_number_hold: 'cleared', number_holds_cleared: 1 });
    });
    expect(fx.tables.triage_items[0].status).toBe(status); // the card stays closed
    expect(numberHold(fx.tables).cleared_at).toBeInstanceOf(Date);
    expect(numberHold(fx.tables, 'hold-other').cleared_at).toBeNull();
  });

  test('a SUPERSEDED closed card cannot release: a reprocess filed a newer text_number_differs card (open or closed)', async () => {
    for (const newerStatus of ['open', 'dismissed']) {
      const fx = fixture({ triage_items: [
        textCard({ status: 'resolved', created_at: '2030-01-07T10:00:00.000Z' }),
        textCard({ id: 'card-newer', status: newerStatus, created_at: '2030-01-07T11:00:00.000Z' }),
      ] });
      wireDb(db, { conn: fx.conn });
      await withServer(async (baseUrl) => {
        const res = await put(baseUrl, `/${CARD_ID}/resolve`, { expected_updated_at: base.updated_at, line_can_get_texts: true });
        expect(res.status).toBe(409);
        expect((await res.json()).code).toBe('STALE_CARD_VERSION');
      });
      expect(numberHold(fx.tables).cleared_at).toBeNull();
    }
  });

  test('a closed card without line_can_get_texts, or any closed non-text card, is still refused as already actioned', async () => {
    const fx = fixture({ triage_items: [textCard({ status: 'resolved' }), cbCard({ status: 'resolved' })] });
    wireDb(db, { conn: fx.conn });
    await withServer(async (baseUrl) => {
      expect((await put(baseUrl, `/${CARD_ID}/resolve`, { expected_updated_at: base.updated_at })).status).toBe(409);
      expect((await put(baseUrl, '/card-cb/resolve', { line_can_get_texts: true })).status).toBe(409);
      expect((await put(baseUrl, `/${CARD_ID}/dismiss`, { expected_updated_at: base.updated_at, line_can_get_texts: true })).status).toBe(409);
    });
    expect(numberHold(fx.tables).cleared_at).toBeNull();
  });

  test('closed-card release still defers to a plain disclaimed callback card that is open', async () => {
    const fx = fixture({ triage_items: [textCard({ status: 'dismissed' }), cbCard({ payload: {} })] });
    wireDb(db, { conn: fx.conn });
    await withServer(async (baseUrl) => {
      expect((await put(baseUrl, `/${CARD_ID}/resolve`, { expected_updated_at: base.updated_at, line_can_get_texts: true })).status).toBe(200);
    });
    expect(numberHold(fx.tables).cleared_at).toBeNull();
  });

  test('a DISMISSED ownership card still blocks "Line can get texts": Dismiss verified nothing (codex r12 security P2)', async () => {
    const fx = fixture({ triage_items: [textCard(), cbCard({ status: 'dismissed', payload: {} })] });
    wireDb(db, { conn: fx.conn });
    await withServer(async (baseUrl) => {
      const res = await put(baseUrl, `/${CARD_ID}/resolve`, { expected_updated_at: base.updated_at, line_can_get_texts: true });
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.callback_number).toMatchObject({ disclaimed_number_hold: 'kept', release: 'deferred' });
    });
    expect(numberHold(fx.tables).cleared_at).toBeNull();
  });

  test('a RESOLVED ownership card (number verified) does not block the release', async () => {
    const fx = fixture({ triage_items: [textCard(), cbCard({ status: 'resolved', payload: {} })] });
    wireDb(db, { conn: fx.conn });
    await withServer(async (baseUrl) => {
      const res = await put(baseUrl, `/${CARD_ID}/resolve`, { expected_updated_at: base.updated_at, line_can_get_texts: true });
      expect(res.status).toBe(200);
      expect((await res.json()).callback_number).toMatchObject({ disclaimed_number_hold: 'cleared' });
    });
    expect(numberHold(fx.tables).cleared_at).not.toBeNull();
  });

  test('the card is version-bound: a stale expected_updated_at is refused and nothing changes', async () => {
    const fx = fixture({ triage_items: [textCard()] });
    wireDb(db, { conn: fx.conn });
    await withServer(async (baseUrl) => {
      const stale = await put(baseUrl, `/${CARD_ID}/resolve`, { expected_updated_at: '2030-01-01T00:00:00.000Z', line_can_get_texts: true });
      expect(stale.status).toBe(409);
      expect((await stale.json()).code).toBe('STALE_CARD_VERSION');
      const missing = await put(baseUrl, `/${CARD_ID}/dismiss`);
      expect(missing.status).toBe(409);
    });
    expect(fx.tables.triage_items[0].status).toBe('open');
    expect(numberHold(fx.tables).cleared_at).toBeNull();
  });

  test('/verdict is refused on it; a call verdict on a sibling does not sweep it or touch the hold', async () => {
    const fx = fixture({ triage_items: [textCard(), { id: 'card-sib', call_log_id: CALL_ID, reason_code: 'missing_last_name', status: 'open', updated_at: base.updated_at, category: 'name_review', severity: 'advisory', payload: {} }] });
    wireDb(db, { conn: fx.conn });
    await withServer(async (baseUrl) => {
      expect((await post(baseUrl, `/${CARD_ID}/verdict`, { verdict: 'accept' })).status).toBe(400);
      await post(baseUrl, '/card-sib/verdict', { verdict: 'accept' });
    });
    expect(fx.tables.triage_items.find((r) => r.id === CARD_ID).status).toBe('open');
    expect(numberHold(fx.tables).cleared_at).toBeNull();
  });

  test('releasing a NAMED line (the held-lines panel) is admin only: a technician gets 403 and nothing changes', async () => {
    mockRole = 'technician';
    const fx = fixture({ triage_items: [textCard()] });
    wireDb(db, { conn: fx.conn });
    await withServer(async (baseUrl) => {
      const res = await put(baseUrl, `/${CARD_ID}/resolve`, { expected_updated_at: base.updated_at, line_can_get_texts: true, line_e164: '+19415551234' });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Admin access required' });
    });
    expect(fx.tables.triage_items.find((r) => r.id === CARD_ID).status).toBe('open');
    expect(numberHold(fx.tables).cleared_at).toBeNull();
  });

  test('technician is also refused (403) on inbox-card no-text release (triage router is admin-only)', async () => {
    mockRole = 'technician';
    const fx = fixture({ triage_items: [textCard()] });
    wireDb(db, { conn: fx.conn });
    await withServer(async (baseUrl) => {
      const res = await put(baseUrl, `/${CARD_ID}/resolve`, { expected_updated_at: base.updated_at, line_can_get_texts: true });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Admin access required' });
    });
    expect(fx.tables.triage_items.find((r) => r.id === CARD_ID).status).toBe('open');
    expect(numberHold(fx.tables).cleared_at).toBeNull();
  });

  // Lock order for a "Line can get texts" release (#6112 r15 follow-up): per-call triage lock, then the
  // phone-wide advisory lock, then the first hold row write. Two staff releasing one shared line from
  // cards on different calls then queue on the phone lock instead of crossing row locks.
  describe('phone-wide lock before any hold row is touched', () => {
    const LOCK_SQL = 'SELECT pg_advisory_xact_lock(hashtext(?))';
    const { lockTriageCall } = require('../utils/triage-locks');

    // Same fake db, with every lock and every hold-row write appended to one event list.
    function loggedDb(triage_items) {
      const fx = fixture({ triage_items });
      const events = [];
      lockTriageCall.mockImplementation(async (_trx, callId) => { events.push(`triage-lock:${callId}`); });
      const inner = fx.conn;
      const conn = (table) => {
        const b = inner(table);
        if (table === 'disclaimed_number_holds') {
          const update = b.update;
          b.update = async (...a) => { events.push('hold-update'); return update(...a); };
        }
        return b;
      };
      conn.transaction = async (fn) => fn(conn);
      conn.schema = inner.schema;
      conn.raw = (sql, bindings) => {
        if (sql === LOCK_SQL) events.push(`phone-lock:${bindings[0]}`);
        else if (/UPDATE disclaimed_number_holds/.test(sql)) events.push('hold-update');
        return inner.raw(sql, bindings);
      };
      wireDb(db, { conn });
      return { ...fx, events };
    }
    const base2 = { call_log_id: CALL_ID, status: 'open', updated_at: '2030-01-07T12:00:00.000Z', category: 'customer_followup', severity: 'advisory' };
    const textCard2 = (over = {}) => ({ id: CARD_ID, reason_code: 'text_number_differs', payload: { no_text_hold: true }, ...base2, ...over });
    afterEach(() => lockTriageCall.mockImplementation(async () => {}));

    test.each([['open card', 'open'], ['closed card', 'resolved']])('release from an %s: triage lock, then the phone lock, then the first hold write', async (_n, status) => {
      const fx = loggedDb([textCard2({ status })]);
      await withServer(async (baseUrl) => {
        const res = await put(baseUrl, `/${CARD_ID}/resolve`, { expected_updated_at: base2.updated_at, line_can_get_texts: true });
        expect(res.status).toBe(200);
      });
      const firstHoldWrite = fx.events.findIndex((e) => e === 'hold-update');
      const phoneLock = fx.events.findIndex((e) => e.startsWith('phone-lock:'));
      expect(phoneLock).toBeGreaterThan(-1);
      expect(firstHoldWrite).toBeGreaterThan(phoneLock);
      expect(fx.events.indexOf(`triage-lock:${CALL_ID}`)).toBeLessThan(phoneLock);
      expect(fx.events[phoneLock]).toBe('phone-lock:no_text_line:+19415551234');
      expect(numberHold(fx.tables).cleared_at).toBeInstanceOf(Date);
    });

    test('a release that is deferred (open "not my number" card) takes no phone lock and touches no hold row', async () => {
      const fx = loggedDb([textCard2(), { id: 'card-cb', reason_code: 'callback_number_needed', payload: {}, ...base2 }]);
      await withServer(async (baseUrl) => {
        expect((await put(baseUrl, `/${CARD_ID}/resolve`, { expected_updated_at: base2.updated_at, line_can_get_texts: true })).status).toBe(200);
      });
      expect(fx.events.filter((e) => e.startsWith('phone-lock:') || e === 'hold-update')).toEqual([]);
      expect(numberHold(fx.tables).cleared_at).toBeNull();
    });

    test('Resolve without line_can_get_texts never takes the phone lock', async () => {
      const fx = loggedDb([textCard2()]);
      await withServer(async (baseUrl) => {
        expect((await put(baseUrl, `/${CARD_ID}/resolve`, { expected_updated_at: base2.updated_at })).status).toBe(200);
      });
      expect(fx.events.filter((e) => e.startsWith('phone-lock:'))).toEqual([]);
    });
  });
});

// A call can hold several lines (#6292 codex r1 P1). The held-lines panel names the line it releases; the
// inbox card names none and releases every line the call holds.
describe('line_e164: release the selected line, across calls', () => {
  const X = '+19415551234';
  const Y = '+19415557777';
  const base = { status: 'resolved', updated_at: '2030-01-07T12:00:00.000Z', category: 'customer_followup', severity: 'advisory' };
  const text = (id, callId, over = {}) => ({ id, call_log_id: callId, reason_code: 'text_number_differs', payload: { no_text_hold: true }, ...base, ...over });
  const hold = (id, phone, callId, heldAt) => ({ id, phone_e164: phone, source_call_log_id: callId, customer_id: null, held_at: heldAt, cleared_at: null });

  // call-1 holds X (older) and Y (newer); call-2 holds X; call-3 holds Y. Each call has its release card.
  function multiLine(over = {}) {
    const fx = fixture({
      triage_items: [text(CARD_ID, CALL_ID), text('card-2', 'call-2'), text('card-3', 'call-3')],
      disclaimed_number_holds: [
        hold('c1x', X, CALL_ID, '2030-01-01T10:00:00Z'), hold('c1y', Y, CALL_ID, '2030-01-02T10:00:00Z'),
        hold('c2x', X, 'call-2', '2030-01-03T10:00:00Z'), hold('c3y', Y, 'call-3', '2030-01-04T10:00:00Z'),
      ],
      ...over,
    });
    const inner = fx.conn;
    const events = [];
    const conn = (table) => inner(table);
    conn.transaction = async (fn) => fn(conn);
    conn.schema = inner.schema;
    // clearNoTextHoldsForPhone is one raw UPDATE; the fake db needs to apply it to the in-memory rows.
    conn.raw = (sql, bindings) => {
      if (sql === 'SELECT pg_advisory_xact_lock(hashtext(?))') { events.push(`lock:${bindings[0]}`); return {}; }
      if (/SELECT DISTINCT h\.phone_e164/.test(sql)) {
        // linesBlockedByOwnershipCard: ANY active hold on the line whose call has an unresolved ownership card
        const cards = fx.tables.triage_items;
        const rows = fx.tables.disclaimed_number_holds.filter((h) => bindings.includes(h.phone_e164) && h.cleared_at == null
          && cards.some((d) => d.call_log_id === h.source_call_log_id && d.reason_code === 'callback_number_needed' && d.status !== 'resolved'
            && (d.payload?.no_text_hold !== true || d.payload?.ownership_disclaimed === true)));
        return { rows: [...new Set(rows.map((h) => h.phone_e164))].map((phone_e164) => ({ phone_e164 })) };
      }
      if (/UPDATE disclaimed_number_holds/.test(sql)) {
        const [, , key, except] = bindings;
        const hit = fx.tables.disclaimed_number_holds.filter((h) => h.phone_e164 === key && h.cleared_at == null && h.source_call_log_id !== except
          && fx.tables.triage_items.some((t) => t.call_log_id === h.source_call_log_id && t.reason_code === 'text_number_differs'));
        hit.forEach((h) => { h.cleared_at = new Date(); events.push(`clear:${h.id}`); });
        return { rows: hit.map((h) => ({ source_call_log_id: h.source_call_log_id })) };
      }
      return inner.raw(sql, bindings);
    };
    wireDb(db, { conn });
    return { ...fx, events };
  }
  const active = (tables) => tables.disclaimed_number_holds.filter((h) => h.cleared_at == null).map((h) => h.id).sort();
  const release = async (body, id = CARD_ID) => {
    let out;
    await withServer(async (baseUrl) => {
      const res = await put(baseUrl, `/${id}/resolve`, { expected_updated_at: base.updated_at, line_can_get_texts: true, ...body });
      out = { status: res.status, json: await res.json() };
    });
    return out;
  };

  test('selecting the OLDER line X clears X on this call and on the other call, and leaves Y alone everywhere', async () => {
    const fx = multiLine();
    const out = await release({ line_e164: X });
    expect(out.status).toBe(200);
    expect(out.json.callback_number).toMatchObject({ disclaimed_number_hold: 'cleared', lines_released: [X] });
    expect(active(fx.tables)).toEqual(['c1y', 'c3y']); // Y on call-1 and call-3 untouched
    expect(fx.events.filter((e) => e.startsWith('lock:'))).toEqual([`lock:no_text_line:${X}`]);
  });

  test('a differently formatted line number selects the same line', async () => {
    const fx = multiLine();
    expect((await release({ line_e164: '(941) 555-7777' })).status).toBe(200);
    expect(active(fx.tables)).toEqual(['c1x', 'c2x']);
  });

  test('a line this call does not actively hold is a 409 NO_TEXT_LINE_NOT_HELD and clears nothing (closed card)', async () => {
    const fx = multiLine();
    const out = await release({ line_e164: '+19415550000' });
    expect(out.status).toBe(409);
    expect(out.json.code).toBe('NO_TEXT_LINE_NOT_HELD');
    expect(active(fx.tables)).toEqual(['c1x', 'c1y', 'c2x', 'c3y']);
    expect(fx.events).toEqual([]);
    expect((await release({ line_e164: 'not a number' })).status).toBe(409);
  });

  test('a line this call held and that was released meanwhile is already released: 200, no lock, no propagation, the card resolves (r10)', async () => {
    const fx = multiLine({ triage_items: [text(CARD_ID, CALL_ID, { status: 'open' }), text('card-2', 'call-2'), text('card-3', 'call-3')] });
    fx.tables.disclaimed_number_holds.find((h) => h.id === 'c1x').cleared_at = new Date(); // another call's release cleared it
    const before = active(fx.tables);
    const out = await release({ line_e164: X });
    expect(out.status).toBe(200);
    expect(out.json.callback_number).toMatchObject({ release: 'ok', lines_released: [], already_released: [X] });
    expect(fx.events.filter((e) => e.startsWith('lock:') || e.startsWith('clear:'))).toEqual([]);
    expect(active(fx.tables)).toEqual(before); // nothing else cleared
    expect(fx.tables.triage_items.find((r) => r.id === CARD_ID).status).toBe('resolved');
  });

  test('an open card with a line this call does not hold is refused the same way', async () => {
    const fx = multiLine({ triage_items: [text(CARD_ID, CALL_ID, { status: 'open' }), text('card-2', 'call-2'), text('card-3', 'call-3')] });
    const out = await release({ line_e164: '+19415550000' });
    expect(out.status).toBe(409);
    expect(out.json.code).toBe('NO_TEXT_LINE_NOT_HELD');
    expect(active(fx.tables)).toEqual(['c1x', 'c1y', 'c2x', 'c3y']);
  });

  test('the inbox card skips a line this call already released: a fresh hold another call placed on it stays (codex r2 P1)', async () => {
    const fx = multiLine();
    // X was released from the panel on call-1 (its row is cleared); call-2 re-held X since; call-1 still holds Y.
    fx.tables.disclaimed_number_holds.find((h) => h.id === 'c1x').cleared_at = new Date();
    const out = await release({});
    expect(out.status).toBe(200);
    expect(out.json.callback_number).toMatchObject({ disclaimed_number_hold: 'cleared', lines_released: [Y] });
    expect(active(fx.tables)).toEqual(['c2x']); // Y cleared on call-1 and call-3; the fresh X hold stays
    expect(fx.events.filter((e) => e.startsWith('lock:'))).toEqual([`lock:no_text_line:${Y}`]);
  });

  test('when the call holds no active line the card still resolves, nothing is locked or propagated', async () => {
    const fx = multiLine();
    for (const id of ['c1x', 'c1y']) fx.tables.disclaimed_number_holds.find((h) => h.id === id).cleared_at = new Date();
    const out = await release({});
    expect(out.status).toBe(200);
    expect(out.json.callback_number.lines_released).toEqual([]);
    expect(fx.events).toEqual([]);
    expect(active(fx.tables)).toEqual(['c2x', 'c3y']);
  });

  test('releasing X keeps the clearance off a visit whose customer phone is the still-held line Y (codex r3 P1)', async () => {
    const stamp = new Date('2030-01-07T10:00:00Z');
    const visit = (id, customer_id) => ({ id, source_call_log_id: CALL_ID, customer_id, status: 'confirmed', callback_number_hold_at: stamp, call_sms_cleared_at: null });
    const fx = multiLine({
      customers: [{ id: 'cust-x', phone: '9415551234' }, { id: 'cust-y', phone: '(941) 555-7777' }, { id: 'cust-none', phone: null }],
      scheduled_services: [visit('svc-x', 'cust-x'), visit('svc-y', 'cust-y'), visit('svc-none', 'cust-none')],
    });
    const cleared = (id) => fx.tables.scheduled_services.find((v) => v.id === id).call_sms_cleared_at;
    expect((await release({ line_e164: X })).status).toBe(200);
    expect(cleared('svc-x')).not.toBeNull();
    expect(cleared('svc-none')).not.toBeNull();
    expect(cleared('svc-y')).toBeNull(); // Y is still held on this call
    // releasing Y afterwards (nothing else held on the call) clears the last visit too
    expect((await release({ line_e164: Y })).status).toBe(200);
    expect(cleared('svc-y')).not.toBeNull();
  });

  test('the inbox card (every active line) clears every visit, as before', async () => {
    const stamp = new Date('2030-01-07T10:00:00Z');
    const fx = multiLine({
      customers: [{ id: 'cust-y', phone: Y }],
      scheduled_services: [{ id: 'svc-y', source_call_log_id: CALL_ID, customer_id: 'cust-y', status: 'confirmed', callback_number_hold_at: stamp, call_sms_cleared_at: null }],
    });
    expect((await release({})).status).toBe(200);
    expect(fx.tables.scheduled_services[0].call_sms_cleared_at).not.toBeNull();
  });

  describe('another call on the same line with an open "not my number" card (codex r3 P1)', () => {
    const ownershipCard = { id: 'card-own', call_log_id: 'call-2', reason_code: 'callback_number_needed', payload: {}, ...base, status: 'open' };
    const withBlock = () => multiLine({ triage_items: [text(CARD_ID, CALL_ID), text('card-2', 'call-2'), text('card-3', 'call-3'), ownershipCard] });

    test.each([['closed', 'resolved'], ['open', 'open']])('releasing the line defers: nothing on it is cleared on any call, and the reply says so (%s card)', async (_n, status) => {
      const fx = multiLine({ triage_items: [text(CARD_ID, CALL_ID, { status }), text('card-2', 'call-2'), text('card-3', 'call-3'), ownershipCard] });
      const out = await release({ line_e164: X });
      expect(out.status).toBe(200);
      expect(out.json.callback_number).toMatchObject({ release: 'deferred', disclaimed_number_hold: 'kept', lines_released: [], lines_blocked: [X] });
      expect(out.json.callback_number.message).toMatch(/another call on this line has an open "not my number" card/);
      expect(active(fx.tables)).toEqual(['c1x', 'c1y', 'c2x', 'c3y']);
    });

    test('the inbox card releases the unblocked line and defers the blocked one', async () => {
      const fx = withBlock();
      const out = await release({});
      expect(out.json.callback_number).toMatchObject({ release: 'deferred', lines_released: [Y], lines_blocked: [X] });
      expect(active(fx.tables)).toEqual(['c1x', 'c2x']); // Y cleared on call-1 and call-3; X kept everywhere
    });

    test('a call that only disclaimed the same number (ownership hold, no text card) still blocks the line', async () => {
      const fx = multiLine({
        triage_items: [text(CARD_ID, CALL_ID), { id: 'card-b', call_log_id: 'call-b', reason_code: 'callback_number_needed', payload: {}, ...base, status: 'open' }],
        disclaimed_number_holds: [hold('c1x', X, CALL_ID, '2030-01-01T10:00:00Z'), hold('cbx', X, 'call-b', '2030-01-03T10:00:00Z')],
      });
      const out = await release({ line_e164: X });
      expect(out.json.callback_number).toMatchObject({ release: 'deferred', lines_blocked: [X], lines_released: [] });
      expect(active(fx.tables)).toEqual(['c1x', 'cbx']); // nothing cleared, B's hold untouched
    });

    test('once that ownership card is resolved the line releases normally', async () => {
      const fx = multiLine({ triage_items: [text(CARD_ID, CALL_ID), text('card-2', 'call-2'), text('card-3', 'call-3'), { ...ownershipCard, status: 'resolved' }] });
      const out = await release({ line_e164: X });
      expect(out.json.callback_number.release).toBeUndefined();
      expect(active(fx.tables)).toEqual(['c1y', 'c3y']);
    });
  });

  describe('the supersession check is per line and per binding (codex r4/r5)', () => {
    const bound = (id, lines, createdAt, over = {}) => text(id, CALL_ID, {
      payload: { no_text_hold: true, hold_bindings: lines.map((l) => ({ line_e164: l, held_at: l === X ? '2030-01-01T10:00:00Z' : '2030-01-02T10:00:00Z' })) },
      created_at: createdAt, ...over,
    });
    const others = [text('card-2', 'call-2'), text('card-3', 'call-3')];

    test('an older closed card bound to X still releases X when a newer card is bound only to Y', async () => {
      const fx = multiLine({ triage_items: [bound('card-x', [X], '2030-01-01T10:00:00Z'), bound('card-y', [Y], '2030-01-05T10:00:00Z'), ...others] });
      const out = await release({ line_e164: X }, 'card-x');
      expect(out.status).toBe(200);
      expect(active(fx.tables)).toEqual(['c1y', 'c3y']);
    });

    test('the inbox path from the older X card releases the call\'s bound lines when nothing newer is bound to X', async () => {
      const fx = multiLine({ triage_items: [bound('card-x', [X], '2030-01-01T10:00:00Z'), bound('card-y', [Y], '2030-01-05T10:00:00Z'), ...others] });
      expect((await release({}, 'card-x')).status).toBe(200);
      expect(active(fx.tables)).toEqual([]);
    });

    test('a newer card bound to the SAME line supersedes the older one (409 stale); a card cannot release a line it is not the newest for', async () => {
      const fx = multiLine({ triage_items: [bound('card-x1', [X], '2030-01-01T10:00:00Z'), bound('card-x2', [X, Y], '2030-01-05T10:00:00Z'), ...others] });
      expect((await release({ line_e164: X }, 'card-x1')).status).toBe(409); // card-x2 is bound to X and newer
      expect((await release({}, 'card-x1')).status).toBe(409);
      expect((await release({ line_e164: Y }, 'card-x2')).status).toBe(200); // card-x2 is the newest bound to Y
      expect(active(fx.tables)).toEqual(['c1x', 'c2x']);
    });

    test('a card bound to no active hold of the call (an old arming) releases nothing: 409 while another card is bound', async () => {
      const staleBinding = [{ line_e164: X, held_at: '2029-12-01T10:00:00Z' }];
      const fx = multiLine({ triage_items: [text('card-old', CALL_ID, { payload: { no_text_hold: true, hold_bindings: staleBinding }, created_at: '2029-12-01T10:00:00Z' }), bound('card-new', [X, Y], '2030-01-05T10:00:00Z'), ...others] });
      expect((await release({}, 'card-old')).status).toBe(409);
      expect(active(fx.tables)).toEqual(['c1x', 'c1y', 'c2x', 'c3y']);
    });

    test('an ownership-only hold of the call (no card bound to it) is not this card\'s to release', async () => {
      const fx = multiLine({ triage_items: [bound('card-x', [X], '2030-01-01T10:00:00Z'), ...others] });
      const out = await release({ line_e164: Y }, 'card-x'); // Y is held but no text card is bound to it
      expect(out.status).toBe(409);
      expect(out.json.code).toBe('NO_TEXT_LINE_NOT_HELD');
      expect((await release({}, 'card-x')).status).toBe(200); // the inbox path releases only X
      expect(active(fx.tables)).toEqual(['c1y', 'c3y']);
    });
  });

  test.each([['closed', 'resolved'], ['open', 'open']])('the inbox card (no line_e164) on a two-line call releases BOTH lines on every call, each under its own lock, sorted (%s card)', async (_n, status) => {
    const fx = multiLine({ triage_items: [text(CARD_ID, CALL_ID, { status }), text('card-2', 'call-2'), text('card-3', 'call-3')] });
    const out = await release({});
    expect(out.status).toBe(200);
    expect(out.json.callback_number).toMatchObject({ disclaimed_number_hold: 'cleared', lines_released: [X, Y] });
    expect(active(fx.tables)).toEqual([]);
    expect(fx.events.filter((e) => e.startsWith('lock:'))).toEqual([`lock:no_text_line:${X}`, `lock:no_text_line:${Y}`]);
    // both locks are taken before the first propagation write
    expect(fx.events.findIndex((e) => e.startsWith('clear:'))).toBeGreaterThan(fx.events.lastIndexOf(`lock:no_text_line:${Y}`));
  });
});

describe('GET /admin/triage/held-lines', () => {
  const row = { hold_id: 'h1', phone_e164: '+19415551234', held_at: '2030-01-01T10:00:00.000Z', source_call_log_id: CALL_ID, card_id: CARD_ID, card_status: 'resolved', card_updated_at: '2030-01-02T10:00:00.000Z', blocked_by_ownership_card: false };

  test('lists one row per LINE (newest hold) with its bound card, the line\'s blocked flag and the cap after grouping; admin only', async () => {
    mockRole = 'admin';
    const fx = fixture();
    wireDb(db, { conn: fx.conn });
    db.raw = jest.fn(async () => ({ rows: [row] }));
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/triage/held-lines`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ lines: [row] });
    });
    const sql = db.raw.mock.calls[0][0];
    const Holds = require('../services/disclaimed-number-holds');
    expect(sql).toContain('h.cleared_at IS NULL');
    expect(sql).toContain('ORDER BY t.created_at DESC LIMIT 1'); // the newest card bound to the hold
    expect(sql).toContain(Holds.NO_TEXT_CARD_FOR_HOLD_SQL); // bound to this line and this arming
    // one representative per line, THEN the cap: a busy line cannot hide the others
    expect(sql).toContain('SELECT DISTINCT ON (h.phone_e164)');
    expect(sql).toContain('ORDER BY h.phone_e164, h.held_at DESC) lines');
    expect(sql.indexOf('DISTINCT ON')).toBeLessThan(sql.lastIndexOf('LIMIT 500'));
    expect(sql.match(/LIMIT 500/g)).toHaveLength(1);
    expect(sql).toContain('COUNT(*) OVER (PARTITION BY h.phone_e164)');
    expect(sql).toContain('MIN(h.held_at) OVER (PARTITION BY h.phone_e164) AS line_since');
    expect(sql).toContain('ORDER BY held_at DESC');
    // the blocked flag is the LINE's: every active hold on the line, the same predicate as the release check
    expect(sql).toContain(Holds.lineOwnershipBlockSql('h.phone_e164'));
    expect(sql).not.toContain('__BLOCK__');
    expect(sql).not.toContain('__CARD__');
  });

  test('a technician gets 403 and the query never runs (it lists up to 500 held numbers with names)', async () => {
    mockRole = 'technician';
    const fx = fixture();
    wireDb(db, { conn: fx.conn });
    db.raw = jest.fn(async () => ({ rows: [row] }));
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/triage/held-lines`);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Admin access required' });
    });
    expect(db.raw).not.toHaveBeenCalled();
  });

  test('a read error is a 500 with a fixed message (no query text)', async () => {
    const fx = fixture();
    wireDb(db, { conn: fx.conn });
    db.raw = jest.fn(async () => { throw new Error('select secret from x'); });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/triage/held-lines`);
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: 'Failed to load held lines' });
    });
  });
});
