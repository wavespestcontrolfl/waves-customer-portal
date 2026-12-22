/**
 * Tree & Shrub typed checklist (owner spec 2026-06-12, Phase 2 §6; simplified
 * 2026-07-21 and again 2026-07-23): the tech types scope + condition only —
 * condition detail comes from the AI photo review, treatments derive from
 * the recorded products. Covers the schema shape, owner-template Today's
 * Result composition, the legacy-field cutover, and the ported legacy
 * closeout compliance (N/P blackout, pollinator, IRAC/FRAC, products,
 * photos, injection redirect).
 */
const {
  REQUIRED_FINDINGS_FIELDS,
  customerLabelForValue,
  findBannedCustomerCopy,
  validateTypedFindings,
  buildTodaysResult,
  buildTypedReportSnapshot,
  findingsSchemaForType,
  getActivityIndicator,
} = require('../services/service-report/activity-indicators');
const { PROJECT_TYPES } = require('../services/project-types');
const { validateTreeShrubTypedCompliance, deriveTreeShrubTreatments, dropSprayGallonsWithoutLiquidApplication, hasLiquidApplication } = require('../services/tree-shrub-closeout');

const BASE_VALUES = {
  plant_groups: 'Palms, Shrubs, Ornamentals',
  landscape_condition: 'Fair',
  treatments_completed: 'Fertilizer, Palm fertilizer, Insect treatment',
  customer_recommendations: 'Avoid over-pruning, Keep mulch off trunks / stems, Monitor decline',
};

// The hand-entered condition/detail fields left the PRIMARY form 2026-07-23
// (the AI photo review is the source there). They survive as companionOnly:
// COMPANION T&S sections on combined visits run no per-line photo
// assessment, so hand capture stays the only condition source there (codex
// P2 on #2950). A primary submission carrying any of them must reject as an
// unknown field — the primary cutover is total, not soft.
const COMPANION_ONLY_FIELD_KEYS = [
  'observed_conditions', 'palms_serviced', 'palm_condition',
  'palm_nutrient_stress', 'spear_leaf_condition', 'canopy_density',
  'palm_trunk_concern', 'ganoderma_conk_observed', 'injection_recommended',
  'pest_pressure', 'disease_pressure', 'deficiency_symptoms',
  'new_growth_present', 'pruning_issue_observed', 'irrigation_issue_observed',
  'bed_weed_pressure', 'pre_emergent_applied', 'mulch_depth_concern',
  'weed_breakthrough_areas',
];

describe('tree & shrub schema', () => {
  test('insect evidence fields follow the backend evidence gate; pollinator and rotation fields do not', () => {
    const prior = process.env.GATE_TS_PEST_CHECK;
    try {
      delete process.env.GATE_TS_PEST_CHECK;
      const dark = new Map(findingsSchemaForType('tree_shrub').fields.map((field) => [field.key, field]));
      expect([...dark.keys()]).not.toEqual(expect.arrayContaining(['insect_target', 'insect_life_stage', 'insect_preventive_reason']));
      expect(dark.get('pollinator_status')).toMatchObject({ pesticideOnly: true, pesticideComplianceWhen: 'insect' });
      expect(dark.get('irac_frac_logged')).toMatchObject({ pesticideOnly: true, pesticideComplianceWhen: 'rotation' });

      process.env.GATE_TS_PEST_CHECK = 'true';
      for (const companion of [false, true]) {
        const live = new Map(findingsSchemaForType('tree_shrub', { companion }).fields.map((field) => [field.key, field]));
        expect(live.get('insect_target')).toMatchObject({ pesticideComplianceWhen: 'insect_live' });
        expect(live.get('insect_life_stage')).toMatchObject({ pesticideComplianceWhen: 'insect_live' });
        expect(live.get('insect_preventive_reason')).toMatchObject({ pesticideComplianceWhen: 'insect_preventive' });
      }
    } finally {
      if (prior === undefined) delete process.env.GATE_TS_PEST_CHECK;
      else process.env.GATE_TS_PEST_CHECK = prior;
    }
  });

  test('primary slice carries the simplified sections and a required core', () => {
    const config = PROJECT_TYPES.tree_shrub;
    expect(config).toBeTruthy();
    const primarySections = new Set(findingsSchemaForType('tree_shrub').fields.map((f) => f.section));
    for (const section of ['Service scope', 'Treatments', 'Compliance', 'Recommendations']) {
      expect(primarySections.has(section)).toBe(true);
    }
    // Owner directive 2026-07-23: the detail modules are gone from the
    // PRIMARY form — the AI photo review carries condition detail there.
    for (const section of ['Observed conditions', 'Palm module', 'Shrub & ornamental module', 'Bed & pre-emergent module']) {
      expect(primarySections.has(section)).toBe(false);
    }
    // Nothing is typed by hand on the primary form (owner 2026-12-22); a
    // companion section still needs scope, condition and treatments.
    expect(findingsSchemaForType('tree_shrub').requiredFields).toEqual([]);
    expect(findingsSchemaForType('tree_shrub', { companion: true }).requiredFields)
      .toEqual(['plant_groups', 'landscape_condition', 'treatments_completed']);
    // Next-step chip picker/requirement retired (owner ruling 2026-09-27).
    expect(findingsSchemaForType('tree_shrub').nextStepRequired).toBeUndefined();
  });

  test('simplified-closeout field flags (owner directives 2026-07-21 / 2026-07-23)', () => {
    const schema = findingsSchemaForType('tree_shrub');
    const byKey = Object.fromEntries(schema.fields.map((f) => [f.key, f]));
    // Treatments never render on the PRIMARY form — derived from products at
    // completion (companion sections render it as a dropdown; the shared
    // products list on combined visits can't be attributed per line).
    expect(byKey.treatments_completed.autoFilled).toBe(true);
    expect(byKey.treatments_completed.type).toBe('multi_select');
    // The manual condition/detail fields are gone from the primary slice.
    for (const key of COMPANION_ONLY_FIELD_KEYS) {
      expect({ key, present: key in byKey }).toEqual({ key, present: false });
    }
    // Core scope fields stay primary.
    expect(byKey.plant_groups.detail).toBe(false);
    expect(byKey.landscape_condition.detail).toBe(false);
    // The primary expander carries EXACTLY the pricing-calibration capture
    // (owner-approved 2026-08-08, T&S reprice lane) — optional + internal,
    // so the required simplified closeout is untouched and none of it can
    // reach the customer report. Any other detail field on the primary
    // slice is a regression against the 2026-07-21 simplification.
    // spray_mix_gallons + hedge_linear_ft_serviced: owner 2026-10-21
    // spray-volume groundwork, same optional + internal shape as bed sqft.
    // palm_count_large / palm_types_seen / palm_symptoms: owner 2026-10-23,
    // the same optional + internal shape (nothing required).
    expect(schema.fields.filter((f) => f.detail).map((f) => f.key).sort()).toEqual([
      'access_difficulty', 'bed_sqft_serviced', 'hedge_linear_ft_serviced', 'palm_count_large', 'palm_count_total',
      'palm_symptoms', 'palm_types_seen', 'shrub_density', 'spray_mix_gallons', 'tree_count_total',
    ]);
    for (const key of ['bed_sqft_serviced', 'palm_count_total', 'palm_count_large', 'palm_types_seen', 'palm_symptoms', 'tree_count_total', 'shrub_density', 'access_difficulty', 'spray_mix_gallons', 'hedge_linear_ft_serviced']) {
      expect({ key, internal: byKey[key].internal, required: byKey[key].required })
        .toEqual({ key, internal: true, required: false });
    }
    // Compliance renders only once a pesticide product is on the visit.
    expect(byKey.pollinator_status.pesticideOnly).toBe(true);
    expect(byKey.irac_frac_logged.pesticideOnly).toBe(true);
    // Multi-value fields are dropdowns; the comma-joined storage contract
    // is shared with chips so downstream consumers are unaffected.
    expect(byKey.plant_groups.type).toBe('multi_select');
    expect(byKey.customer_recommendations.type).toBe('multi_select');
  });

  test('bed_sqft_serviced validates numerically at entry — free text must not vanish at the reconcile parse (pre-push P1)', () => {
    const submit = (bedSqft) => validateTypedFindings({
      type: 'tree_shrub',
      expectedType: 'tree_shrub',
      enforceRequired: false,
      values: { bed_sqft_serviced: bedSqft },
    });
    expect(submit('2400').ok).toBe(true);
    expect(submit('2,400').ok).toBe(true); // dictation digit-grouping
    expect(submit('12400').ok).toBe(true); // above count's 4-digit ceiling by design
    expect(submit(2400).ok).toBe(true);
    expect(submit('about two thousand').ok).toBe(false);
    expect(submit('24o0').ok).toBe(false);
  });

  test('companion slice keeps the condition detail fields behind the expander (codex P2 on #2950)', () => {
    // Combined visits (lawn + T&S companion) run no per-line AI assessment,
    // so the companion form retains the hand-entered condition capture the
    // primary form dropped — collapsed as optional detail, exactly as the
    // pre-cutover form served them.
    const companion = findingsSchemaForType('tree_shrub', { companion: true });
    const byKey = Object.fromEntries(companion.fields.map((f) => [f.key, f]));
    for (const key of COMPANION_ONLY_FIELD_KEYS) {
      expect({ key, present: key in byKey, detail: byKey[key]?.detail }).toEqual({ key, present: true, detail: true });
    }
    // The companion core matches the primary core.
    expect(byKey.plant_groups.detail).toBe(false);
    expect(byKey.landscape_condition.detail).toBe(false);
  });

  test('no pest activity gauge — condition narrative leads instead', () => {
    expect(getActivityIndicator('tree_shrub')).toBeNull();
    expect(findingsSchemaForType('tree_shrub').activity).toBeNull();
  });

  test('compliance fields serve as internal; customer-facing fields do not', () => {
    const schema = findingsSchemaForType('tree_shrub');
    const byKey = Object.fromEntries(schema.fields.map((f) => [f.key, f]));
    expect(byKey.pollinator_status.internal).toBe(true);
    expect(byKey.irac_frac_logged.internal).toBe(true);
    expect(byKey.plant_groups.internal).toBe(false);
    expect(byKey.customer_recommendations.internal).toBe(false);
  });

  test('the schema slice no longer serves the retired next-step chip list', () => {
    expect(findingsSchemaForType('tree_shrub').nextStepChips).toBeUndefined();
  });
});

