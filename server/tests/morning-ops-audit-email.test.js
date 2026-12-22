'use strict';

const {
  composeMorningOpsAuditEmail,
  runMorningOpsAuditEmail,
} = require('../services/morning-ops-audit-email');
const {
  shortName,
  AD_FILLER_RECAP_START,
  AD_FILLER_RECAP_END,
  _private: {
    checkFridaySupplies,
    checkMattLaunchWatch,
    checkParkedZelleNotices,
    checkUnreadCriticalBells,
    checkPaymentsAndQuotes,
    checkSpendAndCrons,
    checkHoldsPromisesComms,
    mapBriefHoldsAndPromises,
    dedupeUrgentCalls,
    dedupeOverduePromises,
    displayPersonName,
    shortPayerName,
    runCheck,
  },
} = require('../services/morning-ops-audit-checks');
const { _private: { composeNightlyAuditEmail } } = require('../services/auto-dispatch/nightly-audit-email');
const { formatAdFillerRecap, loadAdFillerRecapLines } = require('../services/ads/route-fill-recap');

const SAMPLE_DATE = new Date('2026-12-19T10:30:00Z'); // Sat Dec 19, 5:30 AM ET

function makeCheck(key, label, items = [], meta = {}, ok = true, error = null) {
  return { key, label, ok, error, items, meta };
}

