// Delegating db mock — staging tests install a per-test stub; the pure
// builder tests never touch it.
let mockDbStub = null;
jest.mock('../models/db', () => {
  const proxy = (...args) => mockDbStub(...args);
  proxy.fn = { now: () => 'NOW' };
  proxy.schema = { hasTable: async () => true };
  proxy.transaction = async (fn) => fn(proxy);
  return proxy;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const {
  buildCustomerFieldCandidates,
  stageCustomerFieldCandidates,
  expireStaleCandidates,
  __resetForTests,
} = require('../services/call-field-candidates');

function validV2Extraction(overrides = {}) {
  const base = {
    meta: {
      schema_version: '1.0.0',
      is_voicemail: false,
      is_spam: false,
    },
    caller: {
      name_full: 'Maria Rodriguez',
      first_name: 'Maria',
      last_name: 'Rodriguez',
      phone_e164: '+19415551234',
      email: null,
    },
    property: {
      service_address: {
        street_line_1: '8224 Abalone Loop',
        city: 'Parrish',
        state: 'FL',
        postal_code: '34219',
      },
    },
    service_request: {
      primary_service_category: 'pest_general',
    },
    evidence: [
      {
        field_path: '/caller/name_full',
        quote: 'My name is Maria Rodriguez.',
        speaker: 'caller',
      },
      {
        field_path: '/property/service_address',
        quote: "I'm at 8224 Abalone Loop in Parrish.",
        speaker: 'caller',
      },
      {
        field_path: '/service_request/primary_service_category',
        quote: 'I need pest control for roaches.',
        speaker: 'caller',
      },
    ],
    confidence: {
      caller_identity: 0.9,
      service_address: 0.95,
      primary_service_category: 0.94,
    },
  };

  return merge(base, overrides);
}

function merge(target, source) {
  const out = Array.isArray(target) ? [...target] : { ...target };
  for (const [key, value] of Object.entries(source || {})) {
    if (
      value
      && typeof value === 'object'
      && !Array.isArray(value)
      && target[key]
      && typeof target[key] === 'object'
      && !Array.isArray(target[key])
    ) {
      out[key] = merge(target[key], value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

// Minimal chainable stub over an in-memory candidates table.
function installDbStub(rows = [], { callLog = [] } = {}) {
  const tables = {
    customer_field_candidates: rows.map((r) => ({ ...r })),
    call_log: callLog.map((r) => ({ ...r })),
  };
  let nextId = 100;
  mockDbStub = (table) => {
    const data = tables[table];
    if (!data) throw new Error(`unexpected table ${table}`);
    const preds = [];
    const chain = {
      where(a, b, c) {
        if (typeof a === 'function') {
          const orPreds = [];
          a.call({
            whereNull(col) { orPreds.push((r) => r[col] == null); return this; },
            orWhere(col, op, val) { if (op === '<') orPreds.push((r) => r[col] != null && r[col] < val); return this; },
          });
          preds.push((r) => orPreds.some((p) => p(r)));
        } else if (typeof a === 'object') {
          for (const [k, v] of Object.entries(a)) preds.push((r) => r[k] === v);
        } else if (b === '<') {
          preds.push((r) => r[a] < c);
        } else {
          preds.push((r) => r[a] === b);
        }
        return chain;
      },
      whereNot(col, val) {
        preds.push((r) => r[col] !== val);
        return chain;
      },
      forUpdate() { return chain; },
      first(...cols) {
        const row = data.find((r) => preds.every((p) => p(r)));
        if (!row) return Promise.resolve(undefined);
        return Promise.resolve(Object.fromEntries(cols.map((c) => [c, row[c]])));
      },
      update(vals) {
        const matched = data.filter((r) => preds.every((p) => p(r)));
        for (const r of matched) Object.assign(r, vals);
        return Promise.resolve(matched.length);
      },
      insert(row) {
        const stored = { id: `cand-${++nextId}`, ...row };
        data.push(stored);
        const result = Promise.resolve([{ id: stored.id }]);
        result.returning = () => Promise.resolve([{ id: stored.id }]);
        return result;
      },
    };
    return chain;
  };
  return tables.customer_field_candidates;
}

describe('call field candidates', () => {
  test('builds v2 candidates with evidence, confidence, and mapped service values', () => {
    const rows = buildCustomerFieldCandidates({
      callId: '11111111-1111-4111-8111-111111111111',
      customerId: '22222222-2222-4222-8222-222222222222',
      extraction: { first_name: 'Legacy' },
      v2Extraction: validV2Extraction(),
    });

    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        field_name: 'first_name',
        final_recommended_value: 'Maria',
        evidence_quote: 'My name is Maria Rodriguez.',
        source: 'gemini_v2',
        confidence: 0.9,
      }),
      expect.objectContaining({
        field_name: 'address_line1',
        final_recommended_value: '8224 Abalone Loop',
        evidence_quote: "I'm at 8224 Abalone Loop in Parrish.",
        source: 'gemini_v2',
        confidence: 0.95,
      }),
      expect.objectContaining({
        field_name: 'matched_service',
        final_recommended_value: 'General Pest Control',
        evidence_quote: 'I need pest control for roaches.',
        source: 'gemini_v2',
        confidence: 0.94,
      }),
    ]));
  });

  test('falls back to legacy extraction when v2 is unavailable', () => {
    const rows = buildCustomerFieldCandidates({
      callId: '11111111-1111-4111-8111-111111111111',
      extraction: {
        first_name: 'Ada',
        phone: '+19415550000',
        matched_service: 'General Pest Control',
      },
    });

    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        field_name: 'first_name',
        final_recommended_value: 'Ada',
        evidence_quote: null,
        source: 'legacy_gemini',
        confidence: null,
      }),
      expect.objectContaining({
        field_name: 'matched_service',
        final_recommended_value: 'General Pest Control',
        source: 'legacy_gemini',
      }),
    ]));
  });
});

