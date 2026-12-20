jest.mock('../models/db', () => jest.fn());

const {
  buildAdvisorPriorities,
  evaluateTaxReport,
  evaluatePpcReport,
  evaluateSeoReport,
  normalizeDeadlines,
  LINKS,
} = require('../services/advisor-priorities');

const NOW = new Date('2026-12-20T15:00:00Z'); // 2026-12-20 ET

function makeConn(tables = {}, failTables = new Set()) {
  const calls = {};
  const conn = jest.fn((table) => {
    calls[table] = calls[table] || [];
    const rec = (m, args) => calls[table].push([m, ...args]);
    if (failTables.has(table)) {
      const err = new Error(`db failure on ${table}`);
      const fail = {
        orderBy: (...a) => { rec('orderBy', a); return fail; },
        orderByRaw: (...a) => { rec('orderByRaw', a); return fail; },
        whereRaw: (...a) => { rec('whereRaw', a); return fail; },
        limit: (...a) => { rec('limit', a); return fail; },
        first: () => Promise.reject(err),
        select: () => Promise.reject(err),
      };
      return fail;
    }
    const val = tables[table];
    const chain = {
      orderBy: (...a) => { rec('orderBy', a); return chain; },
      orderByRaw: (...a) => { rec('orderByRaw', a); return chain; },
      whereRaw: (...a) => { rec('whereRaw', a); return chain; },
      limit: (...a) => { rec('limit', a); return chain; },
      first: () => Promise.resolve(Array.isArray(val) ? (val[0] || null) : (val ?? null)),
      select: () => Promise.resolve(Array.isArray(val) ? val : []),
    };
    return chain;
  });
  conn.calls = calls;
  return conn;
}

const AD_RESULTS_MIXED = {
  since: '2026-11-20',
  until: '2026-12-19',
  rows: [
    { campaign_id: 'c-brand', campaign: 'Brand Search', date: '2026-12-10', spend: 40.25, clicks: 12, leads: 1, booked: 0, paid_customers: 0, paid90: 0 },
    { campaign_id: 'c-brand', campaign: 'Brand Search', date: '2026-12-12', spend: 48.51, clicks: 15, leads: 1, booked: 0, paid_customers: 0, paid90: 0 },
    { campaign_id: 'c-pest', campaign: 'Pest Search', date: '2026-12-14', spend: 250, clicks: 40, leads: 4, booked: 2, paid_customers: 1, paid90: 250, customers: [{ customer_id: 'secret-cust-1' }] },
  ],
  totals: {
    spend: 338.76, clicks: 67, leads: 6, calls: 2, booked: 2,
    paid_customers: 1, plan_customers: 1, one_time_customers: 0, paid90: 250, cancels: 0,
  },
};

