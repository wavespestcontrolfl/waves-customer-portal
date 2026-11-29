const { DEFAULT_CONFIG } = require('../services/pest-pressure/config');
const { calculatePestPressureScore } = require('../services/pest-pressure/calculate');

function withWeights(overrides = {}) {
  return {
    ...DEFAULT_CONFIG,
    weights: { ...DEFAULT_CONFIG.weights, ...overrides },
  };
}

describe('calculatePestPressureScore', () => {
  test('all components zero returns 0.0 / None', () => {
    // Six-band scheme (owner ruling 2026-09-24): 0.0 falls in the new
    // 'none' band (0-0.4), not 'very_low'.
    const result = calculatePestPressureScore({
      clientRating: 0,
      technicianRating: 0,
      reServiceImpact: 0,
      recurringIssueRating: 0,
      riskFactorRating: 0,
      previousScore: null,
    }, DEFAULT_CONFIG);

    expect(result.score).toBe(0);
    expect(result.label.key).toBe('none');
    expect(result.label.name).toBe('None');
    expect(result.dataCompleteness).toBe('complete');
    expect(result.trend).toBe('first_marker');
    expect(result.trendDelta).toBeNull();
  });

  test('mixed low values return expected rounded score', () => {
    // 1*0.25 + 2*0.30 + 0*0.20 + 1*0.15 + 0*0.10 = 0.25 + 0.60 + 0 + 0.15 + 0 = 1.00
    // Six-band scheme: 1.0 falls in 'very_low' (0.5-1.4), not 'low'.
    const result = calculatePestPressureScore({
      clientRating: 1,
      technicianRating: 2,
      reServiceImpact: 0,
      recurringIssueRating: 1,
      riskFactorRating: 0,
      previousScore: null,
    }, DEFAULT_CONFIG);

    expect(result.score).toBe(1.0);
    expect(result.label.key).toBe('very_low');
    expect(result.dataCompleteness).toBe('complete');
  });

  test('high values clamp to 5.0', () => {
    const result = calculatePestPressureScore({
      clientRating: 5,
      technicianRating: 5,
      reServiceImpact: 5,
      recurringIssueRating: 5,
      riskFactorRating: 5,
      previousScore: null,
    }, DEFAULT_CONFIG);

    expect(result.score).toBe(5);
    expect(result.label.key).toBe('high');
  });

  test('missing client rating with available technician data recalculates using available components', () => {
    // Available weights renormalized over technician(30) + reService(20) + recurring(15) + risk(10) = 75
    // tech 4*(30/75) + reService 2*(20/75) + recurring 0 + risk 1*(10/75)
    // = 1.6 + 0.5333 + 0 + 0.1333 = 2.2667 → 2.3
    const result = calculatePestPressureScore({
      clientRating: null,
      technicianRating: 4,
      reServiceImpact: 2,
      recurringIssueRating: 0,
      riskFactorRating: 1,
      previousScore: null,
    }, DEFAULT_CONFIG);

    expect(result.score).toBe(2.3);
    expect(result.dataCompleteness).toBe('partial');
    expect(result.missingComponents).toEqual(['clientRating']);
    // Six-band scheme (owner ruling 2026-09-24): 2.3 falls in 'low'
    // (1.5-2.4), not 'moderate'.
    expect(result.label.key).toBe('low');
  });

  test('insufficient data returns no score and insufficient_data trend', () => {
    const result = calculatePestPressureScore({
      clientRating: null,
      technicianRating: null,
      reServiceImpact: null,
      recurringIssueRating: null,
      riskFactorRating: null,
      previousScore: null,
    }, DEFAULT_CONFIG);

    expect(result.score).toBeNull();
    expect(result.displayedScore).toBeNull();
    expect(result.trend).toBe('insufficient_data');
    expect(result.dataCompleteness).toBe('insufficient');
    expect(result.summary).toMatch(/once enough service data is available/);
  });

  test('previous score unavailable returns first_marker', () => {
    const result = calculatePestPressureScore({
      clientRating: 2,
      technicianRating: 2,
      reServiceImpact: 0,
      recurringIssueRating: 0,
      riskFactorRating: 0,
      previousScore: null,
    }, DEFAULT_CONFIG);

    expect(result.trend).toBe('first_marker');
    expect(result.summary).toMatch(/first Pest Pressure score/);
  });

  test('score decrease of at least 0.5 returns improving', () => {
    const result = calculatePestPressureScore({
      clientRating: 1,
      technicianRating: 1,
      reServiceImpact: 0,
      recurringIssueRating: 0,
      riskFactorRating: 0,
      previousScore: 1.5,
    }, DEFAULT_CONFIG);

    expect(result.score).toBe(0.6);
    expect(result.trendDelta).toBe(-0.9);
    expect(result.trend).toBe('improving');
  });

  test('score change within +/-0.4 returns stable', () => {
    const result = calculatePestPressureScore({
      clientRating: 1,
      technicianRating: 2,
      reServiceImpact: 0,
      recurringIssueRating: 0,
      riskFactorRating: 0,
      previousScore: 0.9,
    }, DEFAULT_CONFIG);

    // 1*0.25 + 2*0.30 = 0.85, delta = -0.05 → stable
    expect(result.score).toBe(0.9);
    expect(result.trend).toBe('stable');
  });

  test('score increase of 0.5 to 0.9 returns increasing', () => {
    const result = calculatePestPressureScore({
      clientRating: 2,
      technicianRating: 3,
      reServiceImpact: 0,
      recurringIssueRating: 0,
      riskFactorRating: 0,
      previousScore: 0.8,
    }, DEFAULT_CONFIG);

    // 2*0.25 + 3*0.30 = 1.4, delta = +0.6 → increasing
    expect(result.score).toBe(1.4);
    expect(result.trendDelta).toBe(0.6);
    expect(result.trend).toBe('increasing');
  });

  test('score increase of 1.0+ returns significant_increase', () => {
    const result = calculatePestPressureScore({
      clientRating: 3,
      technicianRating: 4,
      reServiceImpact: 2,
      recurringIssueRating: 1,
      riskFactorRating: 1,
      previousScore: 1.0,
    }, DEFAULT_CONFIG);

    // 3*0.25 + 4*0.30 + 2*0.20 + 1*0.15 + 1*0.10 = 0.75 + 1.20 + 0.40 + 0.15 + 0.10 = 2.6
    expect(result.score).toBe(2.6);
    expect(result.trendDelta).toBe(1.6);
    expect(result.trend).toBe('significant_increase');
  });

  test('label thresholds resolve correctly across all bands (six-band scheme, owner ruling 2026-09-24)', () => {
    const bands = [
      { value: 0.0, key: 'none' },
      { value: 0.4, key: 'none' },
      { value: 0.5, key: 'very_low' },
      { value: 1.4, key: 'very_low' },
      { value: 1.5, key: 'low' },
      { value: 2.4, key: 'low' },
      { value: 2.5, key: 'moderate' },
      { value: 3.4, key: 'moderate' },
      { value: 3.5, key: 'elevated' },
      { value: 4.4, key: 'elevated' },
      { value: 4.5, key: 'high' },
      { value: 5.0, key: 'high' },
    ];

    for (const band of bands) {
      const result = calculatePestPressureScore({
        clientRating: band.value,
        technicianRating: band.value,
        reServiceImpact: band.value,
        recurringIssueRating: band.value,
        riskFactorRating: band.value,
        previousScore: null,
      }, DEFAULT_CONFIG);
      expect(result.score).toBeCloseTo(band.value, 1);
      expect(result.label.key).toBe(band.key);
    }
  });

  test('historical score stores config snapshot (deep clone, not reference)', () => {
    const config = { ...DEFAULT_CONFIG };
    const result = calculatePestPressureScore({
      clientRating: 1,
      technicianRating: 1,
      reServiceImpact: 1,
      recurringIssueRating: 1,
      riskFactorRating: 1,
      previousScore: null,
    }, config);

    expect(result.configSnapshot).toEqual(JSON.parse(JSON.stringify(config)));
    expect(result.configSnapshot).not.toBe(config);
    expect(result.calculationVersion).toBe(config.calculationVersion);
    expect(result.componentScores.clientRating).toEqual({ value: 1, weight: 25, present: true });
  });

  test('treat_missing_as_zero substitutes 0 for null inputs', () => {
    const config = { ...DEFAULT_CONFIG, missingDataBehavior: 'treat_missing_as_zero' };
    const result = calculatePestPressureScore({
      clientRating: null,
      technicianRating: 4,
      reServiceImpact: null,
      recurringIssueRating: null,
      riskFactorRating: null,
      previousScore: null,
    }, config);

    // Only technician contributes: 4 * 0.30 = 1.2
    expect(result.score).toBe(1.2);
    expect(result.dataCompleteness).toBe('partial');
  });

  test('require_minimum returns insufficient when minimum unmet', () => {
    const config = { ...DEFAULT_CONFIG, missingDataBehavior: 'require_minimum' };
    const result = calculatePestPressureScore({
      clientRating: null,
      technicianRating: null,
      reServiceImpact: null,
      recurringIssueRating: null,
      riskFactorRating: 3,
      previousScore: null,
    }, config);

    // riskFactorRating alone doesn't satisfy requireOneOf: ['technicianRating','clientRating','history']
    expect(result.score).toBeNull();
    expect(result.dataCompleteness).toBe('insufficient');
  });

  test('all three missingDataBehavior modes produce distinct results on a single non-core component', () => {
    const singleRiskInput = {
      clientRating: null,
      technicianRating: null,
      reServiceImpact: null,
      recurringIssueRating: null,
      riskFactorRating: 3,
      previousScore: null,
    };

    const requireMin = calculatePestPressureScore(singleRiskInput, {
      ...DEFAULT_CONFIG,
      missingDataBehavior: 'require_minimum',
    });
    expect(requireMin.score).toBeNull();
    expect(requireMin.dataCompleteness).toBe('insufficient');

    const recalc = calculatePestPressureScore(singleRiskInput, {
      ...DEFAULT_CONFIG,
      missingDataBehavior: 'recalculate_available_components',
    });
    expect(recalc.score).toBe(3.0);
    expect(recalc.dataCompleteness).toBe('partial');

    const asZero = calculatePestPressureScore(singleRiskInput, {
      ...DEFAULT_CONFIG,
      missingDataBehavior: 'treat_missing_as_zero',
    });
    // riskFactor weight is 10%, missing components treated as 0 -> 3 * 0.10 = 0.3
    expect(asZero.score).toBe(0.3);
    expect(asZero.dataCompleteness).toBe('partial');
  });

  test('all-null inputs return insufficient in every missingDataBehavior mode', () => {
    const empty = {
      clientRating: null,
      technicianRating: null,
      reServiceImpact: null,
      recurringIssueRating: null,
      riskFactorRating: null,
      previousScore: null,
    };
    for (const missingDataBehavior of ['require_minimum', 'recalculate_available_components', 'treat_missing_as_zero']) {
      const result = calculatePestPressureScore(empty, { ...DEFAULT_CONFIG, missingDataBehavior });
      expect(result.score).toBeNull();
      expect(result.dataCompleteness).toBe('insufficient');
    }
  });

  test('require_minimum accepts history when reServiceImpact or recurringIssue present', () => {
    const config = { ...DEFAULT_CONFIG, missingDataBehavior: 'require_minimum' };
    const result = calculatePestPressureScore({
      clientRating: null,
      technicianRating: null,
      reServiceImpact: 3,
      recurringIssueRating: null,
      riskFactorRating: 2,
      previousScore: null,
    }, config);

    // reService 3*(20/30) + risk 2*(10/30) = 2 + 0.6667 = 2.6667 → 2.7
    expect(result.score).toBe(2.7);
    expect(result.dataCompleteness).toBe('partial');
  });

  test('rejects out-of-range component values', () => {
    expect(() => calculatePestPressureScore({
      clientRating: 6,
      technicianRating: 1,
      reServiceImpact: 1,
      recurringIssueRating: 1,
      riskFactorRating: 1,
      previousScore: null,
    }, DEFAULT_CONFIG)).toThrow(RangeError);

    expect(() => calculatePestPressureScore({
      clientRating: -1,
      technicianRating: 1,
      reServiceImpact: 1,
      recurringIssueRating: 1,
      riskFactorRating: 1,
      previousScore: null,
    }, DEFAULT_CONFIG)).toThrow(RangeError);
  });

  test('explanation copy matches trend state', () => {
    const lowStable = calculatePestPressureScore({
      clientRating: 0,
      technicianRating: 1,
      reServiceImpact: 0,
      recurringIssueRating: 0,
      riskFactorRating: 0,
      previousScore: 0.3,
    }, DEFAULT_CONFIG);
    // 1*0.30 = 0.3, delta 0 → stable. Six-band scheme: label is 'none'
    // (0-0.4), which isLowOrVeryLow also treats as low → stable_low copy.
    expect(lowStable.summary).toMatch(/remains low/);

    const moderateStable = calculatePestPressureScore({
      clientRating: 3,
      technicianRating: 3,
      reServiceImpact: 3,
      recurringIssueRating: 3,
      riskFactorRating: 3,
      previousScore: 3.3,
    }, DEFAULT_CONFIG);
    // All components equal 3 → weighted average is 3.0 regardless of
    // weights. delta -0.3 → stable. Six-band scheme: 3.0 falls in
    // 'moderate' (2.5-3.4), outside isLowOrVeryLow's none/very_low/low
    // set, so stable_other copy applies.
    expect(moderateStable.score).toBe(3.0);
    expect(moderateStable.label.key).toBe('moderate');
    expect(moderateStable.trend).toBe('stable');
    expect(moderateStable.summary).toMatch(/stable compared/);
  });
});