describe('staging dedupe linkage (codex #3413 r17)', () => {
  const CALL_ID = '11111111-1111-4111-8111-111111111111';
  const CUSTOMER_ID = '22222222-2222-4222-8222-222222222222';
  const OTHER_CUSTOMER_ID = '33333333-3333-4333-8333-333333333333';

  const existingRow = (over = {}) => ({
    id: 'cand-1',
    call_log_id: CALL_ID,
    customer_id: null,
    field_name: 'last_name',
    final_recommended_value: 'Rodriguez',
    source: 'gemini_v2',
    status: 'pending',
    ...over,
  });

  const stageArgs = () => ({
    callId: CALL_ID,
    customerId: CUSTOMER_ID,
    extraction: {},
    v2Extraction: validV2Extraction({
      caller: { name_full: null, first_name: null, email: null, phone_e164: null },
      property: { service_address: null },
      service_request: { primary_service_category: null },
      confidence: {},
    }),
  });

  beforeEach(() => { __resetForTests(); });
  afterEach(() => { mockDbStub = null; });

  test('relinks a still-pending same-value row to the newly linked customer', async () => {
    // A force-reprocessed call that was unlinked at first staging: the
    // dedupe row carries customer_id NULL, and without the relink the
    // runner's customer scope silently drops the correction.
    const data = installDbStub([existingRow({ customer_id: null })]);
    const res = await stageCustomerFieldCandidates(stageArgs());
    expect(res.stagedIds).toEqual(['cand-1']);
    expect(data[0].customer_id).toBe(CUSTOMER_ID);
  });

  test('reuses a same-value row already carrying the current linkage untouched', async () => {
    const data = installDbStub([existingRow({ customer_id: CUSTOMER_ID })]);
    const res = await stageCustomerFieldCandidates(stageArgs());
    expect(res.stagedIds).toEqual(['cand-1']);
    expect(res.staged).toBe(0);
    expect(data[0].customer_id).toBe(CUSTOMER_ID);
  });

  test('a row already resolved under the OLD linkage is history — a fresh row is staged', async () => {
    const data = installDbStub([existingRow({ customer_id: OTHER_CUSTOMER_ID, status: 'auto_applied' })]);
    const res = await stageCustomerFieldCandidates(stageArgs());
    expect(res.staged).toBe(1);
    expect(res.stagedIds).toHaveLength(1);
    expect(res.stagedIds[0]).not.toBe('cand-1');
    // The resolved row keeps its original linkage and status.
    expect(data[0].customer_id).toBe(OTHER_CUSTOMER_ID);
    expect(data[0].status).toBe('auto_applied');
    expect(data[1].customer_id).toBe(CUSTOMER_ID);
  });
});

