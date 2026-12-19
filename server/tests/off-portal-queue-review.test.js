'use strict';

const integrityPhase3 = require('../services/data-hygiene/integrity-phase3');
const draftExpiry = require('../services/messaging/draft-expiry');
const ownerBrief = require('../services/owner-exception-brief');
const nightlyAuditEmail = require('../services/auto-dispatch/nightly-audit-email');

describe('1. Money guard — penny-rounding suppression on integrity.visit_base_price_fix', () => {
  const makeFixture = (currentEstimatedPrice, proofAmount) => {
    const visit = {
      id: 'visit-1',
      customer_id: 'cust-1',
      property_id: 'prop-1',
      service_type: 'Quarterly Pest Control Service',
      service_key_snapshot: 'pest_control',
      recurring_pattern: 'quarterly',
      is_recurring: true,
      estimated_price: currentEstimatedPrice,
      scheduled_date: '2027-05-25',
      billing_mode: 'per_visit',
    };
    const estByCust = new Map();
    const invByCust = new Map([
      ['cust-1', [{
        id: 'inv-1',
        customer_id: 'cust-1',
        property_id: 'prop-1',
        status: 'paid',
        paid_at: '2026-10-01T12:00:00Z',
        discount_amount: 0,
        subtotal: proofAmount,
        total: proofAmount,
        line_items: [{ description: 'Quarterly Pest Control', amount: proofAmount }],
      }]],
    ]);
    const database = () => ({
      where() {
        return { first: () => Promise.resolve(null) };
      },
    });
    return { visit, estByCust, invByCust, database };
  };

  test('skips <= $0.05 penny-rounding differences ($75.34 vs $75.32 and $93.99 vs $94.00)', async () => {
    const f1 = makeFixture(75.34, 75.32);
    const res1 = await integrityPhase3.processVisitPriceFix(f1.visit, {
      estByCust: f1.estByCust,
      invByCust: f1.invByCust,
      database: f1.database,
      dryRun: true,
    });
    expect(res1).toBe('skip');

    const f2 = makeFixture(93.99, 94.00);
    const res2 = await integrityPhase3.processVisitPriceFix(f2.visit, {
      estByCust: f2.estByCust,
      invByCust: f2.invByCust,
      database: f2.database,
      dryRun: true,
    });
    expect(res2).toBe('skip');
  });

  test('still surfaces real price mismatches (> $0.05) such as $10 vs $109', async () => {
    const f = makeFixture(10, 109);
    const res = await integrityPhase3.processVisitPriceFix(f.visit, {
      estByCust: f.estByCust,
      invByCust: f.invByCust,
      database: f.database,
      dryRun: true,
    });
    expect(res).toBe('would_create');
  });
});

describe('2. Comms safety guard — stale AI message draft expiry', () => {
  test('restricts to inbound reply queue, preserves object flags, and requires delivered operator reply', async () => {
    const queries = [];
    const mockDb = {
      raw: jest.fn((sql, bindings) => {
        queries.push({ sql, bindings });
        if (queries.length === 1) return Promise.resolve({ rows: [{ id: 'd-replied' }] });
        return Promise.resolve({ rows: [{ id: 'd-stale-1' }, { id: 'd-stale-2' }] });
      }),
    };

    const now = new Date('2026-12-04T10:20:00Z');
    const res = await draftExpiry.expireStaleMessageDrafts({ database: mockDb, now, maxAgeHours: 48 });

    expect(res).toEqual({ expiredReplied: 1, expiredStale: 2, total: 3 });
    expect(queries).toHaveLength(2);
    for (const q of queries) {
      expect(q.sql).toMatch(/WHERE md\.status = 'pending'/);
      expect(q.sql).toMatch(/SET status = 'rejected'/);
      // Preserves object-shaped flags metadata (P0 guard)
      expect(q.sql).toMatch(/jsonb_typeof\(md\.flags::jsonb\) = 'object' THEN md\.flags::jsonb \|\| jsonb_build_object/);
      // Restricts strictly to inbound AI reply queue (campaign approvals & click follow-ups survive)
      expect(q.sql).toMatch(/md\.campaign_type IS NULL/);
      expect(q.sql).toMatch(/md\.purpose IS NULL/);
      // Requires positive inbound sms_log_id + direction='inbound' (protects outbound estimate_clarify & Agent Ops drafts)
      expect(q.sql).toMatch(/FROM sms_log inb/);
      expect(q.sql).toMatch(/md\.sms_log_id = inb\.id/);
      expect(q.sql).toMatch(/inb\.direction = 'inbound'/);
    }
    // First query requires delivered operator reply matching BOTH customer phone and Waves line
    expect(queries[0].sql).toMatch(/s\.to_phone/);
    expect(queries[0].sql).toMatch(/s\.from_phone/);
    expect(queries[0].sql).toMatch(/human_authored/);
    expect(queries[0].sql).toMatch(/s\.status = 'delivered'/);
    // Second query passes exact 48h cutoff, includes explicit AI clarify/photo-triage intents, and honors refreshed_at
    expect(queries[1].bindings[4]).toEqual(new Date('2026-12-02T10:20:00Z'));
    expect(queries[1].sql).toMatch(/md\.intent IN \('estimate_clarify', 'photo_triage'\)/);
    expect(queries[1].sql).toMatch(/refreshed_at/);
  });
});