describe('spray mix gallons need a liquid application (Codex #6398 r15)', () => {
  const granular = { productId: 'g1', applicationMethod: 'granular_broadcast' };
  const foliar = { productId: 'f1', applicationMethod: 'foliar_spray' };
  const drench = { productId: 'd1', applicationMethod: 'soil_drench' };
  test('the recorded method decides; the catalog default stands in when the input carries none', () => {
    expect(hasLiquidApplication([granular], [{ id: 'g1', application_method: 'granular_broadcast' }])).toBe(false);
    expect(hasLiquidApplication([granular, foliar], [])).toBe(true);
    expect(hasLiquidApplication([drench], [])).toBe(true);
    // Every spray method the full form offers counts; granular / bait /
    // station / injection do not (Codex #6398 r17: liquid fertilizers
    // default to broadcast_spray).
    for (const method of ['broadcast_spray', 'perimeter_spray', 'spot_treatment', 'fog_ulv', 'pin_stream']) {
      expect(hasLiquidApplication([{ productId: 'x', applicationMethod: method }], [])).toBe(true);
    }
    for (const method of ['granular_broadcast', 'bait_placement', 'station_check', 'trunk_injection']) {
      expect(hasLiquidApplication([{ productId: 'x', applicationMethod: method }], [])).toBe(false);
    }
    // Catalog default foliar, tech recorded nothing → liquid.
    expect(hasLiquidApplication([{ productId: 'c1' }], [{ id: 'c1', application_method: 'foliar_spray' }])).toBe(true);
    // Tech recorded granular over a catalog foliar default → not liquid.
    expect(hasLiquidApplication([{ productId: 'c1', applicationMethod: 'granular_broadcast' }], [{ id: 'c1', application_method: 'foliar_spray' }])).toBe(false);
    expect(hasLiquidApplication([], [])).toBe(false);
  });
  test('a granular-only visit drops spray_mix_gallons from the typed values in place; a sprayed visit keeps them', () => {
    const granularOnly = { plant_groups: 'Shrubs', spray_mix_gallons: '5', hedge_linear_ft_serviced: '120' };
    expect(dropSprayGallonsWithoutLiquidApplication(granularOnly, [granular], [])).toBe(granularOnly);
    expect(granularOnly).toEqual({ plant_groups: 'Shrubs', hedge_linear_ft_serviced: '120' });
    const sprayed = { plant_groups: 'Shrubs', spray_mix_gallons: '5' };
    dropSprayGallonsWithoutLiquidApplication(sprayed, [granular, foliar], []);
    expect(sprayed.spray_mix_gallons).toBe('5');
    // No gallons submitted: nothing to do, no key invented.
    const none = { plant_groups: 'Shrubs' };
    dropSprayGallonsWithoutLiquidApplication(none, [], []);
    expect(none).toEqual({ plant_groups: 'Shrubs' });
    expect(dropSprayGallonsWithoutLiquidApplication(null, [], [])).toBeNull();
  });
  test('companion T&S values (combined visit, shared products list) drop spray_mix_gallons even beside a liquid product (Codex #6398 r24)', () => {
    const companion = { plant_groups: 'Shrubs', spray_mix_gallons: '5', hedge_linear_ft_serviced: '120' };
    dropSprayGallonsWithoutLiquidApplication(companion, [foliar], [], { attributable: false });
    expect(companion).toEqual({ plant_groups: 'Shrubs', hedge_linear_ft_serviced: '120' });
    const primary = { plant_groups: 'Shrubs', spray_mix_gallons: '5' };
    dropSprayGallonsWithoutLiquidApplication(primary, [foliar], [], { attributable: true });
    expect(primary.spray_mix_gallons).toBe('5');
  });
});