describe('round-18 hardening', () => {
  const CALL_ID = '11111111-1111-4111-8111-111111111111';
  const CUSTOMER_ID = '22222222-2222-4222-8222-222222222222';
  const OTHER_CUSTOMER_ID = '33333333-3333-4333-8333-333333333333';

  test('unit-specific evidence beats an earlier generic address item for address_line2', () => {
    const rows = buildCustomerFieldCandidates({
      callId: CALL_ID,
      customerId: CUSTOMER_ID,
      extraction: {},
      v2Extraction: validV2Extraction({
        property: { service_address: { street_line_1: '8224 Abalone Loop', street_line_2: 'Unit 4B', city: 'Parrish', state: 'FL', postal_code: '34219' } },
        evidence: [
          { field_path: '/property/service_address', quote: "I'm at 8224 Abalone Loop in Parrish.", speaker: 'caller' },
          { field_path: '/property/service_address/unit', quote: 'it is unit 4B, not 4', speaker: 'caller' },
        ],
      }),
    });
    const line2 = rows.find((r) => r.field_name === 'address_line2');
    expect(line2.evidence_quote).toBe('it is unit 4B, not 4');
    // The street candidate still prefers its own component path when one
    // exists, and otherwise keeps the aggregate quote.
    const line1 = rows.find((r) => r.field_name === 'address_line1');
    expect(line1.evidence_quote).toBe("I'm at 8224 Abalone Loop in Parrish.");
  });

  test('relink is skipped (and the id withheld) when the pass no longer holds the processing token', async () => {
    const data = installDbStub(
      [{
        id: 'cand-1', call_log_id: CALL_ID, customer_id: OTHER_CUSTOMER_ID, field_name: 'last_name',
        final_recommended_value: 'Rodriguez', source: 'gemini_v2', status: 'pending',
      }],
      { callLog: [{ id: CALL_ID, processing_token: 'owner-token' }] },
    );
    const res = await stageCustomerFieldCandidates({
      callId: CALL_ID,
      customerId: CUSTOMER_ID,
      extraction: {},
      procToken: 'stale-token',
      v2Extraction: validV2Extraction({
        caller: { name_full: null, first_name: null, email: null, phone_e164: null },
        property: { service_address: null },
        service_request: { primary_service_category: null },
      }),
    });
    expect(res.stagedIds).toEqual([]);
    expect(data[0].customer_id).toBe(OTHER_CUSTOMER_ID); // untouched
  });

  test('relink proceeds while the pass still holds the processing token', async () => {
    const data = installDbStub(
      [{
        id: 'cand-1', call_log_id: CALL_ID, customer_id: null, field_name: 'last_name',
        final_recommended_value: 'Rodriguez', source: 'gemini_v2', status: 'pending',
      }],
      { callLog: [{ id: CALL_ID, processing_token: 'owner-token' }] },
    );
    const res = await stageCustomerFieldCandidates({
      callId: CALL_ID,
      customerId: CUSTOMER_ID,
      extraction: {},
      procToken: 'owner-token',
      v2Extraction: validV2Extraction({
        caller: { name_full: null, first_name: null, email: null, phone_e164: null },
        property: { service_address: null },
        service_request: { primary_service_category: null },
      }),
    });
    expect(res.stagedIds).toEqual(['cand-1']);
    expect(data[0].customer_id).toBe(CUSTOMER_ID);
  });
});