describe('3. Owner exception brief — dedupe, money split, and read-only safety', () => {
  test('summarizePriceProposals splits underbilled, overbilled, and missing base price while ignoring <= $0.05 noise', () => {
    const summary = ownerBrief.summarizePriceProposals([
      { current_value: 75.34, proposed_value: 75.32, property_id: 'p1' },
      { current_value: 93.99, proposed_value: 94.00, property_id: 'p2' },
      { current_value: 10, proposed_value: 109, property_id: 'p3' },
      { current_value: 114, proposed_value: 117, property_id: 'p4' },
      { current_value: 150, proposed_value: 125, property_id: 'p5' },
      { current_value: null, proposed_value: 120, property_id: 'p6' },
    ]);
    expect(summary).toEqual({
      totalCount: 4,
      propertyCount: 4,
      underbilledCount: 2,
      underbilledTotal: 102,
      overbilledCount: 1,
      overbilledTotal: 25,
      missingPriceCount: 1,
      missingPriceTotal: 120,
    });
  });

  test('includes send_paperwork from shared WAVES_KINDS taxonomy', () => {
    expect(ownerBrief.REAL_WAVES_PROMISE_KINDS).toContain('send_paperwork');
    expect(ownerBrief.REAL_WAVES_PROMISE_KINDS).not.toContain('other');
  });

  test('dedupeByCallId collapses multi-card triage items to 1 per call_log_id', () => {
    const deduped = ownerBrief.dedupeByCallId([
      { id: 't1', call_log_id: 'call-alec', reason_code: 'commercial_requires_quote' },
      { id: 't2', call_log_id: 'call-alec', reason_code: 'quote_promised' },
      { id: 't3', call_log_id: 'call-greg', reason_code: 'quote_promised' },
      { id: 't4', call_log_id: null, reason_code: 'quote_promised' },
    ]);
    expect(deduped.map((r) => r.id)).toEqual(['t1', 't3', 't4']);
  });

  test('never leaks free-text gate/access codes or signed action tokens into email text or html', () => {
    const empty = ownerBrief.renderOwnerExceptionSection({
      priceSummary: { totalCount: 0, underbilledCount: 0, underbilledTotal: 0, overbilledCount: 0, overbilledTotal: 0, missingPriceCount: 0, missingPriceTotal: 0 },
      urgentCalls: [],
      overduePromises: [],
      pendingPromptFixes: 0,
    });
    expect(empty).toBeNull();

    const rendered = ownerBrief.renderOwnerExceptionSection({
      priceSummary: { totalCount: 3, propertyCount: 3, underbilledCount: 2, underbilledTotal: 102, overbilledCount: 0, overbilledTotal: 0, missingPriceCount: 1, missingPriceTotal: 120 },
      urgentCalls: [{
        id: 't1',
        call_log_id: 'c1',
        reason_code: 'commercial_requires_quote',
        first_name: 'Alec',
        last_name: 'Marsh',
        summary: 'Gate code #4829 and lockbox 9911 for commercial pre-slab',
      }],
      overduePromises: [{
        id: 'p1',
        call_log_id: 'c2',
        kind: 'send_paperwork',
        first_name: 'Pete',
        last_name: 'Knauer',
        description: 'Back gate PIN 7731 send termite agreement',
      }],
      pendingPromptFixes: 5,
    });

    expect(rendered).not.toBeNull();
    expect(rendered.text).toContain('2 underbilled (+$102.00), 1 missing base price ($120.00 proposed)');
    expect(rendered.text).toContain('Urgent call (Alec Marsh): Commercial quote needed.');
    expect(rendered.text).toContain('Overdue promise (Pete Knauer): Send paperwork.');
    expect(rendered.text).toContain('5 prompt-fix proposals waiting in Terminal Owner Queue');
    // P0 access-code leak guard: free text must never appear in either format
    for (const secret of ['#4829', '9911', '7731']) {
      expect(rendered.text).not.toContain(secret);
      expect(rendered.html).not.toContain(secret);
    }
    // Zero signed/token action links
    expect(rendered.html).not.toMatch(/token=|sig=|approve\?/i);
    expect(rendered.text).not.toMatch(/token=|sig=|approve\?/i);
  });

  test('loadOwnerExceptionBrief enforces unbilled service-record invoice check, no triage age ceiling, and commitment deadlines', async () => {
    const queries = [];
    const mockDb = {
      raw: jest.fn((sql, bindings) => {
        queries.push({ sql, bindings });
        if (queries.length === 4) return Promise.resolve({ rows: [{ cnt: 2 }] });
        return Promise.resolve({ rows: [] });
      }),
    };

    const now = new Date('2026-12-04T10:25:00Z');
    const res = await ownerBrief.loadOwnerExceptionBrief(mockDb, now);
    expect(res.pendingPromptFixes).toBe(2);
    expect(queries).toHaveLength(5);
    // 5. Dedicated oldest-hold query orders purely chronologically (never truncated behind commercial quotes)
    expect(queries[4].sql).toMatch(/ORDER BY t\.created_at ASC, t\.id ASC\s+LIMIT 1/);
    // 1. Price query deduplicates per visit (DISTINCT ON) + joins customers + matches Phase 3 guards
    expect(queries[0].sql).toMatch(/SELECT DISTINCT ON \(p\.resource_id\)/);
    expect(queries[0].sql).toMatch(/JOIN customers c ON c\.id = ss\.customer_id/);
    expect(queries[0].sql).toMatch(/c\.billing_mode/);
    expect(queries[0].sql).not.toMatch(/ss\.billing_mode/);
    expect(queries[0].sql).toMatch(/'rescheduled'/);
    expect(queries[0].sql).toMatch(/ss\.estimated_price IS NOT DISTINCT FROM/);
    expect(queries[0].sql).toMatch(/service_records sr ON sr\.id = i\.service_record_id/);
    expect(queries[0].sql).toMatch(/i\.archived_at IS NULL/);
    // 2. Triage query has no 14-day ceiling and requires blocking severity for commercial quotes
    expect(queries[1].sql).not.toMatch(/t\.created_at >=/);
    expect(queries[1].sql).toMatch(/COALESCE\(t\.severity, 'blocking'\) <> 'advisory'/);
    // 3. Commitments query reuses canonical effectiveDueSql, staleAiRowSql, quietCallSql, and due/snooze lookback
    expect(queries[2].sql).toMatch(/NOT \(cc\.human_state IS NULL AND cc\.source = 'ai'/);
    expect(queries[2].sql).toMatch(/vendor_logged/);
    expect(queries[2].sql).toMatch(/IS NOT TRUE/);
    expect(queries[2].sql).toMatch(/cc\.snoozed_until IS NULL OR cc\.snoozed_until <=/);
    expect(queries[2].sql).toMatch(/GREATEST\(cc\.created_at/);
  });

  test('composeNightlyAuditEmail keeps unrelated Needs Adam call/quote lines out of the dispatch audit email', () => {
    const base = {
      todayEt: '2026-12-04',
      run: { status: 'completed', total_evaluated: 10, total_skipped: 10, total_failed: 0 },
      moves: [],
      failures: [],
      proofreaderHolds: [],
      unexpectedSms: [],
      overlaps: [],
      splitVisits: [],
      ownerBrief: {
        priceSummary: { totalCount: 1, propertyCount: 1, underbilledCount: 1, underbilledTotal: 99, overbilledCount: 0, overbilledTotal: 0, missingPriceCount: 0, missingPriceTotal: 0 },
        urgentCalls: [],
        overduePromises: [],
        pendingPromptFixes: 0,
      },
    };

    const out = nightlyAuditEmail._private.composeNightlyAuditEmail(base);
    expect(out.text).not.toContain('Needs Adam');
    expect(out.html).not.toContain('Needs Adam');
  });

  test('pickOldestUnhandledHold chooses the oldest permanent human hold and ignores non-hold triage codes', () => {
    const now = new Date('2026-12-19T12:00:00Z');
    const picked = ownerBrief.pickOldestUnhandledHold({
      triageRows: [
        { reason_code: 'quote_promised', created_at: '2026-12-10T12:00:00Z', first_name: 'Ignored', last_name: 'Quote' },
        { reason_code: 'cancellation_request', created_at: '2026-12-15T12:00:00Z', first_name: 'Jordan', last_name: 'Lee' },
        { reason_code: 'commercial_requires_quote', created_at: '2026-12-17T12:00:00Z', first_name: 'Morgan', last_name: 'Ray' },
      ],
      unpinnedVisits: [
        { visitId: 'v1', name: 'Casey B.', scheduledDate: '2026-12-20', createdAt: '2026-12-18T12:00:00Z' },
      ],
      nowDate: now,
    });
    expect(picked).toEqual({
      kind: 'cancellation_request',
      label: 'Cancellation request',
      customer: 'Jordan L.',
      createdAt: '2026-12-15T12:00:00Z',
      ageLabel: '4d old',
    });

    const rendered = ownerBrief.renderOwnerExceptionSection({
      priceSummary: { totalCount: 0, underbilledCount: 0, underbilledTotal: 0, overbilledCount: 0, overbilledTotal: 0, missingPriceCount: 0, missingPriceTotal: 0 },
      urgentCalls: [],
      overduePromises: [],
      pendingPromptFixes: 0,
      oldestHold: picked,
    });
    expect(rendered).not.toBeNull();
    expect(rendered.text).toContain('Oldest unhandled hold: Cancellation request (4d old, Jordan L.).');
    expect(rendered.html).toContain('Oldest unhandled hold:');
  });

  test('loadOwnerExceptionBrief loads live unpinned 72h booked visits into oldestHold when GATE_GEOCODE_REVIEW is enabled', async () => {
    const prevGate = process.env.GATE_GEOCODE_REVIEW;
    process.env.GATE_GEOCODE_REVIEW = 'true';
    try {
      const queries = [];
      const mockDb = {
        raw: jest.fn((sql) => {
          queries.push(sql);
          if (queries.length === 4) return Promise.resolve({ rows: [{ cnt: 0 }] });
          if (queries.length === 6) {
            return Promise.resolve({
              rows: [{
                visit_id: 'v-unpinned',
                customer_id: 'c-unpinned',
                scheduled_date: '2026-12-20',
                window_start: '10:00:00',
                service_type: 'Quarterly Pest Control',
                created_at: '2026-12-16T12:00:00Z',
                first_name: 'Casey',
                last_name: 'Brown',
              }],
            });
          }
          return Promise.resolve({ rows: [] });
        }),
      };

      const res = await ownerBrief.loadOwnerExceptionBrief(mockDb, new Date('2026-12-19T14:00:00Z'));
      expect(queries).toHaveLength(6);
      expect(res.oldestHold).toEqual({
        kind: 'unpinned_booked_visit',
        label: 'Booked visit missing map pin (next 72h)',
        customer: 'Casey B.',
        createdAt: '2026-12-16T12:00:00Z',
        ageLabel: 'for 2026-12-20',
      });
    } finally {
      if (prevGate === undefined) delete process.env.GATE_GEOCODE_REVIEW;
      else process.env.GATE_GEOCODE_REVIEW = prevGate;
    }
  });
});