describe('owner template composition', () => {
  test('condition-led headline + scope + treatments, no next-step sentence (picker retired 2026-09-27)', () => {
    const result = buildTodaysResult({
      projectType: 'tree_shrub',
      reportTypeLabel: 'Tree & Shrub Service Summary',
      values: BASE_VALUES,
      activity: null,
      visitSequence: 1,
    });
    expect(result.headline).toBe('Overall landscape condition is fair.');
    expect(result.body).toContain('Completed Tree & Shrub service for the palms, shrubs and ornamentals.');
    expect(result.body).toContain('applied ornamental fertilizer');
    expect(result.body).toContain('applied palm fertilizer');
    expect(result.nextStep).toBeNull();
    expect(findBannedCustomerCopy(JSON.stringify(result))).toEqual([]);
  });

  test('primary completions compose without a palm note — the fields no longer exist there (owner 2026-07-23)', () => {
    // BASE_VALUES is the post-cutover primary shape (no Ganoderma/trunk
    // fields), so even a palms-in-scope primary visit composes without the
    // reassurance sentence; palm detail reaches the customer through the AI
    // photo review on the V2 report.
    const result = buildTodaysResult({
      projectType: 'tree_shrub',
      reportTypeLabel: 'Tree & Shrub Service Summary',
      values: BASE_VALUES,
      chips: ['Monitor plant response'],
      activity: null,
      visitSequence: 1,
    });
    expect(result.body).not.toContain('Ganoderma');
  });

  test('companion values keep the coupled Ganoderma reassurance / flag (codex P2 on #2950)', () => {
    // Companion sections still hand-capture the palm module, so their
    // Today's Result keeps the owner-template palm note.
    const companionValues = { ...BASE_VALUES, ganoderma_conk_observed: 'No', palm_trunk_concern: 'No' };
    const clean = buildTodaysResult({
      projectType: 'tree_shrub',
      reportTypeLabel: 'Tree & Shrub Service Summary',
      values: companionValues,
      chips: ['Continue Tree & Shrub program'],
      activity: null,
      visitSequence: 1,
    });
    expect(clean.body).toContain('No visible Ganoderma conks or trunk decay were observed on the palms today.');

    const flagged = buildTodaysResult({
      projectType: 'tree_shrub',
      reportTypeLabel: 'Tree & Shrub Service Summary',
      values: { ...companionValues, ganoderma_conk_observed: 'Yes', landscape_condition: 'Declining' },
      chips: ['Arborist review recommended'],
      activity: null,
      visitSequence: 1,
    });
    // No pointer to recommendations the visit may not carry (owner ruling
    // 2026-09-27 retired the chips; Codex r5 #5116).
    expect(flagged.headline).toBe('Overall landscape condition is declining.');
    expect(flagged.body).toContain('A possible Ganoderma conk was observed on a palm — an arborist evaluation is recommended.');

    const trunkConcern = buildTodaysResult({
      projectType: 'tree_shrub',
      reportTypeLabel: 'Tree & Shrub Service Summary',
      values: { ...companionValues, palm_trunk_concern: 'Yes' },
      chips: ['Monitor plant response'],
      activity: null,
      visitSequence: 1,
    });
    expect(trunkConcern.body).toContain('No visible Ganoderma conks were observed on the palms today.');
    expect(trunkConcern.body).not.toContain('or trunk decay');

    // Stray palm values never claim palm findings on a non-palm visit.
    const nonPalm = buildTodaysResult({
      projectType: 'tree_shrub',
      reportTypeLabel: 'Tree & Shrub Service Summary',
      values: { ...companionValues, plant_groups: 'Shrubs' },
      chips: ['Continue Tree & Shrub program'],
      activity: null,
      visitSequence: 1,
    });
    expect(nonPalm.body).not.toContain('Ganoderma');
  });
});