describe('round-21 evidence binding', () => {
  const CALL_ID = '11111111-1111-4111-8111-111111111111';
  const CUSTOMER_ID = '22222222-2222-4222-8222-222222222222';

  test('a same-value pending row with DIFFERENT evidence is refreshed to this pass', async () => {
    const data = installDbStub(
      [{
        id: 'cand-1', call_log_id: CALL_ID, customer_id: CUSTOMER_ID, field_name: 'last_name',
        final_recommended_value: 'Rodriguez', source: 'gemini_v2', status: 'pending',
        evidence_quote: 'this is maria rodriguez calling about my lawn', confidence: '0.6',
      }],
      { callLog: [{ id: CALL_ID, processing_token: 'owner-token' }] },
    );
    const res = await stageCustomerFieldCandidates({
      callId: CALL_ID,
      customerId: CUSTOMER_ID,
      extraction: {},
      procToken: 'owner-token',
      v2Extraction: validV2Extraction({
        caller: { name_full: null, first_name: null, email: null, phone_e164: null },
        property: { service_address: null },
        service_request: { primary_service_category: null },
        evidence: [{ field_path: '/caller/last_name', quote: 'you spelled my last name wrong, it is Rodriguez', speaker: 'caller' }],
      }),
    });
    expect(res.stagedIds).toEqual(['cand-1']);
    // The row now carries THIS pass's evidence — the runner authorizes on
    // the quote, and a stale routine quote must not suppress a genuine
    // correction.
    expect(data[0].evidence_quote).toBe('you spelled my last name wrong, it is Rodriguez');
  });
});

