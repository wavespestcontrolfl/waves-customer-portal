/**
 * Pest Pressure manual override guards (Settings audit #1):
 * - fail-first guard: blank / null / boolean / hex / scientific scores NEVER coerce to 0
 * - applyOverride updates label_key and label_name to match the new score
 * - persistScore recalculation preserves overridden label_key and label_name
 * - removeOverride restores label_key and label_name for calculated_score
 * - buildPestPressureCustomerView resolves the overridden label and hides stale
 *   calculated trend / trendDelta / summary while an override is active.
 */
const { DEFAULT_CONFIG } = require('../services/pest-pressure/config');
const { applyOverride, removeOverride, persistScore, parseOverrideScore } = require('../services/pest-pressure/store');
const { buildPestPressureCustomerView } = require('../services/pest-pressure/customer-view');

function makeMockKnex(initialScoreRow) {
  let row = { ...initialScoreRow };
  const updates = [];
  const knex = jest.fn((table) => {
    const q = {
      where: jest.fn(() => q),
      first: jest.fn(async () => (table === 'pest_pressure_scores' ? { ...row } : null)),
      update: jest.fn(async (patch) => {
        updates.push({ table, patch });
        if (table === 'pest_pressure_scores') row = { ...row, ...patch };
        return 1;
      }),
      insert: jest.fn(() => ({ returning: jest.fn(async () => [{ ...row }]) })),
    };
    return q;
  });
  knex.fn = { now: jest.fn(() => 'NOW') };
  return { knex, updates, getRow: () => row };
}

describe('pest pressure override strict score + label + customer view (#1)', () => {
  const BASE_ROW = {
    id: 'pp-1',
    service_record_id: 'svc-1',
    customer_id: 'cust-1',
    service_date: '2026-12-10',
    service_line: 'pest',
    calculated_score: 4.5,
    displayed_score: 4.5,
    label_key: 'high',
    label_name: 'High',
    trend: 'increasing',
    trend_delta: 1.4,
    explanation: 'High activity observed across exterior perimeter.',
    data_completeness: 'complete',
    is_overridden: false,
  };

  test.each([
    ['blank string', ''],
    ['whitespace string', '   '],
    ['null', null],
    ['undefined', undefined],
    ['boolean false', false],
    ['boolean true', true],
    ['hex literal', '0x3'],
    ['scientific notation', '1e0'],
    ['array', [2]],
    ['object', {}],
    ['NaN', NaN],
    ['negative', -0.1],
    ['above 5', 5.1],
  ])('parseOverrideScore & applyOverride refuse %s without writing anything', async (_label, badScore) => {
    expect(() => parseOverrideScore(badScore)).toThrow(RangeError);
    const { knex, updates } = makeMockKnex(BASE_ROW);
    await expect(applyOverride(knex, {
      serviceRecordId: 'svc-1',
      displayedScore: badScore,
      reason: 'test',
      labels: DEFAULT_CONFIG.labels,
    })).rejects.toThrow(RangeError);
    expect(updates).toHaveLength(0);
  });

  test('applyOverride accepts real 0 and updates label_key / label_name; removeOverride restores calculated label', async () => {
    const { knex, updates } = makeMockKnex(BASE_ROW);
    const overridden = await applyOverride(knex, {
      serviceRecordId: 'svc-1',
      displayedScore: '0',
      reason: 'Verified zero activity',
      overriddenBy: 'admin-1',
      labels: DEFAULT_CONFIG.labels,
    });
    expect(overridden.is_overridden).toBe(true);
    expect(overridden.displayed_score).toBe(0);
    expect(overridden.label_key).toBe('none');
    expect(overridden.label_name).toBe('None');
    expect(updates.some((u) => u.table === 'service_records' && u.patch.pressure_index === 0 && u.patch.pdf_storage_key === null)).toBe(true);

    const restored = await removeOverride(knex, {
      serviceRecordId: 'svc-1',
      labels: DEFAULT_CONFIG.labels,
    });
    expect(restored.is_overridden).toBe(false);
    expect(restored.displayed_score).toBe(4.5);
    expect(restored.label_key).toBe('high');
    expect(restored.label_name).toBe('High');
  });

  test('persistScore recalculation preserves overridden label_key / label_name instead of reverting to calculated label', async () => {
    const { knex } = makeMockKnex({
      ...BASE_ROW,
      is_overridden: true,
      displayed_score: 1.0,
      label_key: 'very_low',
      label_name: 'Very Low',
      original_calculated_score: 4.5,
      override_reason: 'Owner override',
    });
    const saved = await persistScore(knex, {
      customerId: 'cust-1',
      serviceRecordId: 'svc-1',
      serviceLine: 'pest',
      serviceDate: '2026-12-10',
      result: {
        score: 4.8,
        label: { key: 'high', name: 'High' },
        trend: 'increasing',
        trendDelta: 1.2,
        dataCompleteness: 'complete',
        componentScores: {},
        componentWeights: {},
        missingComponents: [],
        summary: 'Recalculated summary',
        configSnapshot: { labels: DEFAULT_CONFIG.labels },
        calculationVersion: '1.0',
      },
    });
    expect(saved.is_overridden).toBe(true);
    expect(saved.displayed_score).toBe(1.0);
    expect(saved.label_key).toBe('very_low');
    expect(saved.label_name).toBe('Very Low');
  });

  test('customer view resolves label from overridden score and hides stale calculated trend and summary', () => {
    const overriddenRow = {
      ...BASE_ROW,
      is_overridden: true,
      displayed_score: 1.0,
      // Simulate a pre-existing row whose stored label was still stale from calculated_score 4.5.
      label_key: 'high',
      label_name: 'High',
      trend: 'increasing',
      trend_delta: 1.4,
      explanation: 'High activity observed across exterior perimeter.',
    };
    const view = buildPestPressureCustomerView({
      config: DEFAULT_CONFIG,
      scoreRow: overriddenRow,
      serviceRecord: { service_line: 'pest', service_type: 'Quarterly Pest Control' },
      historyRows: [overriddenRow],
    });
    expect(view.score).toBe(1.0);
    expect(view.label).toBe('Very Low');
    expect(view.labelKey).toBe('very_low');
    expect(view.trend).toBeNull();
    expect(view.trendDelta).toBeNull();
    expect(view.summary).toBeNull();
    expect(view.history[0]).toMatchObject({ score: 1.0, label: 'Very Low' });

    // Non-overridden rows still keep their calculated trend and summary.
    const normalView = buildPestPressureCustomerView({
      config: DEFAULT_CONFIG,
      scoreRow: BASE_ROW,
      serviceRecord: { service_line: 'pest', service_type: 'Quarterly Pest Control' },
    });
    expect(normalView.label).toBe('High');
    expect(normalView.trend).toBe('increasing');
    expect(normalView.trendDelta).toBe(1.4);
    expect(normalView.summary).toBe(BASE_ROW.explanation);
  });
});
