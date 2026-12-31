'use strict';

const fs = require('fs');
const path = require('path');
const {
  priceBedBugTreatment,
  priceFlea,
  priceStingingInsect,
  priceWasp,
} = require('../services/pricing-engine/service-pricing');
const { generateEstimate } = require('../services/pricing-engine');
const { BED_BUG } = require('../services/pricing-engine/constants');
const { sanitizeClientIdentityFields } = require('../services/estimate-client-identity-fields');
const { savedFloorReplaySignals } = require('../services/estimate-floor-signal-replay');
const { normalizeRequirements } = require('../services/service-closeout-requirements');
const { deriveCloseoutFacts } = require('../services/closeout-status');
const { SERVICE_OPTION_SCHEMAS, validateIntent } = require('../services/estimator-engine/intent-schema');
const { _private: { buildSystemPrompt } } = require('../services/estimator-engine/intent-composer');
const migration = require('../models/migrations/20261203020000_specialty_fdacs_logs_and_crossfire_oz');

describe('Specialty household pests fix pack (2026-12-02 all rec)', () => {
  test('priceStingingInsect renders clean HORNET and HONEY_BEE names while legacy keeps raw tokens', () => {
    const hornet = priceStingingInsect({ species: 'HORNET', tier: 2 });
    const honeyBee = priceStingingInsect({ species: 'HONEY_BEE', tier: 2 });
    const legacyHornet = priceStingingInsect({ species: 'HORNET', tier: 2, legacySpecialty1126: true });

    expect(hornet.name).toBe('Stinging Insect — Hornets');
    expect(hornet.detail).toContain('Hornets');
    expect(honeyBee.name).toBe('Stinging Insect — Honeybees');
    expect(honeyBee.detail).toContain('Honeybees');
    expect(legacyHornet.name).toBe('Stinging Insect — HORNET');
  });

  test('priceWasp restricts free Tier-1 perk when species is passed and is not paper wasp or mud dauber', () => {
    const paperWasp = priceWasp({}, { baseTier: 1, species: 'PAPER_WASP', hasRecurringPest: true });
    const mudDauber = priceWasp({}, { baseTier: 1, species: 'MUD_DAUBER', hasRecurringPest: true });
    const hornet = priceWasp({}, { baseTier: 1, species: 'BALDFACED', hasRecurringPest: true });
    const omittedSpecies = priceWasp({}, { baseTier: 1, hasRecurringPest: true });

    expect(paperWasp.freeWithRecurringPestApplied).toBe(true);
    expect(paperWasp.price).toBe(0);
    expect(mudDauber.freeWithRecurringPestApplied).toBe(true);
    expect(mudDauber.price).toBe(0);
    expect(hornet.freeWithRecurringPestApplied).toBe(false);
    expect(hornet.price).toBe(150);
    expect(omittedSpecies.freeWithRecurringPestApplied).toBe(true);
    expect(omittedSpecies.price).toBe(0);
  });

  test('SUBCONTRACT bed bug heat & hybrid enforce rounded-up 1.25x vendor minimum while preserving size discount above floor and legacy replays', () => {
    const subHeatSmall = priceBedBugTreatment(
      { homeSqFt: 900, stories: 1 },
      {
        rooms: 1,
        legacyBedBugPrices1228: true, method: 'HEAT',
        severity: 'light',
        prepStatus: 'ready',
        occupancyType: 'singleFamily',
        equipment: 'SUBCONTRACT',
        heatScope: 'ROOMS_ONLY',
        subcontractCost: 1200,
      },
    );
    const subHeatCeil = priceBedBugTreatment(
      { homeSqFt: 1500, stories: 1 },
      {
        rooms: 1,
        legacyBedBugPrices1228: true, method: 'HEAT',
        severity: 'light',
        prepStatus: 'ready',
        occupancyType: 'singleFamily',
        equipment: 'SUBCONTRACT',
        heatScope: 'ROOMS_ONLY',
        subcontractCost: 1201,
      },
    );
    const subHeat3RoomsAboveFloor = priceBedBugTreatment(
      { homeSqFt: 900, stories: 1 },
      {
        rooms: 3,
        legacyBedBugPrices1228: true, method: 'HEAT',
        severity: 'light',
        prepStatus: 'ready',
        occupancyType: 'singleFamily',
        equipment: 'SUBCONTRACT',
        heatScope: 'ROOMS_ONLY',
        subcontractCost: 1200,
      },
    );
    const subHybridSmall = priceBedBugTreatment(
      { homeSqFt: 900, stories: 1 },
      {
        rooms: 1,
        legacyBedBugPrices1228: true, method: 'HYBRID',
        severity: 'light',
        prepStatus: 'ready',
        occupancyType: 'singleFamily',
        equipment: 'SUBCONTRACT',
        heatScope: 'ROOMS_ONLY',
        subcontractCost: 1200,
      },
    );
    const inhouseSmall = priceBedBugTreatment(
      { homeSqFt: 900, stories: 1 },
      {
        rooms: 1,
        legacyBedBugPrices1228: true, method: 'HEAT',
        severity: 'light',
        prepStatus: 'ready',
        occupancyType: 'singleFamily',
        equipment: 'INHOUSE',
        heatScope: 'ROOMS_ONLY',
      },
    );

    expect(subHeatSmall.multipliers.footprint).toBe(0.95);
    expect(subHeatSmall.price).toBe(1500);
    expect(subHeatCeil.price).toBe(1502); // Math.ceil(1201 * 1.25 = 1501.25)
    expect(subHeat3RoomsAboveFloor.price).toBe(Math.round(2250 * 0.95));
    expect(subHybridSmall.price).toBe(1500 + Math.round(250 * 0.95));
    expect(inhouseSmall.multipliers.footprint).toBe(0.95);
    expect(inhouseSmall.price).toBe(Math.round(1150 * 0.95));

    // Legacy replay preserves prior $1,425 / $1,663 price and strips client forgery
    const subInput = {
      homeSqFt: 900,
      stories: 1,
      services: {
        bedBug: {
          rooms: 1,
          method: 'HEAT',
          severity: 'light',
          prepStatus: 'ready',
          occupancyType: 'singleFamily',
          equipment: 'SUBCONTRACT',
          heatScope: 'ROOMS_ONLY',
          subcontractCost: 1200,
        },
      },
    };
    const freshEst = generateEstimate(subInput);
    expect(freshEst.pricingMetadata.legacyBedBugSubcontractFloor).toBe(false);
    expect(freshEst.lineItems.find((i) => i.service === 'bed_bug').price).toBe(1500);
    expect(savedFloorReplaySignals({ engineResult: freshEst }).legacyBedBugSubcontractFloor).toBe(false);

    const legacyEst = generateEstimate({ ...subInput, legacyBedBugSubcontractFloor: true });
    expect(legacyEst.pricingMetadata.legacyBedBugSubcontractFloor).toBe(true);
    expect(legacyEst.lineItems.find((i) => i.service === 'bed_bug').price).toBe(1425);
    expect(savedFloorReplaySignals({ engineInputs: subInput, result: { oneTime: { specItems: [{ service: 'bed_bug', price: 1425 }] } } }).legacyBedBugSubcontractFloor).toBe(true);
    // Saved quote whose ONLY bed bug evidence lives in result.oneTime.items (service key or label-only) replays legacy $1,425
    const oneTimeItemsOnly = { result: { oneTime: { items: [{ service: 'bed_bug', price: 1425 }] } } };
    expect(savedFloorReplaySignals(oneTimeItemsOnly).legacyBedBugSubcontractFloor).toBe(true);
    expect(generateEstimate({ ...subInput, ...savedFloorReplaySignals(oneTimeItemsOnly) }).lineItems.find((i) => i.service === 'bed_bug').price).toBe(1425);
    const labelOnlyItems = { result: { oneTime: { items: [{ label: 'Bed Bug Heat Treatment', price: 1425 }] } } };
    expect(savedFloorReplaySignals(labelOnlyItems).legacyBedBugSubcontractFloor).toBe(true);
    expect(generateEstimate({ ...subInput, ...savedFloorReplaySignals(labelOnlyItems) }).lineItems.find((i) => i.service === 'bed_bug').price).toBe(1425);
    expect(sanitizeClientIdentityFields({ legacyBedBugSubcontractFloor: true, homeSqFt: 900 }).legacyBedBugSubcontractFloor).toBeUndefined();

    // Request-only legacy draft (EstimateToolViewV2 writes 'BEDBUG') replays legacy $1,425 instead of new $1,500 floor
    const requestOnlyDraft = {
      engineRequest: {
        profile: { homeSqFt: 900, stories: 1 },
        selectedServices: ['BEDBUG'],
        options: {
          bedbugRooms: 1,
          bedbugMethod: 'HEAT',
          bedbugEquipment: 'SUBCONTRACT',
          bedbugSubcontractCost: 1200,
        },
      },
    };
    const requestOnlySignals = savedFloorReplaySignals(requestOnlyDraft);
    expect(requestOnlySignals.legacyBedBugSubcontractFloor).toBe(true);
    expect(generateEstimate({ ...subInput, ...requestOnlySignals }).lineItems.find((i) => i.service === 'bed_bug').price).toBe(1425);

    // Conflicting stamps across authoritative result and stale engineResult: authoritative container wins
    const authoritativeTrueStaleFalse = {
      result: {
        pricingMetadata: { legacyBedBugSubcontractFloor: true },
        oneTime: { specItems: [{ service: 'bed_bug', price: 1425 }] },
      },
      engineResult: {
        pricingMetadata: { legacyBedBugSubcontractFloor: false },
        lineItems: [{ service: 'bed_bug', price: 1500, legacyBedBugSubcontractFloor: false }],
      },
    };
    expect(savedFloorReplaySignals(authoritativeTrueStaleFalse).legacyBedBugSubcontractFloor).toBe(true);

    const authoritativeUnstampedStaleFalse = {
      result: {
        oneTime: { specItems: [{ service: 'bed_bug', price: 1425 }] },
      },
      engineResult: {
        lineItems: [{ service: 'bed_bug', price: 1500, legacyBedBugSubcontractFloor: false }],
      },
    };
    expect(savedFloorReplaySignals(authoritativeUnstampedStaleFalse).legacyBedBugSubcontractFloor).toBe(true);

    const authoritativeFalseStaleTrue = {
      result: {
        pricingMetadata: { legacyBedBugSubcontractFloor: false },
        oneTime: { specItems: [{ service: 'bed_bug', price: 1500, legacyBedBugSubcontractFloor: false }] },
      },
      engineResult: {
        pricingMetadata: { legacyBedBugSubcontractFloor: true },
        lineItems: [{ service: 'bed_bug', price: 1425, legacyBedBugSubcontractFloor: true }],
      },
    };
    expect(savedFloorReplaySignals(authoritativeFalseStaleTrue).legacyBedBugSubcontractFloor).toBe(false);

    // Adding subcontract bed bug heat to a saved unstamped lawn-only quote must use the NEW $1,500 floor
    const savedLawnOnlyQuote = {
      engineInputs: {
        homeSqFt: 900,
        lawnSqFt: 5000,
        services: { lawn: { tier: 'gold' } },
      },
      result: {
        lineItems: [{ service: 'lawn_care', monthly: 95, annual: 1140 }],
      },
    };
    const lawnOnlySignals = savedFloorReplaySignals(savedLawnOnlyQuote);
    expect(lawnOnlySignals.legacyBedBugSubcontractFloor).toBeUndefined();
    const replayedWithAddedHeat = generateEstimate({
      ...subInput,
      ...lawnOnlySignals,
      addedServiceKeys: [],
    });
    expect(replayedWithAddedHeat.lineItems.find((i) => i.service === 'bed_bug').price).toBe(1500);
  });

  test('INHOUSE ePro 600 capacity flags WHOLE_HOME >600 sf or 3+ rooms for manual review without changing price', () => {
    const oneRoom = priceBedBugTreatment(
      { homeSqFt: 1500, stories: 1 },
      {
        rooms: 1,
        legacyBedBugPrices1228: true, method: 'HEAT',
        severity: 'light',
        prepStatus: 'ready',
        occupancyType: 'singleFamily',
        equipment: 'INHOUSE',
        heatScope: 'ROOMS_ONLY',
      },
    );
    const twoRooms = priceBedBugTreatment(
      { homeSqFt: 1500, stories: 1 },
      {
        rooms: 2,
        legacyBedBugPrices1228: true, method: 'HEAT',
        severity: 'light',
        prepStatus: 'ready',
        occupancyType: 'singleFamily',
        equipment: 'INHOUSE',
        heatScope: 'ROOMS_ONLY',
      },
    );
    const wholeHomeOver600 = priceBedBugTreatment(
      { homeSqFt: 850, stories: 1 },
      {
        rooms: 1,
        legacyBedBugPrices1228: true, method: 'HEAT',
        severity: 'light',
        prepStatus: 'ready',
        occupancyType: 'singleFamily',
        equipment: 'INHOUSE',
        heatScope: 'WHOLE_HOME',
      },
    );
    const wholeHome1200 = priceBedBugTreatment(
      { homeSqFt: 1200, stories: 1 },
      {
        rooms: 1,
        legacyBedBugPrices1228: true, method: 'HEAT',
        severity: 'light',
        prepStatus: 'ready',
        occupancyType: 'singleFamily',
        equipment: 'INHOUSE',
        heatScope: 'WHOLE_HOME',
      },
    );
    const threeRoomsHybrid = priceBedBugTreatment(
      { homeSqFt: 1500, stories: 1 },
      {
        rooms: 3,
        legacyBedBugPrices1228: true, method: 'HYBRID',
        severity: 'light',
        prepStatus: 'ready',
        occupancyType: 'singleFamily',
        equipment: 'INHOUSE',
        heatScope: 'ROOMS_ONLY',
      },
    );

    expect(oneRoom.requiresManualReview).toBe(false);
    expect(oneRoom.manualReviewReasons).toEqual([]);
    expect(twoRooms.requiresManualReview).toBe(false);
    expect(wholeHomeOver600.requiresManualReview).toBe(true);
    expect(wholeHomeOver600.manualReviewReasons).toContain('bed_bug_heat_exceeds_single_unit_600sqft');
    expect(wholeHomeOver600.price).toBe(Math.round(850 * 2 * 0.95));
    expect(wholeHome1200.requiresManualReview).toBe(true);
    expect(wholeHome1200.manualReviewReasons).toContain('bed_bug_heat_exceeds_single_unit_600sqft');
    expect(wholeHome1200.price).toBe(2400);
    expect(threeRoomsHybrid.requiresManualReview).toBe(true);
    expect(threeRoomsHybrid.manualReviewReasons).toContain('bed_bug_heat_exceeds_single_unit_600sqft');
    expect(threeRoomsHybrid.price).toBe(2950);
  });

  test('priceFlea flags >4,000 sq ft homes for manual review without changing price', () => {
    const atCap = priceFlea({ homeSqFt: 4000, stories: 1, services: { flea: { complexity: 'light' } } });
    const overCap = priceFlea({ homeSqFt: 4800, stories: 2, services: { flea: { complexity: 'light' } } });

    expect(atCap.requiresManualReview).toBe(false);
    expect(atCap.manualReviewReasons).not.toContain('flea_home_over_4000_sqft_review');
    expect(overCap.requiresManualReview).toBe(true);
    expect(overCap.manualReviewReasons).toContain('flea_home_over_4000_sqft_review');
    expect(overCap.total).toBe(atCap.total);
  });

  test('estimator intent schema and composer prompt include bedBug severity=heavy', () => {
    expect(SERVICE_OPTION_SCHEMAS.bedBug.properties.severity.enum).toContain('heavy');
    expect(buildSystemPrompt()).toContain('light|moderate|heavy|severe');
    const validated = validateIntent({
      decision: 'draft',
      skip_reason: null,
      customer_name: 'Test Caller',
      customer_phone: '+19410000000',
      customer_email: 'test@example.com',
      address: '123 Example St, Testville, FL 34200',
      category: 'RESIDENTIAL',
      is_commercial: false,
      commercial_risk_type: null,
      commercial_subtype: null,
      service_interest_label: 'Bed Bug Chemical',
      services: {
        bedBug: {
          method: 'CHEMICAL',
          rooms: 2,
          severity: 'heavy',
          prepStatus: 'ready',
          occupancyType: 'singleFamily',
        },
      },
      evidence: [{ decision: 'bedBug', quote: 'two rooms, heavy bed bugs', speaker: 'caller' }],
      constraint_flags: [],
      uncertainties: [],
      confidence: 'high',
    });
    expect(validated.valid).toBe(true);
  });

  test('BED_BUG IGR note and EstimateToolViewV2 exclude Distance IGR and Live bee relocation', () => {
    expect(BED_BUG.chemical.productBasis.igr.notes.join(' ')).not.toMatch(/Distance IGR/i);
    expect(BED_BUG.chemical.materialPerRoomVisit1).toBe(50.42);
    const jsx = fs.readFileSync(
      path.join(__dirname, '../../client/src/pages/admin/EstimateToolViewV2.jsx'),
      'utf8',
    );
    expect(jsx).not.toMatch(/Live bee relocation/);
  });

  test('migration sets effective closeout requirements verified via normalizeRequirements, Crossfire 13 oz, and atomic jsonb_set IGR note', async () => {
    const updates = [];
    const rawCalls = [];
    const serviceRows = [
      {
        id: 'svc-bb',
        service_key: 'bed_bug_treatment',
        name: 'Bed Bug Treatment Service',
        category: 'pest_control',
        requires_service_report: true,
        requires_application_log: false,
        required_photo_count: 0,
        requires_customer_signature: false,
        requires_customer_notice: true,
        closeout_requirements_source: 'inferred_v1',
      },
      {
        id: 'svc-wasp',
        service_key: 'bee_wasp_removal',
        name: 'Bee / Wasp Nest Removal',
        category: 'specialty',
        requires_service_report: true,
        requires_application_log: false,
        required_photo_count: 0,
        requires_customer_signature: false,
        requires_customer_notice: false,
        closeout_requirements_source: 'inferred_v1',
      },
    ];

    const makeTableBuilder = (tableName) => {
      const builder = {
        whereIn: jest.fn(() => builder),
        forUpdate: jest.fn(() => builder),
        select: jest.fn(async () => (tableName === 'services' ? serviceRows : [])),
        where: jest.fn((cond) => {
          builder._where = cond;
          return builder;
        }),
        whereNull: jest.fn(() => builder),
        columnInfo: jest.fn(async () => ({
          requires_application_log: true,
          closeout_requirements_source: true,
          unit_size_oz: true,
          epa_reg_number: true,
        })),
        first: jest.fn(async () => {
          if (tableName === 'pricing_config') {
            return {
              data: {
                chemical: {
                  addedRoomPrice: 349,
                  productBasis: {
                    igr: {
                      product: 'TBD',
                      disabledUntilLabelVerified: true,
                      notes: [
                        'Do not assume Distance IGR is valid for indoor bed bug use unless internal label verification confirms it.',
                        'Custom operator note: never substitute Distance IGR indoors; call manager if Gentrol is out of stock.',
                        'Keep existing admin note.',
                      ],
                    },
                  },
                },
              },
            };
          }
          return null;
        }),
        update: jest.fn(async (payload) => {
          updates.push({ tableName, where: builder._where, payload });
          if (tableName === 'services' && builder._where?.id) {
            const target = serviceRows.find((r) => r.id === builder._where.id);
            if (target) Object.assign(target, payload);
          }
          return 1;
        }),
      };
      return builder;
    };

    const makeKnex = () => {
      const api = {
        schema: { hasTable: jest.fn(async () => true) },
        fn: { now: jest.fn(() => 'NOW()') },
        raw: jest.fn((sql, bindings) => {
          const token = { sql, bindings };
          rawCalls.push(token);
          return token;
        }),
        transaction: jest.fn(async (cb) => cb(trx)),
      };
      const trx = Object.assign((table) => makeTableBuilder(table), api);
      return Object.assign((table) => makeTableBuilder(table), api);
    };

    await migration.up(makeKnex());

    expect(serviceRows.every((r) => r.closeout_requirements_source === migration._internals.SOURCE_MARKER)).toBe(true);
    for (const row of serviceRows) {
      const normalized = normalizeRequirements(row);
      expect(normalized.requiresApplicationLog).toBe(true);
    }
    expect(normalizeRequirements(serviceRows[0]).requiresCustomerNotice).toBe(true);
    expect(normalizeRequirements(serviceRows[1]).requiresCustomerNotice).toBe(false);
    expect(updates.find((u) => u.tableName === 'products_catalog').payload.unit_size_oz).toBe(13.00);
    expect(rawCalls).toHaveLength(1);
    expect(rawCalls[0].sql).toContain('jsonb_set');
    const writtenNotes = JSON.parse(rawCalls[0].bindings[0]);
    expect(writtenNotes).toEqual([
      migration._internals.CLEAN_IGR_NOTE,
      'Custom operator note: never substitute Distance IGR indoors; call manager if Gentrol is out of stock.',
      'Keep existing admin note.',
    ]);
  });

  test('migration leaves customized Distance IGR notes untouched when seeded note is absent', async () => {
    const updates = [];
    const customOnlyNotes = [
      'Custom operator note: Distance IGR is outdoor ornamental only; verify Gentrol bottle before service.',
    ];
    const makeTableBuilder = (tableName) => {
      const builder = {
        whereIn: jest.fn(() => builder),
        forUpdate: jest.fn(() => builder),
        select: jest.fn(async () => []),
        where: jest.fn(() => builder),
        whereNull: jest.fn(() => builder),
        columnInfo: jest.fn(async () => ({
          requires_application_log: true,
          closeout_requirements_source: true,
          unit_size_oz: true,
          epa_reg_number: true,
        })),
        first: jest.fn(async () => (tableName === 'pricing_config'
          ? { data: { chemical: { productBasis: { igr: { notes: customOnlyNotes } } } } }
          : null)),
        update: jest.fn(async (payload) => {
          updates.push({ tableName, payload });
          return 1;
        }),
      };
      return builder;
    };
    const api = {
      schema: { hasTable: jest.fn(async () => true) },
      fn: { now: jest.fn(() => 'NOW()') },
      raw: jest.fn((sql, bindings) => ({ sql, bindings })),
      transaction: jest.fn(async (cb) => cb(trx)),
    };
    const trx = Object.assign((table) => makeTableBuilder(table), api);
    await migration.up(Object.assign((table) => makeTableBuilder(table), api));

    expect(updates.filter((u) => u.tableName === 'pricing_config')).toHaveLength(0);
  });

  test('performed specialty visit with explicit noPesticideApplied closes cleanly while unmarked or contradictory visits stay guarded', () => {
    const baseReq = {
      requiresServiceReport: true,
      requiresApplicationLog: true,
      requiredPhotoCount: 0,
      requiresCustomerSignature: false,
      requiresCustomerNotice: false,
      source: migration._internals.SOURCE_MARKER,
      frozen: true,
    };
    const baseVisit = { id: 'visit-wasp-1', status: 'completed', service_type: 'Bee / Wasp Nest Removal', completed_at: '2026-12-02T15:00:00Z' };

    // Physical removal with explicit noPesticideApplied=true closes cleanly without application rows
    const physicalRemoval = deriveCloseoutFacts({
      visit: baseVisit,
      record: { id: 'rec-1', status: 'completed', structured_notes: { visitOutcome: 'completed', noPesticideApplied: true } },
      requirements: baseReq,
      activeApplicationCount: 0,
      retractedApplicationCount: 0,
    });
    expect(physicalRemoval.facts.application).toMatchObject({
      state: 'not_required',
      reason: 'no_pesticide_applied',
      ruleSource: 'frozen_record',
    });
    expect(physicalRemoval.contradictions).toEqual([]);

    // Performed visit without noPesticideApplied still requires an application row
    const unmarkedZeroApps = deriveCloseoutFacts({
      visit: baseVisit,
      record: { id: 'rec-2', status: 'completed', structured_notes: { visitOutcome: 'completed' } },
      requirements: baseReq,
      activeApplicationCount: 0,
      retractedApplicationCount: 0,
    });
    expect(unmarkedZeroApps.facts.application).toMatchObject({
      state: 'pending',
      reason: 'no_application_rows',
    });

    // Contradiction if active application rows exist alongside noPesticideApplied=true
    const contradictory = deriveCloseoutFacts({
      visit: baseVisit,
      record: { id: 'rec-3', status: 'completed', structured_notes: { visitOutcome: 'completed', noPesticideApplied: true } },
      requirements: baseReq,
      activeApplicationCount: 1,
      retractedApplicationCount: 0,
    });
    expect(contradictory.facts.application).toMatchObject({
      state: 'done',
      reason: 'applications_despite_no_pesticide_flag',
    });
    expect(contradictory.contradictions.map((c) => c.code)).toContain('applications_on_no_pesticide_visit');

    // Contradiction still fires even when chemical area add-ons are present, and missing add-ons stay pending
    const addonReq = { ...baseReq, areaAddOnApplicationKeys: ['fire_ant_yard'], hostApplicationLog: true };
    const addonContradictory = deriveCloseoutFacts({
      visit: baseVisit,
      record: { id: 'rec-4', status: 'completed', structured_notes: { visitOutcome: 'completed', noPesticideApplied: true } },
      requirements: addonReq,
      activeApplicationCount: 1,
      retractedApplicationCount: 0,
      addOnApplications: { fire_ant_yard: { active: 1, recorded: 1, retracted: 0 } },
    });
    expect(addonContradictory.contradictions.map((c) => c.code)).toContain('applications_on_no_pesticide_visit');

    const addonMissing = deriveCloseoutFacts({
      visit: baseVisit,
      record: { id: 'rec-5', status: 'completed', structured_notes: { visitOutcome: 'completed', noPesticideApplied: true } },
      requirements: addonReq,
      activeApplicationCount: 0,
      retractedApplicationCount: 0,
      addOnApplications: {},
    });
    expect(addonMissing.facts.application).toMatchObject({
      state: 'pending',
      reason: 'no_application_rows',
      missingAddOns: ['fire_ant_yard'],
    });

    // Non-eligible services (lawn/pest) cannot waive required application logs via noPesticideApplied
    const lawnVisit = { id: 'visit-lawn-1', status: 'completed', service_type: 'Lawn Fertilization', service_key_snapshot: 'lawn_care', completed_at: '2026-12-02T15:00:00Z' };
    const lawnAttempt = deriveCloseoutFacts({
      visit: lawnVisit,
      record: { id: 'rec-6', status: 'completed', structured_notes: { visitOutcome: 'completed', noPesticideApplied: true } },
      requirements: baseReq,
      activeApplicationCount: 0,
      retractedApplicationCount: 0,
    });
    expect(lawnAttempt.facts.application).toMatchObject({
      state: 'pending',
      reason: 'no_application_rows',
    });

    // Optional-log visit still reports contradiction when noPesticideApplied=true has active applications
    const optionalLogContradiction = deriveCloseoutFacts({
      visit: baseVisit,
      record: { id: 'rec-7', status: 'completed', structured_notes: { visitOutcome: 'completed', noPesticideApplied: true } },
      requirements: { ...baseReq, requiresApplicationLog: false },
      activeApplicationCount: 1,
      retractedApplicationCount: 0,
    });
    expect(optionalLogContradiction.contradictions.map((c) => c.code)).toContain('applications_on_no_pesticide_visit');
  });
});