describe('advisor-priorities service', () => {
  test('surfaces deterministic PPC campaign evidence ($88.76, 2 leads, 0 booked), concrete SEO page, non-duplicated deadlines, and strips customer IDs', async () => {
    const conn = makeConn({
      ad_advisor_reports: {
        date: '2026-12-18',
        grade: 'B',
        report_data: {
          overall_assessment: 'Paid search steady.',
          recommendations: [{ priority: 'high', action: 'AI prose should never appear', reasoning: 'causal claim' }],
        },
      },
      seo_advisor_reports: {
        date: '2026-12-15',
        grade: 'B',
        report_data: {
          overall_assessment: 'Local pages steady.',
          data_window: { since: '2026-11-16', until: '2026-12-13' },
          facts: { swflBuyer: { clicks: 185 } },
          recommendations: [
            { priority: 'high', page_or_query: 'pest control near me', action: 'Query only' },
            { priority: 'high', page_or_query: '/pest-control-bradenton-fl/', action: 'AI rewrite +45% lift', estimated_impact: '+45% lift' },
          ],
        },
      },
      tax_advisor_reports: {
        report_date: '2026-12-14',
        grade: 'N/A',
        executive_summary: 'Weekly verified records summary.',
        financial_snapshot: { reportSource: 'verified_records' },
      },
      tax_filing_calendar: [
        { id: 'f-1', title: 'FL DR-15 Sales Tax — Nov 2026', period_label: 'Nov 2026', due_date: '2026-12-20', status: 'upcoming', amount_due: '312.40' },
        { id: 'f-2', title: '1040-ES Q4 2026', period_label: 'Q4 2026', due_date: '2026-12-25', extended_due_date: '2027-01-15', status: 'upcoming', amount_due: null },
        { id: 'f-closed', title: 'Filed Return', due_date: '2026-12-21', status: 'filed', amount_due: '50' },
      ],
    });

    const loadAdResults = jest.fn().mockResolvedValue(AD_RESULTS_MIXED);
    const out = await buildAdvisorPriorities({ conn, now: NOW, loadAdResults });

    expect(loadAdResults).toHaveBeenCalledWith({ since: '2026-11-20', until: '2026-12-19', conn });
    expect(conn.calls.ad_advisor_reports).toEqual([['orderBy', 'date', 'desc'], ['orderBy', 'created_at', 'desc']]);
    expect(conn.calls.tax_advisor_reports).toEqual([['orderBy', 'report_date', 'desc'], ['orderBy', 'created_at', 'desc']]);
    expect(conn.calls.tax_filing_calendar.some((c) => c[0] === 'orderByRaw' && c[1].includes('COALESCE(due_date, extended_due_date) ASC'))).toBe(true);

    expect(out.priorities).toHaveLength(3);
    expect(out.priorities.map((p) => p.source)).toEqual(['tax', 'ppc', 'seo']);
    expect(out.priorities.map((p) => p.link)).toEqual([LINKS.tax, LINKS.ppc, LINKS.seo]);

    // Tax urgent deadline promoted once (exact cents), not duplicated in deadlines
    expect(out.priorities[0].why).toContain('$312.40 due');
    expect(out.deadlines).toHaveLength(1);
    expect(out.deadlines[0]).toMatchObject({ id: 'f-2', dueDate: '2026-12-25', possibleExtension: '2027-01-15', overdue: false, link: LINKS.tax });

    // PPC deterministic campaign evidence with exact cents, no AI prose
    expect(out.priorities[1].title).toContain('Brand Search');
    expect(out.priorities[1].title).toContain('lead tracking');
    expect(out.priorities[1].why).toContain('$88.76 spent, 2 leads, 0 booked, 0 paid (2026-11-20 to 2026-12-19).');
    expect(out.priorities[1].title).not.toContain('AI prose');
    expect(out.ppcSummary).toMatchObject({ spend: 338.76, leads: 6, booked: 2, paidCustomers: 1, paid90: 250 });

    // SEO concrete page target only, no AI prose, no model dates or account clicks
    expect(out.priorities[2].date).toBe('2026-12-15');
    expect(out.priorities[2].title).toContain('/pest-control-bradenton-fl/');
    expect(out.priorities[2].why).not.toContain('185');
    expect(out.priorities[2].why).not.toContain('2026-12-13');
    expect(out.priorities[2].title).not.toContain('+45%');

    // Verified records-only tax report is ok
    expect(out.health.find((h) => h.source === 'tax').status).toBe('ok');
    expect(JSON.stringify(out)).not.toContain('secret-cust-1');
  });

  test('enforces weekly (>7d) staleness, future/missing dates, tax verified_records vs partial/untrusted N/A, and PPC independence from AI report', async () => {
    expect(evaluateTaxReport({ report_date: '2026-12-19', grade: 'N/A', executive_summary: 'Verified.', financial_snapshot: { reportSource: 'verified_records' } }, '2026-12-20').health.status).toBe('ok');
    expect(evaluateTaxReport({ report_date: '2026-12-19', grade: 'N/A', executive_summary: 'Partial data: bank missing.', financial_snapshot: { reportSource: 'verified_records' } }, '2026-12-20').health.status).toBe('partial');
    expect(evaluateTaxReport({ report_date: '2026-12-19', grade: 'N/A', executive_summary: 'Data-only report (AI unavailable).' }, '2026-12-20').health.status).toBe('failed');
    expect(evaluateTaxReport({ report_date: '2026-12-19', grade: 'N/A', executive_summary: 'Other N/A.' }, '2026-12-20').health.status).toBe('failed');
    expect(evaluateTaxReport({ report_date: '2026-12-12', grade: 'B', executive_summary: 'Old.' }, '2026-12-20').health.status).toBe('stale');
    expect(evaluateTaxReport({ report_date: '2026-12-22', grade: 'B', executive_summary: 'Future.' }, '2026-12-20').health.status).toBe('failed');
    expect(evaluatePpcReport({ date: '2026-12-12', grade: 'B', report_data: { overall_assessment: 'Old' } }, '2026-12-20').health.status).toBe('stale');
    expect(evaluateSeoReport({ date: '2026-12-19', grade: 'N/A', report_data: { partial: true } }, '2026-12-20').health.status).toBe('partial');
    expect(evaluateSeoReport({ date: '2026-12-12', grade: 'B', report_data: { overall_assessment: 'Old' } }, '2026-12-20').health.status).toBe('stale');

    const conn = makeConn({
      ad_advisor_reports: { date: '2026-12-01', grade: 'N/A', report_data: { overall_assessment: 'AI advisor unavailable' } },
      seo_advisor_reports: { date: '2026-12-18', grade: 'C', report_data: { overall_assessment: 'Auto-generated SEO report.', fallback: true, recommendations: [{ priority: 'high', page_or_query: '/a', action: 'Fallback' }] } },
      tax_advisor_reports: { report_date: '2026-12-18', grade: 'N/A', executive_summary: 'Data-only report (AI unavailable).' },
      tax_filing_calendar: [{ id: 'f-old', title: 'FL DR-15', due_date: '2026-12-18', status: null, amount_due: null }],
    });

    const out = await buildAdvisorPriorities({ conn, now: NOW, loadAdResults: jest.fn().mockResolvedValue(AD_RESULTS_MIXED) });
    expect(out.priorities.map((p) => p.source)).toEqual(['tax', 'ppc']);
    expect(out.deadlines).toEqual([]);
    expect(out.health.find((h) => h.source === 'ppc').status).toBe('failed');
    expect(out.health.find((h) => h.source === 'seo').status).toBe('partial');
    expect(out.health.find((h) => h.source === 'tax').status).toBe('failed');
  });

  test('treats empty adResults rows or missing numeric fields as unavailable without coercing missing values to zero', async () => {
    const conn = makeConn({
      ad_advisor_reports: { date: '2026-12-19', grade: 'A', report_data: { overall_assessment: 'Good.' } },
      seo_advisor_reports: { date: '2026-12-19', grade: 'A', report_data: { overall_assessment: 'Good.', recommendations: [] } },
      tax_advisor_reports: { report_date: '2026-12-19', grade: 'A', executive_summary: 'Good.' },
      tax_filing_calendar: [],
    });

    const emptyOut = await buildAdvisorPriorities({
      conn,
      now: NOW,
      loadAdResults: jest.fn().mockResolvedValue({ since: '2026-11-20', until: '2026-12-19', rows: [], totals: { spend: 0, leads: 0, booked: 0, paid_customers: 0, paid90: 0 } }),
    });
    expect(emptyOut.ppcSummary).toBeNull();
    expect(emptyOut.health.find((h) => h.source === 'ad_results').status).toBe('unavailable');

    const missingOut = await buildAdvisorPriorities({
      conn,
      now: NOW,
      loadAdResults: jest.fn().mockResolvedValue({
        since: '2026-11-20',
        until: '2026-12-19',
        rows: [{ campaign_id: 'c1', campaign: 'Incomplete', spend: 95, leads: 2, booked: null, paid_customers: 0 }],
        totals: { spend: 95, leads: 2, booked: 0, paid_customers: 0, paid90: 0 },
      }),
    });
    expect(missingOut.ppcSummary).toBeNull();
    expect(missingOut.priorities).toEqual([]);
  });

  test('a possible extension never hides the original deadline or claims payment is late', async () => {
    const conn = makeConn({ tax_filing_calendar: [
      { id: 'extension', title: 'Annual filing', due_date: '2026-12-15', extended_due_date: '2027-06-15', amount_due: '90' },
    ] });
    const out = await buildAdvisorPriorities({ conn, now: NOW, loadAdResults: jest.fn().mockResolvedValue(null) });
    expect(out.priorities[0]).toMatchObject({
      source: 'tax', date: '2026-12-15', why: 'Original deadline 2026-12-15. Possible extension to 2027-06-15.',
      outcome: expect.stringContaining('Confirm the extension'),
    });
    expect(out.deadlines).toEqual([]);
    expect(conn.calls.tax_filing_calendar).toContainEqual(['whereRaw', 'COALESCE(due_date, extended_due_date) <= ?', ['2027-01-19']]);
  });

  test('handles independent source failures and normalizeDeadlines extended_due_date ordering', async () => {
    const list = normalizeDeadlines([
      { id: 'b', title: 'Later', due_date: '2026-12-15', extended_due_date: '2027-01-05', status: 'upcoming' },
      { id: 'a', title: 'Earlier', due_date: '2026-12-25', status: 'upcoming' },
      { id: 'c', title: 'Too far', due_date: '2027-02-15', status: 'upcoming' },
      { id: 'd', title: 'Paid', due_date: '2026-12-22', status: 'paid' },
    ], '2026-12-20');
    expect(list.map((x) => x.id)).toEqual(['b', 'a']);
    expect(list[0]).toMatchObject({ dueDate: '2026-12-15', possibleExtension: '2027-01-05' });

    const conn = makeConn({
      seo_advisor_reports: { date: '2026-12-19', grade: 'A', report_data: { overall_assessment: 'All good.', recommendations: [] } },
      tax_advisor_reports: { report_date: '2026-12-19', grade: 'A', executive_summary: 'All current.' },
      tax_filing_calendar: [],
    }, new Set(['ad_advisor_reports']));

    const out = await buildAdvisorPriorities({ conn, now: NOW, loadAdResults: jest.fn().mockRejectedValue(new Error('down')) });
    expect(out.priorities).toEqual([]);
    expect(out.deadlines).toEqual([]);
    expect(out.health.find((h) => h.source === 'ppc').status).toBe('unavailable');
    expect(out.health.find((h) => h.source === 'ad_results').status).toBe('unavailable');
    expect(out.health.find((h) => h.source === 'seo').status).toBe('ok');
    expect(out.health.find((h) => h.source === 'tax').status).toBe('ok');
  });
});
