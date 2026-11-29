const { GLOBAL } = require('../services/pricing-engine/constants');
const {
  DEFAULT_LABOR_RATE,
  resolveConfiguredLaborRate,
  resolveTechnicianWageFallback,
  toDateString,
} = require('../services/labor-rate');
const {
  buildPricingRealityCheckFromRows,
  serviceMetric,
} = require('../services/pricing-reality-check');
const { _private: agentContextPrivate } = require('../services/agent-estimate-context');

function fakeDb({ financials = [], pricingConfig = [], techCards = [], throwTables = [] } = {}) {
  const throwSet = new Set(throwTables);
  return (table) => {
    const preds = [];
    let orderSpec = null;
    const applyOrder = (rows) => {
      if (!orderSpec || !orderSpec.length) return rows;
      const primary = orderSpec[0];
      const dir = primary.order === 'asc' ? 1 : -1;
      return [...rows].sort((a, b) => String(a[primary.column] || '').localeCompare(String(b[primary.column] || '')) * dir);
    };
    const rowsFor = () => {
      if (throwSet.has(table)) throw new Error(`${table} unavailable`);
      const source = table === 'company_financials'
        ? financials
        : (table === 'pricing_config'
          ? pricingConfig
          : (table === 'technician_cost_cards' ? techCards : []));
      return applyOrder(source.filter((row) => preds.every((p) => p(row))));
    };
    const chain = {
      where(a, op, val) {
        if (a && typeof a === 'object') {
          preds.push((r) => Object.entries(a).every(([k, v]) => r[k] === v));
        } else if (op === '<=') {
          preds.push((r) => String(r[a] || '') <= String(val || ''));
        }
        return chain;
      },
      orderBy(spec) {
        orderSpec = Array.isArray(spec) ? spec : [spec];
        return chain;
      },
      async first() {
        return rowsFor()[0] || null;
      },
    };
    return chain;
  };
}