describe('Morning Ops & Money Audit Email', () => {
  test('quiet day produces 3-line OK email with subject <= 45 chars', () => {
    const checks = [
      makeCheck('upcoming_prices', 'Prices'),
      makeCheck('holds_promises_comms', 'Holds', [], { oldestHold: null }),
    ];
    const out = composeMorningOpsAuditEmail({
      checks,
      isFriday: false,
      priorState: { baselineDate: '2026-12-18', seenKeys: [] },
      autoDispatchNote: 'Auto-Dispatch email sent 4:41 AM ET',
      nowDate: SAMPLE_DATE,
    });
    expect(out.isQuiet).toBe(true);
    expect(out.subject).toMatch(/^OK · 0 new issues · /);
    expect(out.subject.length).toBeLessThanOrEqual(45);
    expect(out.text).toContain('Checks run: 2 of 2');
    expect(out.text).toContain('Auto-Dispatch email sent 4:41 AM ET');
    expect(out.html).not.toContain('<table');
  });

  test('Day-1 baseline surfaces urgent + top 3 standing and hides older standing in footer', () => {
    const standing = Array.from({ length: 6 }, (_, i) => ({
      key: `old-${i}`,
      bucket: 'office',
      title: `Old item ${i}`,
      detail: 'Standing backlog',
      dollarImpact: (i + 1) * 100,
      urgent48h: false,
      link: '/admin/invoices',
    }));
    const urgent = {
      key: 'urgent-1',
      bucket: 'adam',
      title: 'Price mismatch ($420)',
      detail: '2 underbilled',
      dollarImpact: 420,
      urgent48h: true,
      link: '/admin/dispatch',
    };
    const out = composeMorningOpsAuditEmail({
      checks: [makeCheck('upcoming_prices', 'Prices', [...standing, urgent])],
      isFriday: false,
      priorState: null,
      autoDispatchNote: 'Auto-Dispatch email sent 4:41 AM ET',
      nowDate: SAMPLE_DATE,
    });
    expect(out.surfacedCount).toBe(4); // 1 urgent + top 3 standing
    expect(out.oldBacklogCount).toBe(3);
    expect(out.text).toContain('ADAM DECIDES (1)');
    expect(out.text).toContain('OFFICE (VIRGINIA) DOES (3)');
    expect(out.text).toContain('Old backlog: 3 standing (Day-1 baseline saved)');
  });

  const composeDay2 = (items, seenKeys) => composeMorningOpsAuditEmail({
    checks: [makeCheck('yesterday_closeout', 'Closeout', items)],
    isFriday: false,
    priorState: { baselineDate: '2026-12-18', seenKeys },
    autoDispatchNote: 'Auto-Dispatch email sent 4:41 AM ET',
    nowDate: SAMPLE_DATE,
  });
  const dollarItem = (key, bucket, title, dollarImpact) => ({
    key, bucket, title, detail: 'Needs decision', dollarImpact, urgent48h: false, link: '/admin/invoices',
  });
  const LATE_BILLS = dollarItem('overdue-invoices:abc', 'office', '9 invoices >7d past due ($2,100)', 2100);

  test('after day 1, seen dollar items move to STILL OPEN and new items stay capped at 5 per bucket', () => {
    const items = [
      dollarItem('seen-old', 'adam', 'Old seen', 900),
      ...Array.from({ length: 7 }, (_, i) => dollarItem(`new-adam-${i}`, 'adam', `New Adam ${i}`, 100)),
    ];
    const out = composeDay2(items, ['seen-old']);
    expect(out.text).toContain('ADAM DECIDES (7)');
    expect(out.text).toContain('+2 more in portal');
    expect(out.text).toContain('STILL OPEN (1):\n- Old seen: Needs decision');
    expect(out.text.match(/Old seen/g)).toHaveLength(1);
    expect(out.subject).toMatch(/^FIX 8 · \$1,600 open/);
    expect(out.oldBacklogCount).toBe(0);
  });

  test('late bills the owner already saw stay in the email, and that morning is not quiet', () => {
    const out = composeDay2([LATE_BILLS], [LATE_BILLS.key]);
    expect(out.isQuiet).toBe(false);
    expect(out.surfacedCount).toBe(1);
    expect(out.subject).toMatch(/^FIX 1 · \$2,100 open/);
    expect(out.text).toContain('STILL OPEN (1):\n- 9 invoices >7d past due ($2,100)');
    expect(out.html).toContain('STILL OPEN (1)');
    expect(out.allKeys).toEqual([LATE_BILLS.key]);
  });

  test('STILL OPEN keeps the 3 biggest old dollar items; the backlog line counts the rest with their dollars', () => {
    const old = [400, 100, 300, 200].map((d) => dollarItem(`old-${d}`, 'office', `Old bill ${d}`, d));
    const noDollars = dollarItem('old-0', 'adam', 'Old note', 0);
    const out = composeDay2([...old, noDollars], [...old, noDollars].map((i) => i.key));
    const order = ['Old bill 400', 'Old bill 300', 'Old bill 200'].map((t) => out.text.indexOf(t));
    expect(Math.min(...order)).toBeGreaterThan(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(out.text).not.toContain('Old bill 100');
    expect(out.text).toContain('Old backlog: 2 standing (unchanged) · $100');
    expect(out.oldBacklogCount).toBe(2);
  });

  test('a full bucket of new items never cuts an old dollar item', () => {
    const fresh = Array.from({ length: 6 }, (_, i) => ({
      ...dollarItem(`new-${i}`, 'office', `New office ${i}`, 5000), urgent48h: true,
    }));
    const out = composeDay2([...fresh, LATE_BILLS], [LATE_BILLS.key]);
    expect(out.text).toContain('OFFICE (VIRGINIA) DOES (6)');
    expect(out.text).toContain('+1 more in portal');
    expect(out.text).toContain('9 invoices >7d past due ($2,100)');
  });

  test('jobs cut off by a code update are not called failing', async () => {
    const runJobs = async (rows) => {
      const conn = jest.fn(() => ({ where: () => ({ select: async () => [] }) }));
      conn.raw = jest.fn(async () => ({ rows }));
      return (await checkSpendAndCrons(conn, SAMPLE_DATE)).items;
    };
    const cut = (job_name) => ({ job_name, consecutive_failures: 0, last_status: 'deploy_interrupted' });
    const onlyCut = await runJobs([cut('job-a'), cut('job-b')]);
    expect(onlyCut).toHaveLength(1);
    expect(onlyCut[0].title).toBe('2 background jobs cut off by a code update');
    expect(composeDay2(onlyCut, []).text).not.toContain('failing');

    const both = await runJobs([{ job_name: 'job-c', consecutive_failures: 2, last_status: 'failed' }, cut('job-a')]);
    expect(both.map((i) => i.title)).toEqual(['1 background cron failing', '1 background job cut off by a code update']);
    expect(both[0].detail).toBe('job-c (2)');
    expect(both[1].detail).toBe('job-a');
  });

  test('broken check fails closed with CHECK BROKE subject and section', () => {
    const out = composeMorningOpsAuditEmail({
      checks: [
        makeCheck('upcoming_prices', 'Upcoming visit prices', [], {}, false, 'ECONNRESET'),
        makeCheck('ads_and_leads', 'Ads & leads'),
      ],
      isFriday: false,
      priorState: { baselineDate: '2026-12-18', seenKeys: [] },
      autoDispatchNote: 'Auto-Dispatch email: MISSING today',
      nowDate: SAMPLE_DATE,
    });
    expect(out.isQuiet).toBe(false);
    expect(out.brokenCount).toBe(1);
    expect(out.subject).toMatch(/^CHECK BROKE · 1 failed · /);
    expect(out.text).toContain('CHECK BROKE:');
    expect(out.text).toContain('Upcoming visit prices (ECONNRESET)');
    expect(out.text).toContain('Checks run: 1 of 2');
  });

  test('Friday email renders Friday supplies and Weekly Bell & Ads Hygiene', () => {
    const out = composeMorningOpsAuditEmail({
      checks: [
        makeCheck('friday_supplies_audit', 'Friday supplies', [], {
          lines: ['Negative stock: 3 active product(s) below 0.'],
        }),
        makeCheck('friday_bell_ads_hygiene', 'Weekly hygiene', [], {
          lines: ['Top quiet-72h expired bells (7d): ops_digest (12).'],
        }),
      ],
      isFriday: true,
      priorState: { baselineDate: '2026-12-18', seenKeys: [] },
      autoDispatchNote: 'Auto-Dispatch email sent 4:41 AM ET',
      nowDate: new Date('2026-12-25T10:30:00Z'),
    });
    expect(out.isQuiet).toBe(false);
    expect(out.text).toContain('FRIDAY SUPPLIES:');
    expect(out.text).toContain('Negative stock: 3 active product(s) below 0.');
    expect(out.text).toContain('WEEKLY BELL & ADS HYGIENE:');
  });

  test('Friday supplies report stock and logging only, never a run of the stopped buying robot', async () => {
    const conn = jest.fn((table) => { throw new Error(`read ${table}`); });
    conn.raw = jest.fn(async (sql) => ({ rows: [/inventory_on_hand/.test(sql) ? { cnt: 3 } : { total: 20, logged: 18 }] }));
    expect(await checkFridaySupplies(conn, new Date('2026-12-25T10:30:00Z'))).toEqual({
      items: [],
      meta: { lines: ['Negative stock: 3 active product(s) below 0.', 'Chemical logging (7d): 18/20 completed stops (90%).'] },
    });
  });

  test('runMorningOpsAuditEmail refuses non-internal recipients fail-closed', async () => {
    const sendOne = jest.fn();
    const res = await runMorningOpsAuditEmail({
      nowDate: SAMPLE_DATE,
      to: 'customer@example.com',
      alreadySentToday: async () => false,
      runChecks: async () => ({ checks: [makeCheck('upcoming_prices', 'Prices')], isFriday: false }),
      loadState: async () => ({ baselineDate: '2026-12-18', seenKeys: [] }),
      loadCrossCheck: async () => 'Auto-Dispatch email sent 4:41 AM ET',
      sendgrid: { isConfigured: () => true, sendOne },
    });
    expect(res.skipped).toBe('recipient');
    expect(sendOne).not.toHaveBeenCalled();
  });

  test('shortName strips full last name to initial for PII hygiene', () => {
    expect(shortName('Jane', 'Doe')).toBe('Jane D.');
    expect(shortName('Jane', '')).toBe('Jane');
    expect(shortName('', '')).toBe('Customer');
  });

  test('Matt launch watch is auto-quiet outside Jan 4–31, 2027', async () => {
    const raw = jest.fn();
    const res = await checkMattLaunchWatch({ raw }, SAMPLE_DATE);
    expect(res.meta.skipped).toBe('outside_window');
    expect(raw).not.toHaveBeenCalled();
  });

  test('Auto-Dispatch audit email includes 1-line Morning Ops cross-check when provided', () => {
    const composed = composeNightlyAuditEmail({
      todayEt: '2026-12-19',
      run: { status: 'completed', total_evaluated: 10, total_skipped: 0, total_failed: 0 },
      moves: [],
      failures: [],
      overlaps: [],
      splitVisits: [],
      morningOpsNote: 'Morning Ops email yesterday: sent 5:30 AM ET',
    });
    expect(composed.text).toContain('Morning Ops email yesterday: sent 5:30 AM ET');
    expect(composed.html).toContain('Morning Ops email yesterday: sent 5:30 AM ET');
  });

  test('checkParkedZelleNotices surfaces actionable rows with PII-safe payer names, stays quiet for anonymous personal transfers, stays Day-2 exempt, and flags truncated scans', async () => {
    expect(shortPayerName('Pat Doe')).toBe('Pat D.');
    expect(shortPayerName('Pat Middle Doe')).toBe('Pat D.');
    expect(shortPayerName('')).toBe('Unknown payer');

    // Silent personal transfers stay quiet (zero items, zero names leaked)
    const quiet = await checkParkedZelleNotices({}, SAMPLE_DATE, async () => ({
      totalParked: 2, actionableTotal: 0, actionableTruncated: false, actionable: [],
      silentUnlinkedCount: 2, scanTruncated: false, complete: true,
    }));
    expect(quiet.items).toEqual([]);
    expect(quiet.meta).toEqual({ totalParked: 2, silentUnlinkedCount: 2 });

    // Actionable row + scan truncation surfaces payer initial, exact dollars, age, hint, and survives Day-2 suppression
    const res = await checkParkedZelleNotices({}, SAMPLE_DATE, async () => ({
      totalParked: 3,
      actionableTotal: 2,
      actionableTruncated: true,
      actionable: [{
        id: 'notice-1',
        payerName: 'Pat Synthdoe',
        amountCents: 35000,
        daysParked: 17,
        openCandidateCount: 0,
        recentPaidZelle: {
          ambiguous: false,
          multiple_parked_notices: false,
          invoice_count: 1,
          total_paid_cents: 25000,
          open_balance_cents: 0,
          open_balance_complete: true,
        },
      }],
      silentUnlinkedCount: 1,
      scanTruncated: true,
      complete: false,
    }));
    expect(res.items).toHaveLength(3);
    expect(res.items[0]).toMatchObject({
      key: 'parked-zelle:notice-1',
      bucket: 'office',
      title: 'Parked Zelle: Pat S. · $350.00 (17d parked)',
      dollarImpact: 350,
      urgent48h: true,
      link: '/admin/invoices',
    });
    expect(res.items[0].title).not.toContain('Synthdoe');
    expect(res.items[0].detail).toContain('Recent unlinked Zelle paid (1 inv, $250.00); open balance $0.00');
    expect(res.items[1].title).toContain('1 more parked Zelle transfer waiting in Invoices');
    expect(res.items[2]).toMatchObject({ key: 'parked-zelle:scan-truncated', bucket: 'adam', urgent48h: true });

    // Day-2 delta still surfaces aged parked Zelle notice even when its key was seen on Day 1
    const day2 = composeMorningOpsAuditEmail({
      checks: [makeCheck('parked_zelle_review', 'Parked Zelle payments to review', [res.items[0]])],
      isFriday: false,
      priorState: { baselineDate: '2026-12-18', seenKeys: ['parked-zelle:notice-1'] },
      autoDispatchNote: 'Auto-Dispatch email sent 4:41 AM ET',
      nowDate: SAMPLE_DATE,
    });
    expect(day2.isQuiet).toBe(false);
    expect(day2.surfacedCount).toBe(1);
    expect(day2.text).toContain('Parked Zelle: Pat S. · $350.00 (17d parked)');

    // Underlying summary errors fail closed through runCheck as CHECK BROKE
    const broken = await runCheck('parked_zelle_review', 'Parked Zelle payments to review', () => (
      checkParkedZelleNotices({}, SAMPLE_DATE, async () => { throw Object.assign(new Error('db down'), { code: 'ECONNRESET' }); })
    ));
    expect(broken.ok).toBe(false);
    expect(broken.error).toBe('ECONNRESET');
  });

  test('money-first display sort pins emergencies/complaints first, keeps overdue AR above $0 rows, and returns capped items next day', () => {
    const items = [
      ...Array.from({ length: 5 }, (_, i) => ({
        key: `zero-urgent-${i}`,
        bucket: 'office',
        title: `Zero urgent ${i}`,
        detail: 'Routine follow-up',
        dollarImpact: 0,
        urgent48h: true,
      })),
      {
        key: 'overdue-ar',
        bucket: 'office',
        title: '13 invoices >7d past due ($3,387)',
        detail: 'Open Invoices to follow up on collections',
        dollarImpact: 3386.55,
        urgent48h: false,
      },
      {
        key: 'emergency-call',
        bucket: 'office',
        title: 'Emergency call: Pat S.',
        detail: 'After-hours emergency call (Dec 19)',
        dollarImpact: 0,
        urgent48h: true,
        priorityPin: true,
      },
    ];
    const day2 = composeMorningOpsAuditEmail({
      checks: [makeCheck('holds_promises_comms', 'Holds', items)],
      isFriday: false,
      priorState: { baselineDate: '2026-12-18', seenKeys: [] },
      autoDispatchNote: 'Auto-Dispatch email sent 4:41 AM ET',
      nowDate: SAMPLE_DATE,
    });
    const emergencyIdx = day2.text.indexOf('Emergency call: Pat S.');
    const arIdx = day2.text.indexOf('13 invoices >7d past due ($3,387)');
    const zeroIdx = day2.text.indexOf('Zero urgent 0');
    expect(emergencyIdx).toBeGreaterThan(-1);
    expect(arIdx).toBeGreaterThan(emergencyIdx);
    expect(zeroIdx).toBeGreaterThan(arIdx);
    // Items cut off past the 5-line cap stay unseen so they return on the next day
    expect(day2.allKeys).toContain('emergency-call');
    expect(day2.allKeys).toContain('overdue-ar');
    expect(day2.allKeys).not.toContain('zero-urgent-3');
    expect(day2.allKeys).not.toContain('zero-urgent-4');
  });

  test('urgent calls and promises resolve names, reject code-shaped spoken values, preserve unknown callers separately, and dedupe duplicate customer rows', () => {
    expect(displayPersonName({ first_name: 'Sam', last_name: 'Tester' })).toBe('Sam T.');
    expect(displayPersonName({ extracted_caller_name: 'Robin Sample' })).toBe('Robin S. (caller said)');
    expect(displayPersonName({ first_name: 'Unknown', last_name: 'Caller', extracted_caller_name: 'Robin Sample' })).toBe('Robin S. (caller said)');
    expect(displayPersonName({ extracted_caller_name: '#4829' })).toBe('Unknown caller');
    expect(displayPersonName({ extracted_caller_name: 'Gate 9911' })).toBe('Unknown caller');
    expect(displayPersonName({})).toBe('Unknown caller');

    const mapped = mapBriefHoldsAndPromises({
      urgentCalls: [
        { id: 'c1', reason_code: 'prior_complaint_unresolved', created_at: '2026-12-18T19:50:00Z', resolved_customer_id: 'cust-1', first_name: 'Alex', last_name: 'Example' },
        { id: 'c2', reason_code: 'prior_complaint_unresolved', created_at: '2026-12-15T15:15:00Z', resolved_customer_id: 'cust-1', first_name: 'Alex', last_name: 'Example' },
        { id: 'c3', reason_code: 'after_hours_emergency', created_at: '2026-12-19T02:30:00Z', resolved_customer_id: null, extracted_caller_name: 'Jordan Demo' },
        { id: 'c4', reason_code: 'after_hours_emergency', created_at: '2026-12-19T03:30:00Z', resolved_customer_id: null, extracted_caller_name: null },
      ],
      overduePromises: [
        { id: 'p1', kind: 'send_estimate', created_at: '2026-12-10T18:00:00Z', effective_due_at: '2026-12-15T18:00:00Z', resolved_customer_id: 'cust-2', first_name: 'Taylor', last_name: 'Sample' },
        { id: 'p2', kind: 'send_estimate', created_at: '2026-12-12T18:00:00Z', effective_due_at: '2026-12-16T18:00:00Z', resolved_customer_id: 'cust-2', first_name: 'Taylor', last_name: 'Sample' },
        { id: 'p3', kind: 'callback', created_at: '2026-12-14T15:00:00Z', resolved_customer_id: null },
        { id: 'p4', kind: 'callback', created_at: '2026-12-15T15:00:00Z', resolved_customer_id: null },
      ],
    });
    const callItems = mapped.filter((i) => i.key.startsWith('urgent-call:'));
    expect(callItems).toHaveLength(3);
    expect(callItems[0]).toMatchObject({
      title: 'Complaint call: Alex E.',
      detail: 'Unresolved customer complaint (Dec 18) (+1 more)',
      priorityPin: true,
    });
    expect(callItems[1].title).toBe('Emergency call: Jordan D. (caller said)');
    expect(callItems[2].title).toBe('Emergency call: Unknown caller');

    const promItems = mapped.filter((i) => i.key.startsWith('overdue-promise:'));
    expect(promItems).toHaveLength(3);
    expect(promItems[0]).toMatchObject({
      title: 'Overdue Waves promise: Taylor S.',
      detail: 'Send estimate past due (Dec 15) (+1 more)',
    });
    expect(dedupeUrgentCalls([{ id: 'a', reason_code: 'quote_promised' }, { id: 'b', reason_code: 'quote_promised' }])).toHaveLength(2);
    expect(dedupeOverduePromises([{ id: 'a', kind: 'callback' }, { id: 'b', kind: 'callback' }])).toHaveLength(2);

    // 6+ office emergency/complaint calls NEVER starve a blocking commercial quote in Adam's section
    const sixOfficePlusCommercial = mapBriefHoldsAndPromises({
      urgentCalls: [
        ...Array.from({ length: 6 }, (_, i) => ({
          id: `em-${i}`,
          reason_code: 'after_hours_emergency',
          created_at: '2026-12-19T02:00:00Z',
          resolved_customer_id: `cust-em-${i}`,
          first_name: `Caller${i}`,
          last_name: 'Test',
        })),
        {
          id: 'comm-1',
          reason_code: 'commercial_requires_quote',
          created_at: '2026-12-18T14:00:00Z',
          resolved_customer_id: 'cust-comm-1',
          first_name: 'Morgan',
          last_name: 'Biz',
        },
      ],
      overduePromises: [],
    });
    expect(sixOfficePlusCommercial.filter((i) => i.bucket === 'office')).toHaveLength(6);
    expect(sixOfficePlusCommercial.filter((i) => i.bucket === 'adam')).toHaveLength(1);
    expect(sixOfficePlusCommercial.find((i) => i.bucket === 'adam').title).toBe('Commercial quote: Morgan B.');
    const composedOverflow = composeMorningOpsAuditEmail({
      checks: [makeCheck('holds_promises_comms', 'Holds', sixOfficePlusCommercial)],
      isFriday: false,
      priorState: { baselineDate: '2026-12-18', seenKeys: [] },
      autoDispatchNote: 'Auto-Dispatch ok',
      nowDate: SAMPLE_DATE,
    });
    expect(composedOverflow.subject).toMatch(/^FIX 7 /);
    expect(composedOverflow.text).toContain('OFFICE (VIRGINIA) DOES (6):');
    expect(composedOverflow.text).toContain('+1 more in portal');
  });

  test('checkPaymentsAndQuotes reuses canonical unsent-draft loader with pricedOnly pre-dedupe and stored totals', async () => {
    const { _private: { filterActionableUnsentDrafts } } = require('../services/estimate-stuck-alert');
    // Newer $0 draft must NOT hide an older $450 priced draft at the same property when pricedOnly: true
    const filtered = filterActionableUnsentDrafts(
      [
        { id: 'd-older-priced', customer_id: 'c1', customer_phone: '9415550001', address: '100 Main St, Bradenton, FL 34205', created_at: '2026-12-16T10:00:00Z', annual_total: 450, onetime_total: 0, monthly_total: 0 },
        { id: 'd-newer-zero', customer_id: 'c1', customer_phone: '9415550001', address: '100 Main St, Bradenton, FL 34205', created_at: '2026-12-17T10:00:00Z', annual_total: 0, onetime_total: 0, monthly_total: 0 },
      ],
      [],
      SAMPLE_DATE,
      null,
      { pricedOnly: true },
    );
    expect(filtered.map((d) => d.id)).toEqual(['d-older-priced']);

    const loadDrafts = jest.fn(async () => [
      { id: 'd-zero', needsPrice: true, oneTimeTotal: 0, annualTotal: 0, monthlyTotal: 0 },
      { id: 'd-b', needsPrice: false, oneTimeTotal: 250, annualTotal: 0, monthlyTotal: 0 },
      { id: 'd-a', needsPrice: false, oneTimeTotal: 0, annualTotal: 436, monthlyTotal: 36.33 },
    ]);
    const mockConn = { raw: jest.fn(async () => ({ rows: [{ cnt: 0 }] })) };
    const res = await checkPaymentsAndQuotes(mockConn, SAMPLE_DATE, loadDrafts);
    expect(loadDrafts).toHaveBeenCalledWith({ now: SAMPLE_DATE, conn: mockConn, lookbackDays: 30, pricedOnly: true });
    expect(res.items).toHaveLength(1);
    expect(res.items[0]).toMatchObject({
      bucket: 'adam',
      title: '2 unsent quote drafts >24h ($686)',
      dollarImpact: 686,
    });

    const emptyRes = await checkPaymentsAndQuotes(mockConn, SAMPLE_DATE, async () => [
      { id: 'd-only-zero', needsPrice: true, oneTimeTotal: 0, annualTotal: 0, monthlyTotal: 0 },
    ]);
    expect(emptyRes.items).toEqual([]);
  });

  test('checkHoldsPromisesComms excludes activity feed, cancelled-root guards, and hot-quote nudges while labeling WDO holds', async () => {
    const calls = [];
    const mockConn = {
      raw: jest.fn((sql) => {
        calls.push(sql);
        if (calls.length === 1) return Promise.resolve({ rows: [{ id: 'h1', category: 'wdo', created_at: '2026-12-02T12:00:00Z' }] });
        return Promise.resolve({ rows: [{ cnt: 0 }] });
      }),
    };
    const res = await checkHoldsPromisesComms(mockConn, SAMPLE_DATE, { urgentCalls: [], overduePromises: [] });
    expect(res.meta.oldestHold.category).toBe('wdo');
    expect(calls[0]).toMatch(/COALESCE\(metadata->>'feed', ''\) <> 'activity'/);
    expect(calls[0]).toMatch(/COALESCE\(metadata->>'dedupeKey', ''\) NOT LIKE 'series-price-guard:cancelled-root:%'/);
    expect(calls[0]).toMatch(/COALESCE\(metadata->>'dedupeKey', ''\) NOT LIKE 'termite-quote-hot-unfollowed:%'/);
  });

  test('checkUnreadCriticalBells flags both >3d critical bells and 24h unread quiet-72h urgent expirations', async () => {
    const raw = jest.fn()
      .mockResolvedValueOnce({ rows: [{ cnt: 2 }] })
      .mockResolvedValueOnce({ rows: [{ cnt: 1, categories: ['review_low_rating'] }] });
    const res = await checkUnreadCriticalBells({ raw }, SAMPLE_DATE);
    expect(res.items).toHaveLength(2);
    expect(res.items[0]).toMatchObject({ key: 'unread-critical-bells:2', bucket: 'adam', urgent48h: true });
    expect(res.items[1]).toMatchObject({
      key: 'quiet-unread-critical:2026-12-19:1',
      bucket: 'adam',
      urgent48h: true,
      title: '1 unread urgent bell auto-expired (24h)',
      detail: 'Closed unread by quiet-72h: review_low_rating',
    });
    expect(raw.mock.calls[0][0]).toContain('review_low_rating');
    expect(raw.mock.calls[0][0]).toContain('reservice-booked:%');
    expect(raw.mock.calls[0][0]).toContain('bid-desk:new:%');
    expect(raw.mock.calls[1][0]).toContain("done_by = 'quiet-72h'");
    expect(raw.mock.calls[1][0]).toContain('read_at IS NULL');

    // Clean day: zero items when both counts are 0
    const rawClean = jest.fn()
      .mockResolvedValueOnce({ rows: [{ cnt: 0 }] })
      .mockResolvedValueOnce({ rows: [{ cnt: 0, categories: null }] });
    expect((await checkUnreadCriticalBells({ raw: rawClean }, SAMPLE_DATE)).items).toEqual([]);
  });

  test('Ad Filler 14-day recap formats dry-run status without fake spend, auto-ends after Jan 4, fails soft, and renders on quiet mornings without changing isQuiet or seenKeys', async () => {
    expect(AD_FILLER_RECAP_START).toBe('2026-12-21');
    expect(AD_FILLER_RECAP_END).toBe('2027-01-04');

    // Auto-retires outside window with zero DB queries
    const neverQuery = jest.fn();
    expect(await loadAdFillerRecapLines(neverQuery, new Date('2026-12-20T10:30:00Z'))).toEqual([]);
    expect(await loadAdFillerRecapLines(neverQuery, new Date('2027-01-05T10:30:00Z'))).toEqual([]);
    expect(neverQuery).not.toHaveBeenCalled();

    // Fail-soft on DB error
    const failingConn = jest.fn(() => { throw Object.assign(new Error('db offline'), { code: 'ECONNRESET' }); });
    expect(await loadAdFillerRecapLines(failingConn, new Date('2026-12-22T10:30:00Z'))).toEqual([]);

    // Active window: honest "would run" beside "actual: paused", 24h checks, and month spend
    const now = new Date('2026-12-22T10:30:00Z'); // Tue Dec 22, 5:30 AM ET (Day 2 of 15)
    const zips32 = Array.from({ length: 32 }, (_, i) => String(34201 + i));
    const okTargets = { ok: true, current: 32, add: 0, remove: 0 };
    const lastRun = {
      at: '2026-12-22T09:00:02Z',
      mode: 'shadow',
      dates: ['2026-12-22', '2027-01-04'],
      portfolio: { monthSpend: 125.5, capDollars: 4500, tripped: false, syncIncomplete: false },
      campaigns: [
        { line: 'pest', status: 'paused', action: 'base', budget_mode: 'base', zips: zips32, booked_stops: 42, staffed_capacity: 90, open_stops: 48, sunday_open: 0, targets: okTargets },
        { line: 'lawn', status: 'paused', action: 'base', budget_mode: 'base', zips: zips32, booked_stops: 42, staffed_capacity: 90, open_stops: 48, sunday_open: 0, targets: okTargets },
      ],
    };
    const history = [
      { at: '2026-12-22T09:00:02Z', campaigns: [{ budget_mode: 'base' }] },
      { at: '2026-12-22T07:00:02Z', campaigns: [{ budget_mode: 'base' }] },
      { at: '2026-12-20T09:00:02Z', campaigns: [{ budget_mode: 'stop' }] }, // older than 24h -> excluded
    ];
    const lines = formatAdFillerRecap({ lastRun, history, nowDate: now });
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe('Mode: dry-run (read-only) · Day 2 of 15 (auto-ends Jan 4)');
    expect(lines[1]).toBe('14-day room (Dec 22–Jan 4): 42 booked / 90 staffed -> 48 open slots');
    expect(lines[2]).toBe('Decisions: Pest: would run (actual: paused) · Lawn: would run (actual: paused)');
    expect(lines[3]).toBe('Last 24h: 2 checks (2 run, 0 hold, 0 throttle) · Safety: 32 ZIPs & settings OK · Month spend (all channels): $125.50 / $4,500');

    // Missing run reports unknown mode; empty campaigns never claim 32 ZIPs verified; error run & failed history checks report accurately
    const missingLines = formatAdFillerRecap({ lastRun: null, history: [], nowDate: now });
    expect(missingLines[0]).toBe('Mode: unknown · Day 2 of 15 (auto-ends Jan 4)');
    const emptyLines = formatAdFillerRecap({ lastRun: { at: '2026-12-22T09:00:02Z', mode: 'shadow', campaigns: [] }, history: [], nowDate: now });
    expect(emptyLines[3]).toContain('Safety: verification unavailable (open Ads page)');
    const errLines = formatAdFillerRecap({
      lastRun: { at: '2026-12-22T09:00:02Z', mode: 'shadow', error: 'capacity query failed', campaigns: [] },
      history: [
        { at: '2026-12-22T09:00:02Z', campaigns: [{ budget_mode: 'stop' }, { budget_mode: 'base' }] },
        { at: '2026-12-22T07:00:02Z', campaigns: [{ budget_mode: 'base', targets: { ok: false } }] },
      ],
      nowDate: now,
    });
    expect(errLines[2]).toBe('Decisions: unavailable (last run failed — open Ads page)');
    expect(errLines[3]).toContain('2 checks (0 run, 0 hold, 0 throttle, 1 mixed, 1 failed)');

    // Blocked decision + confirmed emergency pause (vs capacity 1% throttle) + skipped ZIP check on stop never claims 32 ZIPs verified
    const edgeLines = formatAdFillerRecap({
      lastRun: {
        at: '2026-12-22T09:00:02Z',
        mode: 'live',
        dates: ['2026-12-22', '2027-01-04'],
        campaigns: [
          { line: 'pest', status: 'active', action: 'base', budget_mode: null, zips: zips32, booked_stops: 42, staffed_capacity: 90, open_stops: 48, targets: { ok: false } },
          { line: 'lawn', status: 'active', action: 'stop', budget_mode: 'stop', zips: [], booked_stops: 42, staffed_capacity: 90, open_stops: 48, targets: { ok: true, current: 32 }, push: { attempted: true, ok: true, paused: true } },
        ],
      },
      history: [],
      nowDate: now,
    });
    expect(edgeLines[2]).toBe('Decisions: Pest: blocked (actual: active) · Lawn: pause (actual: paused)');
    expect(edgeLines[3]).toContain('Safety: attention needed (open Ads page)');
    const stopSkippedZip = formatAdFillerRecap({
      lastRun: {
        at: '2026-12-22T09:00:02Z',
        mode: 'shadow',
        campaigns: [{ line: 'pest', status: 'paused', action: 'stop', budget_mode: 'stop', zips: [], booked_stops: 90, staffed_capacity: 90, open_stops: 0, targets: { ok: true, current: 32 } }],
      },
      history: [],
      nowDate: now,
    });
    expect(stopSkippedZip[2]).toBe('Decisions: Pest: would throttle (actual: paused)');
    expect(stopSkippedZip[3]).toContain('Safety: settings OK (32-ZIP check skipped)');

    // Rides along inside the existing quiet morning email while keeping isQuiet true and seenKeys untouched
    const quietWithRecap = composeMorningOpsAuditEmail({
      checks: [
        makeCheck('upcoming_prices', 'Prices'),
        makeCheck('ads_and_leads', 'Ad Filler & lead silence', [], { adFillerRecap: lines }),
      ],
      isFriday: false,
      priorState: { baselineDate: '2026-12-18', seenKeys: ['keep-me'] },
      autoDispatchNote: 'Auto-Dispatch email sent 4:41 AM ET',
      nowDate: now,
    });
    expect(quietWithRecap.isQuiet).toBe(true);
    expect(quietWithRecap.surfacedCount).toBe(0);
    expect(quietWithRecap.subject).toMatch(/^OK · 0 new issues · /);
    expect(quietWithRecap.text).toContain('AD FILLER 14-DAY TEST RECAP:');
    expect(quietWithRecap.text).toContain('Pest: would run (actual: paused)');
    expect(quietWithRecap.html).toContain('AD FILLER 14-DAY TEST RECAP');
    expect(quietWithRecap.allKeys).toEqual([]);
  });
});