describe('expireStaleCandidates (owner 2026-12-19)', () => {
  test('expires only pending spoken candidates older than 14 days and never touches customers', async () => {
    const now = new Date('2026-12-19T12:00:00Z');
    const rows = [
      { id: 'old-pending', status: 'pending', created_at: new Date('2026-12-01T00:00:00Z'), updated_at: new Date('2026-12-01T00:00:00Z') },
      { id: 'refreshed-pending', status: 'pending', created_at: new Date('2026-12-01T00:00:00Z'), updated_at: new Date('2026-12-18T00:00:00Z') },
      { id: 'fresh-pending', status: 'pending', created_at: new Date('2026-12-15T00:00:00Z'), updated_at: null },
      { id: 'old-accepted', status: 'accepted', created_at: new Date('2026-11-01T00:00:00Z'), updated_at: new Date('2026-11-01T00:00:00Z') },
    ];
    const touched = [];
    const fakeConn = (table) => {
      touched.push(table);
      const preds = [];
      const chain = {
        where(a, b, c) {
          if (typeof a === 'function') {
            const orPreds = [];
            a.call({
              whereNull(col) { orPreds.push((r) => r[col] == null); return this; },
              orWhere(col, op, val) { if (op === '<') orPreds.push((r) => r[col] != null && r[col] < val); return this; },
            });
            preds.push((r) => orPreds.some((p) => p(r)));
          } else if (typeof a === 'object') {
            for (const [k, v] of Object.entries(a)) preds.push((r) => r[k] === v);
          } else if (b === '<') {
            preds.push((r) => r[a] < c);
          }
          return chain;
        },
        update(patch) {
          let count = 0;
          for (const r of rows) {
            if (preds.every((p) => p(r))) {
              Object.assign(r, patch);
              count += 1;
            }
          }
          return Promise.resolve(count);
        },
      };
      return chain;
    };
    fakeConn.schema = { hasTable: async () => true };

    const res = await expireStaleCandidates({ conn: fakeConn, maxAgeDays: 14, now });
    expect(res).toEqual({ expired: 1 });
    expect(touched).toEqual(['customer_field_candidates']);
    expect(rows.find((r) => r.id === 'old-pending').status).toBe('expired');
    expect(rows.find((r) => r.id === 'refreshed-pending').status).toBe('pending');
    expect(rows.find((r) => r.id === 'fresh-pending').status).toBe('pending');
    expect(rows.find((r) => r.id === 'old-accepted').status).toBe('accepted');
  });

  test('does not poison tableCache after a transient schema probe failure', async () => {
    __resetForTests();
    const db = require('../models/db');
    const prevHasTable = db.schema.hasTable;
    let calls = 0;
    db.schema.hasTable = jest.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error('transient DB outage');
      return true;
    });
    const rows = [{ id: 'old-1', status: 'pending', created_at: new Date('2026-12-01T00:00:00Z') }];
    const data = installDbStub(rows);
    try {
      const first = await expireStaleCandidates({ maxAgeDays: 14, now: new Date('2026-12-19T12:00:00Z') });
      expect(first).toEqual({ expired: 0 });
      const second = await expireStaleCandidates({ maxAgeDays: 14, now: new Date('2026-12-19T12:00:00Z') });
      expect(second.expired).toBeGreaterThanOrEqual(0);
      expect(calls).toBe(2);
      expect(Array.isArray(data)).toBe(true);
    } finally {
      db.schema.hasTable = prevHasTable;
      __resetForTests();
    }
  });

  test('stages a fresh candidate when concurrent expiry wins between pending lookup and refresh', async () => {
    const CALL_ID = '11111111-1111-4111-8111-111111111111';
    const CUSTOMER_ID = '22222222-2222-4222-8222-222222222222';
    const data = installDbStub(
      [{
        id: 'cand-expired-mid-race',
        call_log_id: CALL_ID,
        customer_id: CUSTOMER_ID,
        field_name: 'last_name',
        final_recommended_value: 'Rodriguez',
        source: 'gemini_v2',
        status: 'pending',
        evidence_quote: 'old quote',
        confidence: '0.6',
      }],
      { callLog: [{ id: CALL_ID, processing_token: 'owner-token' }] },
    );
    // Simulate expireStaleCandidates flipping the row to 'expired' right as the
    // refresh transaction begins.
    const db = require('../models/db');
    const prevTx = db.transaction;
    db.transaction = async (fn) => {
      data[0].status = 'expired';
      return fn(db);
    };
    try {
      const res = await stageCustomerFieldCandidates({
        callId: CALL_ID,
        customerId: CUSTOMER_ID,
        extraction: {},
        procToken: 'owner-token',
        v2Extraction: validV2Extraction({
          caller: { name_full: null, first_name: null, email: null, phone_e164: null },
          property: { service_address: null },
          service_request: { primary_service_category: null },
          evidence: [{ field_path: '/caller/last_name', quote: 'fresh quote Rodriguez', speaker: 'caller' }],
        }),
      });
      expect(res.staged).toBe(1);
      expect(res.stagedIds).toHaveLength(1);
      expect(res.stagedIds[0]).not.toBe('cand-expired-mid-race');
      expect(data.find((r) => r.id === res.stagedIds[0])?.status).toBe('pending');
    } finally {
      db.transaction = prevTx;
    }
  });

  test('refreshes updated_at on an identical pending candidate match so expiry cannot drop it', async () => {
    const CALL_ID = '11111111-1111-4111-8111-111111111111';
    const CUSTOMER_ID = '22222222-2222-4222-8222-222222222222';
    const oldTs = new Date('2026-12-01T00:00:00Z');
    const now = new Date('2026-12-19T12:00:00Z');
    const db = require('../models/db');
    const prevNow = db.fn.now;
    db.fn.now = () => now;
    const data = installDbStub(
      [{
        id: 'cand-old-same',
        call_log_id: CALL_ID,
        customer_id: CUSTOMER_ID,
        field_name: 'last_name',
        final_recommended_value: 'Rodriguez',
        source: 'gemini_v2',
        status: 'pending',
        evidence_quote: 'same quote',
        confidence: '0.9',
        created_at: oldTs,
        updated_at: oldTs,
      }],
      { callLog: [{ id: CALL_ID, processing_token: 'owner-token' }] },
    );
    try {
      const res = await stageCustomerFieldCandidates({
        callId: CALL_ID,
        customerId: CUSTOMER_ID,
        extraction: {},
        procToken: 'owner-token',
        v2Extraction: validV2Extraction({
          caller: { name_full: null, first_name: null, email: null, phone_e164: null },
          property: { service_address: null },
          service_request: { primary_service_category: null },
          confidence: { caller_identity: 0.9 },
          evidence: [{ field_path: '/caller/last_name', quote: 'same quote', speaker: 'caller' }],
        }),
      });
      expect(res.staged).toBe(0);
      expect(res.stagedIds).toEqual(['cand-old-same']);
      expect(data[0].updated_at).toEqual(now);

      const swept = await expireStaleCandidates({ maxAgeDays: 14, now });
      expect(swept).toEqual({ expired: 0 });
      expect(data[0].status).toBe('pending');
    } finally {
      db.fn.now = prevNow;
    }
  });
});