describe('dynamic configured labor rate resolution', () => {
  const originalGlobalRate = GLOBAL.LABOR_RATE;

  afterEach(() => {
    GLOBAL.LABOR_RATE = originalGlobalRate;
  });

  test('reads effective-dated company_financials.loaded_labor_rate first by default', async () => {
    const db = fakeDb({
      financials: [
        { id: 1, effective_date: '2026-01-01', loaded_labor_rate: 36.5 },
        { id: 2, effective_date: '2026-10-01', loaded_labor_rate: 42.25 },
      ],
      pricingConfig: [
        { config_key: 'global_labor_rate', data: JSON.stringify({ value: 48 }) },
      ],
    });

    expect(await resolveConfiguredLaborRate(db)).toBe(42.25);
    expect(await resolveConfiguredLaborRate(db, { onDate: '2026-06-15' })).toBe(36.5);
    expect(await resolveConfiguredLaborRate(db, { onDate: '2025-12-01', allowOldestFallback: true })).toBe(36.5);
    // Current lookup with only a future company_financials row falls through to pricing_config.
    const futureOnlyDb = fakeDb({
      financials: [{ id: 1, effective_date: '2099-01-01', loaded_labor_rate: 75 }],
      pricingConfig: [{ config_key: 'global_labor_rate', data: JSON.stringify({ value: 41 }) }],
    });
    expect(await resolveConfiguredLaborRate(futureOnlyDb)).toBe(41);
  });

  test('prefers pricing_config global_labor_rate when preferPricingConfig is true', async () => {
    const db = fakeDb({
      financials: [{ id: 1, effective_date: '2026-10-01', loaded_labor_rate: 39 }],
      pricingConfig: [{ config_key: 'global_labor_rate', data: { value: 44.5 } }],
    });

    expect(await resolveConfiguredLaborRate(db, { preferPricingConfig: true })).toBe(44.5);
  });

  test('falls back from company_financials to pricing_config, then synced GLOBAL.LABOR_RATE, then DEFAULT_LABOR_RATE', async () => {
    const configOnly = fakeDb({
      financials: [],
      pricingConfig: [{ config_key: 'global_labor_rate', data: JSON.stringify({ value: 41 }) }],
    });
    expect(await resolveConfiguredLaborRate(configOnly)).toBe(41);

    GLOBAL.LABOR_RATE = 46;
    const emptyDb = fakeDb({ financials: [], pricingConfig: [] });
    expect(await resolveConfiguredLaborRate(emptyDb)).toBe(46);

    GLOBAL.LABOR_RATE = 0;
    expect(await resolveConfiguredLaborRate(emptyDb)).toBe(DEFAULT_LABOR_RATE);

    const erroredDb = fakeDb({ throwTables: ['company_financials', 'pricing_config'] });
    expect(await resolveConfiguredLaborRate(erroredDb)).toBe(DEFAULT_LABOR_RATE);
  });

  test('pricing-reality-check computes dollar margin impact with the supplied labor rate', () => {
    const metric = serviceMetric({ serviceId: 'A', quotedMinutes: 60, actualMinutes: 90 }, 40);
    expect(metric.dollarMarginImpact).toBe(-20);

    const report = buildPricingRealityCheckFromRows([
      {
        service_id: 'svc-1',
        service_type: 'Lawn Care',
        completed_at: '2026-11-01T15:00:00.000Z',
        estimated_duration_minutes: 30,
        service_time_minutes: 45,
        customer_id: 'cust-1',
        first_name: 'Synth',
        last_name: 'Owner',
        zone: 'Zone A',
        technician_id: 'tech-1',
        technician_name: 'Tech One',
      },
    ], { lookbackDays: 90, groupBy: 'service_type', laborRateDollarsPerHour: 44 });

    expect(report.laborRateDollarsPerHour).toBe(44);
    expect(report.summary.totalDollarMarginImpact).toBeCloseTo(-11, 5);
  });

  test('excludes future effective_date rows from current lookups and converts timestamps to Eastern date', async () => {
    const db = fakeDb({
      financials: [
        { id: 1, effective_date: '2026-01-01', loaded_labor_rate: 38 },
        { id: 2, effective_date: '2099-01-01', loaded_labor_rate: 75 },
      ],
    });
    expect(await resolveConfiguredLaborRate(db)).toBe(38);
    // 2026-11-29T01:30:00Z is 2026-11-28 8:30 PM EST — must resolve to 2026-11-28, not 2026-11-29.
    expect(toDateString('2026-11-29T01:30:00Z')).toBe('2026-11-28');
    expect(toDateString('2026-11-28')).toBe('2026-11-28');
  });

  test('resolveTechnicianWageFallback honors GATE_TECH_COST_RATES and picks latest card across kinds', async () => {
    const oldGate = process.env.GATE_TECH_COST_RATES;
    const db = fakeDb({
      financials: [{ id: 1, effective_date: '2026-01-01', loaded_labor_rate: 52 }],
      techCards: [
        { id: 1, technician_id: 'tech-1', kind: 'w2', effective_date: '2026-01-01', hourly_wage: 28.5 },
        { id: 2, technician_id: 'tech-2', kind: 'w2', effective_date: '2026-01-01', hourly_wage: 26 },
        { id: 3, technician_id: 'tech-2', kind: 'imputed', effective_date: '2026-06-01', hourly_wage: null, imputed_hourly_rate: 45 },
      ],
    });
    try {
      delete process.env.GATE_TECH_COST_RATES;
      expect(await resolveTechnicianWageFallback(db, 'tech-1', { onDate: '2026-11-28' })).toBe(DEFAULT_LABOR_RATE);

      process.env.GATE_TECH_COST_RATES = 'true';
      expect(await resolveTechnicianWageFallback(db, 'tech-1', { onDate: '2026-11-28' })).toBe(28.5);
      // Newer imputed card supersedes older W-2 card -> falls back instead of reviving obsolete W-2 wage.
      expect(await resolveTechnicianWageFallback(db, 'tech-2', { onDate: '2026-11-28' })).toBe(DEFAULT_LABOR_RATE);
      expect(await resolveTechnicianWageFallback(db, 'tech-missing', { onDate: '2026-11-28' })).toBe(DEFAULT_LABOR_RATE);
    } finally {
      if (oldGate === undefined) delete process.env.GATE_TECH_COST_RATES;
      else process.env.GATE_TECH_COST_RATES = oldGate;
    }
  });

  test('agent-estimate-context suggestedPrompt formats configured labor rates cleanly', () => {
    const lead = { first_name: 'Alex', last_name: 'Sample' };
    expect(agentContextPrivate.suggestedPrompt(lead, null, null, 37.71)).toContain('$37.71 loaded labor rate');
    expect(agentContextPrivate.suggestedPrompt(lead, null, null, 42)).toContain('$42 loaded labor rate');
    expect(agentContextPrivate.suggestedPrompt(lead, null, null)).toContain('$35 loaded labor rate');
  });
});