describe('componentWeights audit field (codex P2 regression guard)', () => {
  // Before the fix, componentWeights was a copy of config.weights, taken
  // before the missing-data behavior could renormalize anything. In
  // partial-data cases the stored map said "this score used weight 25
  // for client" when in fact the engine had renormalized client out of
  // the calculation entirely. The audit field now reports the EFFECTIVE
  // weights — what the engine actually applied per component on this run.

  test('complete data: effective weights == raw configured weights', () => {
    const result = calculatePestPressureScore({
      clientRating: 3,
      technicianRating: 3,
      reServiceImpact: 3,
      recurringIssueRating: 3,
      riskFactorRating: 3,
      previousScore: null,
    }, DEFAULT_CONFIG);
    expect(result.componentWeights).toEqual({
      client: 25,
      technician: 30,
      reService: 20,
      recurring: 15,
      risk: 10,
    });
  });

  test('missing client (recalculate_available_components): client weight = 0, others renormalize to 100', () => {
    const result = calculatePestPressureScore({
      clientRating: null,
      technicianRating: 4,
      reServiceImpact: 2,
      recurringIssueRating: 0,
      riskFactorRating: 1,
      previousScore: null,
    }, DEFAULT_CONFIG);
    // Raw: technician 30, reService 20, recurring 15, risk 10 → sum 75
    // Renormalized: 30/75=40%, 20/75=26.67→26.7%, 15/75=20%, 10/75=13.33→13.3%
    expect(result.componentWeights.client).toBe(0);
    expect(result.componentWeights.technician).toBeCloseTo(40, 1);
    expect(result.componentWeights.reService).toBeCloseTo(26.7, 1);
    expect(result.componentWeights.recurring).toBeCloseTo(20, 1);
    expect(result.componentWeights.risk).toBeCloseTo(13.3, 1);
    // Sum must be ~100 — the post-renorm contract.
    const sum = Object.values(result.componentWeights).reduce((a, b) => a + b, 0);
    expect(sum).toBeCloseTo(100, 0);
  });

  test('treat_missing_as_zero: effective weights == raw config weights even when components missing', () => {
    const cfg = { ...DEFAULT_CONFIG, missingDataBehavior: 'treat_missing_as_zero' };
    const result = calculatePestPressureScore({
      clientRating: null,
      technicianRating: 3,
      reServiceImpact: 3,
      recurringIssueRating: 3,
      riskFactorRating: 3,
      previousScore: null,
    }, cfg);
    expect(result.componentWeights).toEqual({
      client: 25,
      technician: 30,
      reService: 20,
      recurring: 15,
      risk: 10,
    });
  });

  test('insufficient data: effective weights are all zero (score was not computed)', () => {
    const result = calculatePestPressureScore({
      clientRating: null,
      technicianRating: null,
      reServiceImpact: null,
      recurringIssueRating: null,
      riskFactorRating: null,
      previousScore: null,
    }, DEFAULT_CONFIG);
    expect(result.score).toBeNull();
    expect(result.componentWeights).toEqual({
      client: 0,
      technician: 0,
      reService: 0,
      recurring: 0,
      risk: 0,
    });
    // Raw config weights remain recoverable from the snapshot for any
    // consumer that needs them.
    expect(result.configSnapshot.weights).toEqual(DEFAULT_CONFIG.weights);
  });
});