describe('validation', () => {
  test('the minimal scope + condition submission passes with nothing else', () => {
    const result = validateTypedFindings({
      type: 'tree_shrub',
      values: {
        plant_groups: 'Palms, Shrubs',
        landscape_condition: 'Good',
      },
      expectedType: 'tree_shrub',
      enforceRequired: true,
    });
    expect(result.ok).toBe(true);
    expect(result.missing).toEqual([]);
  });

  test('companion-only fields reject as unknown on the PRIMARY path — the cutover is total (owner 2026-07-23)', () => {
    // A stale client (or restored pre-cutover draft that escaped the client
    // prune) submitting any companion-only field on a primary completion
    // must fail loudly, not persist hand-entered condition data the primary
    // form can no longer edit.
    for (const key of COMPANION_ONLY_FIELD_KEYS) {
      const result = validateTypedFindings({
        type: 'tree_shrub',
        values: { ...BASE_VALUES, [key]: key === 'palms_serviced' ? '4' : 'Yes' },
        expectedType: 'tree_shrub',
        enforceRequired: true,
      });
      expect({ key, ok: result.ok }).toEqual({ key, ok: false });
      expect(result.errors.join(' ')).toMatch(new RegExp(`Unknown findings field: ${key}`));
    }
  });

  test('companion submissions accept the condition detail fields (codex P2 on #2950)', () => {
    const result = validateTypedFindings({
      type: 'tree_shrub',
      values: {
        plant_groups: 'Palms, Shrubs',
        landscape_condition: 'Good',
        treatments_completed: 'Fertilizer',
        observed_conditions: 'Scale, Yellowing / chlorosis',
        palm_condition: 'Fair',
        ganoderma_conk_observed: 'No',
        pest_pressure: 'Light',
      },
      expectedType: 'tree_shrub',
      enforceRequired: true,
      companion: true,
    });
    expect(result.ok).toBe(true);
    expect(result.missing).toEqual([]);
  });

  test('companion cross-field coherence still enforced (No-major-issues / palm scope / pre-emergent)', () => {
    const base = {
      plant_groups: 'Palms, Shrubs',
      landscape_condition: 'Fair',
      treatments_completed: 'Fertilizer',
    };
    for (const extra of [
      { observed_conditions: 'No major issues observed, Scale' },
      { observed_conditions: 'No major issues observed', pest_pressure: 'Heavy' },
      { observed_conditions: 'No major issues observed', ganoderma_conk_observed: 'Yes' },
      { observed_conditions: 'No major issues observed', pruning_issue_observed: 'Yes' },
    ]) {
      const result = validateTypedFindings({
        type: 'tree_shrub',
        values: { ...base, ...extra },
        expectedType: 'tree_shrub',
        enforceRequired: true,
        companion: true,
      });
      expect(result.ok).toBe(false);
      expect(result.errors.join(' ')).toMatch(/No major issues observed/);
    }

    const palmScope = validateTypedFindings({
      type: 'tree_shrub',
      values: { ...base, plant_groups: 'Shrubs, Hedges', palm_condition: 'Fair', ganoderma_conk_observed: 'No' },
      expectedType: 'tree_shrub',
      enforceRequired: true,
      companion: true,
    });
    expect(palmScope.ok).toBe(false);
    expect(palmScope.errors.join(' ')).toMatch(/Palms is not among the serviced plant groups/);

    const preEmergent = validateTypedFindings({
      type: 'tree_shrub',
      values: { ...base, treatments_completed: 'Inspection only', pre_emergent_applied: 'Yes' },
      expectedType: 'tree_shrub',
      enforceRequired: true,
      companion: true,
    });
    expect(preEmergent.ok).toBe(false);
    expect(preEmergent.errors.join(' ')).toMatch(/Pre-emergent applied/);
  });

  test('"Inspection only" cannot ride with applied treatments', () => {
    const result = validateTypedFindings({
      type: 'tree_shrub',
      values: { ...BASE_VALUES, treatments_completed: 'Inspection only, Fertilizer' },
      expectedType: 'tree_shrub',
      enforceRequired: true,
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/Inspection only/);
  });
});

describe('palm capture fields (owner 2026-10-23)', () => {
  const schema = findingsSchemaForType('tree_shrub');
  const byKey = Object.fromEntries(schema.fields.map((f) => [f.key, f]));
  const PALM_VALUES = {
    palm_count_total: '9',
    palm_count_large: '2',
    palm_types_seen: 'Queen palm, Sabal / cabbage palm',
    palm_symptoms: 'Frizzle-top (new fronds yellow / small / withered), Browning / bronzing fronds',
  };
  const validate = (extra, enforceRequired = true) => validateTypedFindings({
    type: 'tree_shrub', expectedType: 'tree_shrub', enforceRequired, values: { ...BASE_VALUES, ...extra },
  });

  test('count and multi_select types, labels per the owner ruling', () => {
    expect(byKey.palm_count_total.label).toBe('Palms on property (all sizes)');
    expect(byKey.palm_count_large).toMatchObject({ type: 'count', label: 'Large palms (canopy wider than about 15 ft)' });
    expect(byKey.palm_types_seen.type).toBe('multi_select');
    expect(byKey.palm_symptoms.type).toBe('multi_select');
    expect(byKey.palm_symptoms.options).toEqual([
      'None seen', 'Frizzle-top (new fronds yellow / small / withered)', 'Yellow / orange spotting on older fronds',
      'Browning / bronzing fronds', 'Spear leaf collapse', 'Unsure (something looks wrong)',
    ]);
    expect(byKey.palm_types_seen.options).toEqual(
      require('../config/tree-shrub-field-guide.json').palmTypes.rows.map((row) => row.name),
    );
  });

  test('multi_select options hold no comma: storage is comma-joined, a comma would shred the chip', () => {
    for (const key of ['palm_types_seen', 'palm_symptoms']) {
      for (const option of byKey[key].options) expect({ key, option, comma: option.includes(',') }).toEqual({ key, option, comma: false });
    }
  });

  test('nothing is required: a submission with no palm field passes the required-core check', () => {
    expect(validate({}).ok).toBe(true);
    expect(REQUIRED_FINDINGS_FIELDS.tree_shrub).toEqual([]);
    for (const key of ['palm_count_total', 'palm_count_large', 'palm_types_seen', 'palm_symptoms']) {
      expect(byKey[key].required).toBe(false);
      expect(byKey[key].requiredUnless).toBeFalsy();
    }
  });

  test('all four palm fields validate together and reject off-list or non-numeric values', () => {
    expect(validate(PALM_VALUES).ok).toBe(true);
    expect(validate({ palm_count_large: 'many' }).ok).toBe(false);
    expect(validate({ palm_types_seen: 'Banana palm' }).ok).toBe(false);
    expect(validate({ palm_symptoms: 'Wilting' }).ok).toBe(false);
  });

  // The Fast Complete T&S sheet posts exactly these keys (FastCompleteTreeShrubSheet
  // completionBody): no treatments_completed, no customer_recommendations. The
  // route (complete-scheduled-service.js) strips treatments_completed, runs this
  // validator with enforceRequired, then the banned-copy scan over every string
  // value, then buildTypedReportSnapshot on the same values.
  const FAST_COMPLETE_VALUES = {
    plant_groups: 'Palms, Shrubs',
    landscape_condition: 'Good',
    ...PALM_VALUES,
  };

  test('Fast Complete sheet values (palm keys, no recommendations) pass the route validation; absent palm keys still pass', () => {
    const run = (values) => validateTypedFindings({ type: 'tree_shrub', expectedType: 'tree_shrub', enforceRequired: true, values });
    expect(run(FAST_COMPLETE_VALUES).ok).toBe(true);
    const { palm_count_total, palm_count_large, palm_types_seen, palm_symptoms, ...bare } = FAST_COMPLETE_VALUES;
    expect([palm_count_total, palm_count_large, palm_types_seen, palm_symptoms]).toHaveLength(4);
    expect(run(bare).ok).toBe(true);
  });

  test('no palm option or value trips the customer banned-copy scan the route runs over every string value', () => {
    for (const key of ['palm_types_seen', 'palm_symptoms']) {
      for (const option of byKey[key].options) expect({ option, hits: findBannedCustomerCopy(option) }).toEqual({ option, hits: [] });
    }
    for (const value of Object.values(FAST_COMPLETE_VALUES)) expect(findBannedCustomerCopy(value)).toEqual([]);
  });

  test('the frozen snapshot keeps the Fast Complete palm values under the typed keys, and estimate-actuals reads the count', () => {
    const { buildActualsRow } = require('../services/estimate-actuals')._private;
    const snapshot = buildTypedReportSnapshot({
      projectType: 'tree_shrub',
      values: { ...FAST_COMPLETE_VALUES },
      serviceKey: 'tree_shrub_program',
      serviceLabel: 'Tree & Shrub Care Program',
      visitSequence: 1,
      activity: null,
    });
    for (const key of Object.keys(PALM_VALUES)) expect(snapshot.values[key]).toBe(PALM_VALUES[key]);
    const row = buildActualsRow({
      serviceRecord: {
        id: 'sr-palm', customer_id: 'cust-palm', service_line: 'tree_shrub', service_date: '2026-10-23',
        service_data: JSON.stringify({ typedReportSnapshot: snapshot }),
      },
      scheduledService: { id: 'ss-palm' },
      estimate: { id: 'est-palm', estimate_data: {} },
      completion: {},
      productCount: '0',
    });
    expect(JSON.parse(row.actual).treeShrub.palmCount).toBe(9);
  });

  test('customer-facing findings carry no palm label, key or value', () => {
    const snapshot = buildTypedReportSnapshot({
      projectType: 'tree_shrub',
      values: { ...FAST_COMPLETE_VALUES },
      serviceKey: 'tree_shrub_program',
      serviceLabel: 'Tree & Shrub Care Program',
      visitSequence: 1,
      activity: null,
    });
    const customerText = JSON.stringify({ findings: snapshot.findings, todaysResult: snapshot.todaysResult });
    for (const needle of ['palm_count', 'palm_types_seen', 'palm_symptoms', 'Frizzle-top', 'Queen palm', 'Large palms', 'Palm types seen']) {
      expect(customerText).not.toContain(needle);
    }
  });

  test('palm fields persist in the snapshot values but never reach customer findings', () => {
    const snapshot = buildTypedReportSnapshot({
      projectType: 'tree_shrub',
      values: { ...BASE_VALUES, ...PALM_VALUES },
      serviceKey: 'tree_shrub_program',
      serviceLabel: 'Tree & Shrub Care Program',
      visitSequence: 1,
      activity: null,
    });
    const findingKeys = snapshot.findings.map((f) => f.fieldKey);
    for (const key of Object.keys(PALM_VALUES)) {
      expect(findingKeys).not.toContain(key);
      expect(snapshot.values[key]).toBe(PALM_VALUES[key]);
    }
    expect(findingKeys).toEqual(['plant_groups', 'landscape_condition', 'treatments_completed', 'customer_recommendations']);
  });
});

describe('snapshot', () => {
  test('a visit with no scope and no condition still tells what was done, and claims no condition', () => {
    const values = { treatments_completed: 'Foliar treatment, Fertilizer' };
    expect(validateTypedFindings({ type: 'tree_shrub', values, expectedType: 'tree_shrub', enforceRequired: true }).ok).toBe(true);
    const { todaysResult } = buildTypedReportSnapshot({
      projectType: 'tree_shrub', values, serviceKey: 'tree_shrub_program', serviceLabel: 'Tree & Shrub Care Program', visitSequence: 2, activity: null,
    });
    expect(todaysResult.headline).toBe('Tree & Shrub Care Program completed today');
    expect(todaysResult.body).toBe('We completed a foliar treatment and applied ornamental fertilizer today.');
  });

  test('internal compliance fields never reach customer findings; values persist', () => {
    const snapshot = buildTypedReportSnapshot({
      projectType: 'tree_shrub',
      values: { ...BASE_VALUES, pollinator_status: 'No blooms or no bees', irac_frac_logged: 'Yes' },
      serviceKey: 'tree_shrub_program',
      serviceLabel: 'Tree & Shrub Care Program',
      visitSequence: 1,
      activity: null,
    });
    const findingKeys = snapshot.findings.map((f) => f.fieldKey);
    expect(findingKeys).not.toContain('pollinator_status');
    expect(findingKeys).not.toContain('irac_frac_logged');
    expect(snapshot.values.pollinator_status).toBe('No blooms or no bees');
    // The customer-visible findings are exactly the simplified scope story.
    expect(findingKeys).toEqual(['plant_groups', 'landscape_condition', 'treatments_completed', 'customer_recommendations']);
    expect(findBannedCustomerCopy(JSON.stringify(snapshot))).toEqual([]);
  });

  test('detail-field value labels stay renderable (legacy snapshots + companion sections)', () => {
    // Old visits persisted these fields into their immutable snapshots, and
    // companion sections still collect them live — the copy maps must keep
    // rendering them even though the primary form no longer does.
    expect(customerLabelForValue('ganoderma_conk_observed', 'Yes')).toContain('arborist');
    expect(customerLabelForValue('pre_emergent_applied', 'Yes')).toContain('Pre-emergent');
    expect(customerLabelForValue('new_growth_present', 'No')).toBe('No new growth observed yet');
  });
});

describe('ported closeout compliance (typed path)', () => {
  const manateeService = { city: 'Bradenton', scheduled_date: '2026-07-15' };
  const photos = [{ url: 'a' }, { url: 'b' }];
  const product = (id, name, extra = {}) => ({ productId: id, totalAmount: 2, amountUnit: 'oz', name, ...extra });
  const row = (id, name) => ({ id, name });

  test.each([
    ['Sarasota side', { service_address_city: 'Lakewood Ranch', service_address_zip: '34240' }, false],
    ['Manatee side', { service_address_city: 'Lakewood Ranch', service_address_zip: '34202' }, true],
    ['unstamped Sarasota home', { city: 'Lakewood Ranch', customer_zip: '34240' }, false],
    ['unstamped Manatee home', { city: 'Lakewood Ranch', customer_zip: '34202' }, true],
    ['unknown part of Lakewood Ranch', { service_address_city: 'Lakewood Ranch' }, false],
    ['shared postal ZIP', { service_address_city: 'Sarasota', service_address_zip: '34243' }, false],
    ['county name on a street sign', { service_address_line1: '8 Manatee Avenue' }, false],
    ['second property with a partial stamp', {
      address_line1: '1 First Street', city: 'Parrish', customer_zip: '34219',
      service_address_line1: '2 Second Street',
    }, false],
  ])('a soil test qualifies NutriRoot only at a resolved Manatee property (%s)', (_label, service, eligible) => {
    const { soilTestBasis } = require('../../shared/tree-shrub-fertilizer-evidence.json').nutriRoot;
    const name = 'Arborjet NutriRoot 2-2-3';
    const result = validateTreeShrubTypedCompliance({
      service, serviceDate: '2026-11-19', completionPhotos: photos,
      values: { nutriroot_application_basis: soilTestBasis, nutriroot_soil_test_reference: 'Fixture soil test' },
      products: [product('nutrition', name)], productRows: [row('nutrition', name)],
    });
    expect(result.blocks.map((block) => block.code)).toEqual(eligible ? [] : ['tree_shrub_nutriroot_evidence_required']);
  });

  test('herbicide chips require a matching product (FDACS ledger, audit 2026-07-18 P2)', () => {
    // A pre-emergent is a pesticide application — completing the chip with
    // no product left service_products / property_application_history empty
    // while the typed summary claimed the application.
    const noProduct = validateTreeShrubTypedCompliance({
      service: manateeService,
      serviceDate: '2026-12-15',
      values: { ...BASE_VALUES, treatments_completed: 'Pre-emergent bed treatment' },
      products: [],
      productRows: [],
      completionPhotos: photos,
    });
    expect(noProduct.ok).toBe(false);
    expect(noProduct.blocks.map((b) => b.code)).toContain('tree_shrub_products_required');

    // An unrelated product must not satisfy the herbicide chip.
    const wrongProduct = validateTreeShrubTypedCompliance({
      service: manateeService,
      serviceDate: '2026-12-15',
      values: { ...BASE_VALUES, treatments_completed: 'Weed spot treatment' },
      products: [product('p8', 'Palm Fertilizer 8-2-12')],
      productRows: [row('p8', 'Palm Fertilizer 8-2-12')],
      completionPhotos: photos,
    });
    expect(wrongProduct.blocks.map((b) => b.code)).toContain('tree_shrub_products_required');

    // A SEAWEED biostimulant is not an herbicide (codex P2 r2 class —
    // 'weed' must match as a word, never inside 'seaweed').
    const seaweed = validateTreeShrubTypedCompliance({
      service: manateeService,
      serviceDate: '2026-12-15',
      values: { ...BASE_VALUES, treatments_completed: 'Weed spot treatment' },
      products: [product('p10', 'Seaweed Extract Biostimulant')],
      productRows: [row('p10', 'Seaweed Extract Biostimulant')],
      completionPhotos: photos,
    });
    expect(seaweed.blocks.map((b) => b.code)).toContain('tree_shrub_products_required');

    const withHerbicide = validateTreeShrubTypedCompliance({
      service: manateeService,
      serviceDate: '2026-12-15',
      values: { ...BASE_VALUES, treatments_completed: 'Pre-emergent bed treatment' },
      products: [product('p9', 'Barricade 4FL Pre-Emergent')],
      productRows: [row('p9', 'Barricade 4FL Pre-Emergent')],
      completionPhotos: photos,
    });
    expect(withHerbicide.blocks.map((b) => b.code)).not.toContain('tree_shrub_products_required');
    // Herbicides carry rotation history too (HRAC): the rotation-log
    // confirmation gates the application like IRAC/FRAC ones (codex P2 r3).
    expect(withHerbicide.blocks.map((b) => b.code)).toContain('tree_shrub_irac_frac_required');
    const withHerbicideLogged = validateTreeShrubTypedCompliance({
      service: manateeService,
      serviceDate: '2026-12-15',
      values: { ...BASE_VALUES, treatments_completed: 'Pre-emergent bed treatment', irac_frac_logged: 'Yes' },
      products: [product('p9', 'Barricade 4FL Pre-Emergent')],
      productRows: [row('p9', 'Barricade 4FL Pre-Emergent')],
      completionPhotos: photos,
    });
    expect(withHerbicideLogged.blocks.map((b) => b.code)).not.toContain('tree_shrub_irac_frac_required');
    expect(withHerbicideLogged.blocks.map((b) => b.code)).not.toContain('tree_shrub_products_required');
  });

  test('N/P fertilizer blocked in summer blackout window, allowed outside it', () => {
    const summer = validateTreeShrubTypedCompliance({
      service: manateeService,
      serviceDate: '2026-07-15',
      values: { ...BASE_VALUES, treatments_completed: 'Palm fertilizer' },
      products: [product('p1', 'Palm Fertilizer 8-2-12')],
      productRows: [row('p1', 'Palm Fertilizer 8-2-12')],
      completionPhotos: photos,
    });
    expect(summer.ok).toBe(false);
    expect(summer.blocks.map((b) => b.code)).toContain('tree_shrub_np_blackout');

    const winter = validateTreeShrubTypedCompliance({
      service: manateeService,
      serviceDate: '2026-12-15',
      values: { ...BASE_VALUES, treatments_completed: 'Palm fertilizer' },
      products: [product('p1', 'Palm Fertilizer 8-2-12')],
      productRows: [row('p1', 'Palm Fertilizer 8-2-12')],
      completionPhotos: photos,
    });
    expect(winter.blocks.map((b) => b.code)).not.toContain('tree_shrub_np_blackout');

    // 0-0-16 (no N, no P) passes even in the window.
    const summerSafe = validateTreeShrubTypedCompliance({
      service: manateeService,
      serviceDate: '2026-07-15',
      values: { ...BASE_VALUES, treatments_completed: 'Palm fertilizer' },
      products: [product('p2', 'Summer Palm 0-0-16')],
      productRows: [row('p2', 'Summer Palm 0-0-16')],
      completionPhotos: photos,
    });
    expect(summerSafe.blocks.map((b) => b.code)).not.toContain('tree_shrub_np_blackout');
  });

  test('the N/P blackout zone comes from the visit stamped address, the customer city only when unstamped', () => {
    const run = (service) => validateTreeShrubTypedCompliance({
      service,
      serviceDate: '2026-07-15',
      values: { ...BASE_VALUES, treatments_completed: 'Palm fertilizer' },
      products: [product('p1', 'Palm Fertilizer 8-2-12')],
      productRows: [row('p1', 'Palm Fertilizer 8-2-12')],
      completionPhotos: photos,
    }).blocks.map((b) => b.code);
    // A Manatee customer whose visit is at a North Port property: no blackout there.
    expect(run({ city: 'Bradenton', service_address_line1: '1 Test St', service_address_city: 'North Port' })).not.toContain('tree_shrub_np_blackout');
    // A North Port customer whose visit is at a Bradenton property: blackout.
    expect(run({ city: 'North Port', service_address_line1: '1 Test St', service_address_city: 'Bradenton' })).toContain('tree_shrub_np_blackout');
    // A street named for another zone never lifts the customer city's blackout.
    expect(run({ city: 'Bradenton', service_address_line1: '123 North Port Boulevard' })).toContain('tree_shrub_np_blackout');
    // A street-only stamp without a matching primary address retains the blackout.
    expect(run({ city: 'Bradenton', service_address_line1: '1 Test St' })).toContain('tree_shrub_np_blackout');
    // No stamp at all: the customer city, as before.
    expect(run({ city: 'Bradenton' })).toContain('tree_shrub_np_blackout');
    expect(run({ city: 'North Port' })).not.toContain('tree_shrub_np_blackout');
  });

  test('"No insecticide applied" contradicts a recorded insect product (Codex P1)', () => {
    const contradiction = validateTreeShrubTypedCompliance({
      service: manateeService,
      serviceDate: '2026-12-15',
      values: { ...BASE_VALUES, treatments_completed: 'Insect treatment', pollinator_status: 'No insecticide applied', irac_frac_logged: 'Yes' },
      products: [product('p3', 'Bifenthrin Pro')],
      productRows: [row('p3', 'Bifenthrin Pro')],
      completionPhotos: photos,
    });
    expect(contradiction.ok).toBe(false);
    expect(contradiction.blocks.map((b) => b.code)).toContain('tree_shrub_pollinator_status_contradiction');
  });

  test('insect products require pollinator status and block on active bees', () => {
    const missingStatus = validateTreeShrubTypedCompliance({
      service: manateeService,
      serviceDate: '2026-12-15',
      values: { ...BASE_VALUES, treatments_completed: 'Insect treatment' },
      products: [product('p3', 'Bifenthrin Pro')],
      productRows: [row('p3', 'Bifenthrin Pro')],
      completionPhotos: photos,
    });
    expect(missingStatus.blocks.map((b) => b.code)).toContain('tree_shrub_pollinator_status_required');

    const beesActive = validateTreeShrubTypedCompliance({
      service: manateeService,
      serviceDate: '2026-12-15',
      values: { ...BASE_VALUES, treatments_completed: 'Insect treatment', pollinator_status: 'Blooming — bees active', irac_frac_logged: 'Yes' },
      products: [product('p3', 'Bifenthrin Pro')],
      productRows: [row('p3', 'Bifenthrin Pro')],
      completionPhotos: photos,
    });
    expect(beesActive.blocks.map((b) => b.code)).toContain('tree_shrub_pollinator_block');

    const safe = validateTreeShrubTypedCompliance({
      service: manateeService,
      serviceDate: '2026-12-15',
      values: { ...BASE_VALUES, treatments_completed: 'Insect treatment', pollinator_status: 'No blooms or no bees', irac_frac_logged: 'Yes' },
      products: [product('p3', 'Bifenthrin Pro')],
      productRows: [row('p3', 'Bifenthrin Pro')],
      completionPhotos: photos,
    });
    expect(safe.ok).toBe(true);
  });

  test('pesticide products require the IRAC/FRAC confirmation', () => {
    const unlogged = validateTreeShrubTypedCompliance({
      service: manateeService,
      serviceDate: '2026-12-15',
      values: { ...BASE_VALUES, treatments_completed: 'Insect treatment', pollinator_status: 'No insecticide applied' },
      products: [product('p3', 'Bifenthrin Pro')],
      productRows: [row('p3', 'Bifenthrin Pro')],
      completionPhotos: photos,
    });
    expect(unlogged.blocks.map((b) => b.code)).toContain('tree_shrub_irac_frac_required');
  });

  test('application chips without recorded products are blocked', () => {
    const result = validateTreeShrubTypedCompliance({
      service: manateeService,
      serviceDate: '2026-12-15',
      values: { ...BASE_VALUES, treatments_completed: 'Fertilizer, Insect treatment' },
      products: [],
      productRows: [],
      completionPhotos: photos,
    });
    expect(result.blocks.map((b) => b.code)).toContain('tree_shrub_products_required');

    const inspectionOnly = validateTreeShrubTypedCompliance({
      service: manateeService,
      serviceDate: '2026-12-15',
      values: { ...BASE_VALUES, treatments_completed: 'Inspection only' },
      products: [],
      productRows: [],
      completionPhotos: photos,
    });
    expect(inspectionOnly.blocks.map((b) => b.code)).not.toContain('tree_shrub_products_required');
  });

  test('each regulated chip needs a MATCHING product — an unrelated one never satisfies it (Codex P2)', () => {
    // Fertilizer product alone cannot satisfy the insect chip: the
    // pollinator/IRAC gates would never see the insect application.
    const mismatch = validateTreeShrubTypedCompliance({
      service: manateeService,
      serviceDate: '2026-12-15',
      values: { ...BASE_VALUES, treatments_completed: 'Fertilizer, Insect treatment' },
      products: [product('p4', 'Ornamental 13-0-13')],
      productRows: [row('p4', 'Ornamental 13-0-13')],
      completionPhotos: photos,
    });
    const productBlocks = mismatch.blocks.filter((b) => b.code === 'tree_shrub_products_required');
    expect(productBlocks).toHaveLength(1);
    expect(productBlocks[0].message).toContain('Insect treatment');

    // Matching products for both chips clear the rule (pollinator + IRAC
    // recorded for the insect application).
    const matched = validateTreeShrubTypedCompliance({
      service: manateeService,
      serviceDate: '2026-12-15',
      values: { ...BASE_VALUES, treatments_completed: 'Fertilizer, Insect treatment', pollinator_status: 'No blooms or no bees', irac_frac_logged: 'Yes' },
      products: [product('p4', 'Ornamental 13-0-13'), product('p3', 'Bifenthrin Pro')],
      productRows: [row('p4', 'Ornamental 13-0-13'), row('p3', 'Bifenthrin Pro')],
      completionPhotos: photos,
    });
    expect(matched.blocks.map((b) => b.code)).not.toContain('tree_shrub_products_required');
  });

  test('product actuals, photo minimum, and injection redirect enforced', () => {
    const noActuals = validateTreeShrubTypedCompliance({
      service: manateeService,
      serviceDate: '2026-12-15',
      values: { ...BASE_VALUES, treatments_completed: 'Fertilizer' },
      products: [{ productId: 'p4', name: 'Ornamental 13-0-13' }],
      productRows: [row('p4', 'Ornamental 13-0-13')],
      completionPhotos: photos,
    });
    expect(noActuals.blocks.map((b) => b.code)).toContain('tree_shrub_product_actuals_required');

    const onePhoto = validateTreeShrubTypedCompliance({
      service: manateeService,
      serviceDate: '2026-12-15',
      values: { ...BASE_VALUES, treatments_completed: 'Inspection only' },
      products: [],
      productRows: [],
      completionPhotos: [{ url: 'a' }],
    });
    expect(onePhoto.blocks.map((b) => b.code)).toContain('tree_shrub_photos_required');

    const injection = validateTreeShrubTypedCompliance({
      service: manateeService,
      serviceDate: '2026-12-15',
      values: { ...BASE_VALUES, treatments_completed: 'Insect treatment', pollinator_status: 'No insecticide applied', irac_frac_logged: 'Yes' },
      products: [product('p5', 'Palm-Jet Mg')],
      productRows: [row('p5', 'Palm-Jet Mg')],
      completionPhotos: photos,
    });
    expect(injection.blocks.map((b) => b.code)).toContain('tree_shrub_injection_use_palm_flow');

    // A catalog row marked only by its trunk-injection method / label unit
    // (no injection word in the name) redirects to the palm flow too.
    const phospho = validateTreeShrubTypedCompliance({
      service: manateeService,
      serviceDate: '2026-12-15',
      values: { ...BASE_VALUES, treatments_completed: 'Disease treatment', pollinator_status: 'No insecticide applied', irac_frac_logged: 'Yes' },
      products: [product('p6', 'Arborjet PHOSPHO-Jet Systemic Fungicide')],
      productRows: [{ ...row('p6', 'Arborjet PHOSPHO-Jet Systemic Fungicide'), application_method: 'trunk_injection', default_unit: 'ml/inch dbh' }],
      completionPhotos: photos,
    });
    expect(phospho.blocks.map((b) => b.code)).toContain('tree_shrub_injection_use_palm_flow');
  });
});

describe('companion context (combined visits — codex P2)', () => {
  test('companion schema requires treatments and clears autoFilled', () => {
    const companionSchema = findingsSchemaForType('tree_shrub', { companion: true });
    const byKey = Object.fromEntries(companionSchema.fields.map((f) => [f.key, f]));
    expect(byKey.treatments_completed.required).toBe(true);
    expect(byKey.treatments_completed.autoFilled).toBe(false);
    expect(companionSchema.requiredFields).toContain('treatments_completed');
    // Primary schema unchanged: hidden + derived.
    const primary = findingsSchemaForType('tree_shrub');
    const primaryByKey = Object.fromEntries(primary.fields.map((f) => [f.key, f]));
    expect(primaryByKey.treatments_completed.autoFilled).toBe(true);
    expect(primaryByKey.treatments_completed.required).toBe(false);
  });

  test('companion validation requires treatments; primary does not', () => {
    const values = { plant_groups: 'Shrubs', landscape_condition: 'Good' };
    const companion = validateTypedFindings({
      type: 'tree_shrub', values, expectedType: 'tree_shrub', enforceRequired: true, companion: true,
    });
    expect(companion.ok).toBe(false);
    expect(companion.missing).toContain('treatments_completed');
    const primary = validateTypedFindings({
      type: 'tree_shrub', values, expectedType: 'tree_shrub', enforceRequired: true,
    });
    expect(primary.ok).toBe(true);
  });
});

describe('deriveTreeShrubTreatments (owner directive 2026-07-21)', () => {
  const cat = (over) => ({ id: 'p1', name: 'Product', category: '', ...over });
  const derive = (rows) => deriveTreeShrubTreatments({
    products: rows.map((r) => ({ productId: r.id })),
    productRows: rows,
  });

  test('no products → Inspection only', () => {
    expect(deriveTreeShrubTreatments({ products: [], productRows: [] })).toBe('Inspection only');
  });

  test('insecticide → Insect treatment; hort oil variant → Horticultural oil', () => {
    expect(derive([cat({ name: 'Dominion 2L', category: 'insecticide' })])).toContain('Insect treatment');
    const oil = derive([cat({ name: 'Horticultural Oil Concentrate', category: 'insecticide' })]);
    expect(oil).toContain('Horticultural oil');
    expect(oil).not.toContain('Insect treatment');
  });

  test('fertilizer → Fertilizer; palm blend → Palm fertilizer', () => {
    expect(derive([cat({ name: 'Ferromec AC 15-0-0', category: 'fertilizer' })])).toContain('Fertilizer');
    expect(derive([cat({ name: 'Palm Fertilizer 8-2-12', category: 'fertilizer' })])).toContain('Palm fertilizer');
  });

  test('fungicide and herbicide map to their chips; pre-emergent name wins', () => {
    expect(derive([cat({ name: 'Banner Maxx', category: 'fungicide' })])).toContain('Disease / fungicide treatment');
    expect(derive([cat({ name: 'SpeedZone', category: 'herbicide' })])).toContain('Weed spot treatment');
    expect(derive([cat({ name: 'Pre-Emergent Barricade', category: 'herbicide' })])).toContain('Pre-emergent bed treatment');
  });

  test('pre-emergent BRANDS/actives derive the pre-emergent chip, not weed spot (codex P2)', () => {
    for (const name of ['Barricade 4FL', 'Dimension 2EW', 'Prodiamine 65 WDG', 'Snapshot 2.5 TG', 'Specticle FLO', 'Gallery 75 DF']) {
      const out = derive([cat({ name, category: 'herbicide' })]);
      expect({ name, out }).toEqual({ name, out: expect.stringContaining('Pre-emergent bed treatment') });
      expect(out).not.toContain('Weed spot treatment');
    }
    // Post-emergent products still derive the spot chip.
    expect(derive([cat({ name: 'Roundup QuikPro', category: 'herbicide' })])).toContain('Weed spot treatment');
  });

  test('amendment-like products record the soil-amendment chip, never a pesticide claim', () => {
    for (const row of [
      cat({ name: 'Soil Conditioner Plus', category: 'amendment' }),
      cat({ name: 'Espoma Organic Soil Acidifier', category: 'Soil Amendment' }),
      cat({ name: 'LESCO CarbonPro-L w/ MobilEX Biostimulant Liquid Soil Amendment', category: 'soil_amendment' }),
    ]) {
      expect(derive([row])).toBe('Soil amendment / acidifier');
    }
  });

  test('blank-category insecticides classify by active or trade name (codex P1 r5)', () => {
    // Real prod rows whose only pesticide signal is the active ingredient.
    expect(derive([cat({ name: 'Delta Dust', category: '', active_ingredient: 'Deltamethrin 0.05%' })])).toBe('Insect treatment');
    expect(derive([cat({ name: 'Elector PSP', category: '', active_ingredient: 'Spinosad 44.2%' })])).toBe('Insect treatment');
    // Trade-name-only sparse row: Uncategorized, no active recorded.
    expect(derive([cat({ name: 'Bifen XTS', category: 'Uncategorized' })])).toBe('Insect treatment');
  });

  test('real spray oils derive the Horticultural oil chip, not generic insect (audit P1)', () => {
    expect(derive([cat({ name: 'SuffOil-X Spray Oil Emulsion', category: 'Insecticide', active_ingredient: 'Mineral oil 80%' })])).toBe('Horticultural oil');
    expect(derive([cat({ name: 'TriTek Spray Oil Emulsion', category: 'Insecticide', active_ingredient: 'Mineral oil' })])).toBe('Horticultural oil');
    expect(derive([cat({ name: 'Horticultural Oil Concentrate', category: 'insecticide' })])).toBe('Horticultural oil');
  });

  test('chelated micronutrient rows derive Micronutrients, not empty', () => {
    expect(derive([cat({ name: 'LESCO Chelated Iron Plus', category: 'Uncategorized', active_ingredient: 'Iron + N (foliar)' })])).toBe('Micronutrients');
  });

  test('support products (adjuvants/surfactants/PGRs) make NO treatment claim (codex P3 r4)', () => {
    for (const row of [
      cat({ name: 'LESCO 90/10 Nonionic Surfactant', category: 'Adjuvant' }),
      cat({ name: 'BRANDT Indicate 5', category: 'Adjuvant' }),
      cat({ name: 'Shortstop 2SC Plant Growth Regulator for Trees & Shrubs', category: 'Plant Growth Regulator' }),
    ]) {
      expect(derive([row])).toBe('');
    }
    // A support product beside a classified product adds nothing — the
    // classified chip stands alone.
    const mixed = derive([
      cat({ id: 'a', name: 'LESCO 90/10 Nonionic Surfactant', category: 'Adjuvant' }),
      cat({ id: 'b', name: 'Dominion 2L', category: 'insecticide' }),
    ]);
    expect(mixed).toBe('Insect treatment');
  });

  test('explicit soil_drench method derives the Soil drench chip; default foliar does not (codex P2 r6)', () => {
    const rows = [cat({ name: 'Merit 2F', category: 'Insecticide', active_ingredient: 'Imidacloprid' })];
    const drenched = deriveTreeShrubTreatments({
      products: [{ productId: 'p1', applicationMethod: 'soil_drench' }],
      productRows: rows,
    });
    expect(drenched).toContain('Soil drench');
    expect(drenched).toContain('Insect treatment');
    // foliar_spray is the T&S line-wide DEFAULT method — deriving from it
    // would stamp every report, so it must add nothing.
    const foliar = deriveTreeShrubTreatments({
      products: [{ productId: 'p1', applicationMethod: 'foliar_spray' }],
      productRows: rows,
    });
    expect(foliar).toBe('Insect treatment');
  });

  test('every derived chip is a legal treatments_completed option', () => {
    const options = PROJECT_TYPES.tree_shrub.findingsFields.find((f) => f.key === 'treatments_completed').options;
    const out = derive([
      cat({ id: 'a', name: 'Dominion 2L', category: 'insecticide' }),
      cat({ id: 'b', name: 'Palm Fertilizer 8-2-12', category: 'fertilizer' }),
      cat({ id: 'c', name: 'Banner Maxx', category: 'fungicide' }),
    ]);
    for (const chip of out.split(',').map((x) => x.trim())) {
      expect(options).toContain(chip);
    }
  });

  test('derived chips satisfy the chip↔product compliance rule by construction', () => {
    const rows = [cat({ name: 'Dominion 2L', category: 'insecticide' })];
    const values = {
      plant_groups: 'Shrubs',
      landscape_condition: 'Good',
      treatments_completed: deriveTreeShrubTreatments({ products: [{ productId: 'p1', amount: 2, amountUnit: 'oz' }], productRows: rows }),
      pollinator_status: 'No blooms or no bees',
      irac_frac_logged: 'Yes',
    };
    const result = validateTreeShrubTypedCompliance({
      service: { address_line1: '1 Test St', city: 'Parrish' },
      serviceDate: '2026-03-10',
      values,
      products: [{ productId: 'p1', amount: 2, amountUnit: 'oz' }],
      productRows: rows,
      completionPhotos: ['a', 'b'],
    });
    expect(result.blocks.filter((b) => b.code === 'tree_shrub_products_required')).toEqual([]);
  });
});
