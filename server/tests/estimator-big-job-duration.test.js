/**
 * Unit & integration coverage for calibrated estimator job durations,
 * 61–120m slot sizing, >120m office-schedule hold, 7 pure one-time big-job
 * catalog floors, and Admin schedule-estimates pre-fill.
 */

const {
  generateEstimate,
  priceLawnCare,
  priceTreeShrub,
  priceMosquito,
  priceMosquitoMisting,
  priceTermiteBait,
  priceTrenching,
  priceBoraCare,
  pricePreSlabTermiticide,
  priceBedBug,
  priceTopDressing,
  priceDethatching,
  pricePlugging,
  priceFoamDrill,
  priceRecurringFoam,
  priceSanitation,
  priceRodentExclusionV2,
} = require('../services/pricing-engine');
const {
  MULTI_HOUR_SELF_BOOK_CUTOFF_MINUTES,
  MULTI_DAY_THRESHOLD_MINUTES,
  TERMITE_BAIT_INSTALL_OFFICE_REASON,
  roundUpToQuarterHour,
  roundToNearestHour,
  estimateLineOnSiteMinutes,
  estimateVisitDurationSummary,
  evaluateMultiHourOfficeSchedule,
} = require('../services/pricing-engine/service-duration');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { serviceDurationMinutes } = require('../services/service-library');
const { resolveEstimateSlotProfile, resolveCatalogSlotProfile } = require('../services/estimate-slot-availability');
const { durationMinutesForRecurringService, seedRecurringFollowUpsForParent } = require('../services/estimate-converter');
const { _private: adminCustomersPrivate } = require('../routes/admin-customers');
const estimatePublic = require('../routes/estimate-public');

function baseProperty(overrides = {}) {
  return {
    homeSqFt: 2000,
    footprint: 2000,
    lotSqFt: 10000,
    turfSf: 5000,
    stories: 1,
    serviceZone: 'A',
    constructionMaterial: 'CBS',
    foundationType: 'Slab',
    roofType: 'Shingle',
    estimatedBedAreaSf: 1500,
    features: { complexity: 'standard', trees: 'light', shrubs: 'light', pestPressure: 'NORMAL' },
    ...overrides,
  };
}

describe('calibrated estimator job durations (service-duration.js & pricers)', () => {
  test('landscaping complexity never adds lawn minutes (owner 2026-12-24); pest pressure still does', () => {
    const minutes = (features, extra = {}) => priceLawnCare(
      baseProperty({ turfSf: 18500, ...extra, features: { trees: 'light', shrubs: 'light', ...features } }),
      { tier: 'enhanced' },
    ).estimatedOnSiteMinutes;
    // 12 + 18.5*2.5 = 58.25 -> 58
    for (const complexity of ['simple', 'moderate', 'complex']) {
      expect(minutes({ complexity, pestPressure: 'NORMAL' })).toBe(58);
    }
    expect(minutes({}, { landscapeComplexity: 'COMPLEX' })).toBe(58);
    expect(minutes({ complexity: 'moderate', pestPressure: 'HIGH' })).toBe(63);
  });

  test('lawn care tapers above 20k turf sf without inflating mega-estates or mutating cost floors', () => {
    const routine = priceLawnCare(baseProperty({ turfSf: 5000 }), { tier: 'enhanced' });
    expect(routine.estimatedOnSiteMinutes).toBeLessThanOrEqual(60);

    const oneAcre = priceLawnCare(baseProperty({ turfSf: 43560 }), { tier: 'enhanced' });
    // 12 + 20*2.5 + 23.56*1.25 = 91.45 -> 91
    expect(oneAcre.estimatedOnSiteMinutes).toBe(91);

    const threeAcres = priceLawnCare(baseProperty({ turfSf: 130680 }), { tier: 'enhanced' });
    // 12 + 20*2.5 + 110.68*1.25 = 200.35 -> 200
    expect(threeAcres.estimatedOnSiteMinutes).toBe(200);

    const estate147k = priceLawnCare(baseProperty({ turfSf: 147000 }), { tier: 'enhanced' });
    expect(estate147k.estimatedOnSiteMinutes).toBe(221);
    expect(estate147k.estimatedOnSiteMinutes).toBeLessThan(260);
  });

  test('mosquito scales across all treatable sq ft, apart from the reported labor cost, and never holds on margin', () => {
    const routine = priceMosquito(baseProperty({ lotSqFt: 10000, mosquitoTreatableSqFt: 8000 }));
    // 15 + 8*1.5 = 27
    expect(routine.estimatedOnSiteMinutes).toBe(27);
    // Reported labor uses the owner's cost minutes for the lot (30 here; 8 of 9 visits refill once more on the big lots: 100 then 105, 190 then 195) plus 10 of drive, at $35 an hour.
    expect(routine.costs.laborPerVisit).toBe(23.33);

    const oneAcre = priceMosquito(baseProperty({ lotSqFt: 43560, mosquitoTreatableSqFt: 35000 }));
    // 15 + 35*1.5 = 67.5 -> 68
    expect(oneAcre.estimatedOnSiteMinutes).toBe(68);
    expect(oneAcre.costs.laborPerVisit).toBe(66.76);
    expect(oneAcre.manualReviewReasons).not.toContain('margin_below_floor');

    const twoAcres = priceMosquito(baseProperty({ lotSqFt: 87120, mosquitoTreatableSqFt: 87120 }));
    // 15 + 87.12*1.5 = 145.68 -> 146
    expect(twoAcres.estimatedOnSiteMinutes).toBe(146);
    expect(twoAcres.costs.laborPerVisit).toBe(119.26);
    expect(twoAcres.manualReviewReasons).not.toContain('margin_below_floor');
  });

  test('mosquito misting install reports 2-tech crew minutes (office/margin display)', () => {
    const mist = priceMosquitoMisting(baseProperty(), { tier: 'standard', nozzles: 25, risers: 4 });
    // ((4 + 25*(12/60) + 4*(20/60)) / 2) * 60 = ((4 + 5 + 1.3333)/2)*60 = 310
    expect(mist.installEstimatedOnSiteMinutes).toBe(310);
  });

  test('termite bait install uses 30 + stations * 3 (20 st = 90m -> 2h) while quarterly checks stay null/untouched', () => {
    const bait14 = priceTermiteBait(baseProperty({ footprint: 2000 }), { system: 'trelona', perimeterLF: 260 });
    // ceil((260 + 12) / 20) = 14 stations -> 30 + 42 = 72m
    expect(bait14.stations).toBe(14);
    expect(bait14.installEstimatedOnSiteMinutes).toBe(72);
    expect(bait14.estimatedOnSiteMinutes).toBeUndefined();
    expect(estimateLineOnSiteMinutes(bait14, { isInstall: false })).toBeNull();
    expect(estimateLineOnSiteMinutes(bait14, { isInstall: true })).toBe(72);

    const bait20 = priceTermiteBait(baseProperty({ footprint: 3000 }), { system: 'trelona', perimeterLF: 380 });
    expect(bait20.stations).toBe(20);
    expect(bait20.installEstimatedOnSiteMinutes).toBe(90);
    expect(roundToNearestHour(bait20.installEstimatedOnSiteMinutes)).toBe(120);

    const bait24 = priceTermiteBait(baseProperty({ footprint: 4500 }), { system: 'trelona', perimeterLF: 460 });
    expect(bait24.stations).toBe(24);
    expect(bait24.installEstimatedOnSiteMinutes).toBe(102);
  });

  test('trenching computes solo benchmark 45 + dirtLF*1.5 + concreteLF*3.5 (150d+50c = 445m -> 7h)', () => {
    const dirtOnly = priceTrenching(baseProperty(), { perimeterLF: 200, concretePct: 0 });
    expect(dirtOnly.estimatedOnSiteMinutes).toBe(345);
    expect(roundToNearestHour(dirtOnly.estimatedOnSiteMinutes)).toBe(360);

    const mixed = priceTrenching(baseProperty(), { perimeterLF: 200, concretePct: 25 });
    // 150 dirt * 1.5 + 50 concrete * 3.5 + 45 = 225 + 175 + 45 = 445 -> rounds to 420 (7h)
    expect(mixed.estimatedOnSiteMinutes).toBe(445);
    expect(roundToNearestHour(mixed.estimatedOnSiteMinutes)).toBe(420);
  });

  test('rodent exclusion V2 computes owner sliding scale (30m 1st, +20m 2-4, +15m 5-8, +12m 9+) + boxes/linear/barrel + 1.25x high access and never double-counts sections', () => {
    const excl = priceRodentExclusionV2({
      standardWireMeshPoints: 10,
      advancedWireMeshPoints: 4,
      standardBirdBoxes: 2,
      meshSoftLF: 20,
      meshConcreteLF: 10,
      stories: 2,
    });
    // 14 pts sliding = 30+60+60+72 = 222; 4/14 adv * 1.25x -> 237.86; + 2*25 + 20*2 + 10*3 (120) = 358
    expect(excl.estimatedOnSiteMinutes).toBe(358);
    expect(excl.lineItems.length).toBeGreaterThanOrEqual(3);
    for (const row of excl.lineItems) {
      expect(row.jobEstimatedOnSiteMinutes).toBe(358);
    }

    const summary = estimateVisitDurationSummary({ engineResult: { lineItems: excl.lineItems } }, { serviceMode: 'one_time' });
    expect(summary.onSiteMinutes).toBe(358);
    expect(summary.exceedsSelfBookCutoff).toBe(true);
  });

  test('rodent exclusion V2 whole-home minimum without counted points falls back to max(90, homeSqFt/20)', () => {
    const wholeHome = priceRodentExclusionV2({ sealScope: 'whole_home', homeSqFt: 3200 });
    expect(wholeHome.estimatedOnSiteMinutes).toBe(160);
  });

  test('attic sanitation scales tier base with sqFt overage, debris overage, and access multiplier', () => {
    const light = priceSanitation({ tier: 'light', affectedSqFt: 300, insulationRemovalCuFt: 0, accessType: 'normal' });
    expect(light.estimatedOnSiteMinutes).toBe(120);

    const heavyTight = priceSanitation({ tier: 'heavy', affectedSqFt: 1500, insulationRemovalCuFt: 40, accessType: 'tight' });
    // (420 + (750/100)*6 + 15*5) * 1.25 = (420 + 45 + 75) * 1.25 = 675
    expect(heavyTight.estimatedOnSiteMinutes).toBe(675);
    expect(heavyTight.multiDay).toBe(true);
    expect(heavyTight.estimatedOnSiteMinutes).toBeGreaterThan(MULTI_DAY_THRESHOLD_MINUTES);
  });

  test('specialty pricers expose calibrated durations (Bora-Care, Pre-Slab, Bed Bug Chem, Dethatch, Top Dress, Plug, Foam, T&S)', () => {
    const bora = priceBoraCare({ atticSqFt: 2400 });
    expect(bora.estimatedOnSiteMinutes).toBe(20 + bora.gallons * 25);
    expect(bora.estimatedOnSiteMinutes).toBeGreaterThan(MULTI_HOUR_SELF_BOOK_CUTOFF_MINUTES);

    const preslabSmall = pricePreSlabTermiticide({ slabSqFt: 632 });
    const preslabMed = pricePreSlabTermiticide({ slabSqFt: 1200 });
    const preslabLarge = pricePreSlabTermiticide({ slabSqFt: 2500 });
    expect(preslabSmall.estimatedOnSiteMinutes).toBe(40); // 30 + ceil(382/250)*5 = 40
    expect(preslabMed.estimatedOnSiteMinutes).toBe(50);   // 30 + ceil(950/250)*5 = 50
    expect(preslabLarge.estimatedOnSiteMinutes).toBe(75); // 30 + ceil(2250/250)*5 = 75

    const bb1 = priceBedBug(1, 'CHEMICAL');
    const bb2 = priceBedBug(2, 'CHEMICAL');
    const bb3 = priceBedBug(3, 'CHEMICAL');
    expect(bb1.estimatedOnSiteMinutes).toBe(60);
    expect(bb2.estimatedOnSiteMinutes).toBe(75);
    expect(bb3.estimatedOnSiteMinutes).toBe(90);

    const dethatch = priceDethatching(5000, { grassType: 'bermuda', cleanupLevel: 'light' });
    expect(dethatch.estimatedOnSiteMinutes).toBe(Math.round(dethatch.timeMin));

    const td = priceTopDressing(5000, 'quarter', true);
    expect(td.estimatedOnSiteMinutes).toBe(Math.round((5000 / 130) * 1.5 + 45));

    const plug = pricePlugging(1000, 12);
    expect(plug.estimatedOnSiteMinutes).toBe(Math.round((plug.totalPlugs / 150) * 60));

    const foam5 = priceFoamDrill(5);
    const foam10 = priceFoamDrill(10);
    const foam15 = priceFoamDrill(15);
    expect(foam5.estimatedOnSiteMinutes).toBe(55);  // 15 + 5*8
    expect(foam10.estimatedOnSiteMinutes).toBe(95); // 15 + 10*8
    expect(foam15.estimatedOnSiteMinutes).toBe(135); // 15 + 15*8

    const foamRec15 = priceRecurringFoam(15, { cadence: 'quarterly' });
    expect(estimateLineOnSiteMinutes(foamRec15)).toBe(135);

    const ts = priceTreeShrub(baseProperty({ estimatedBedAreaSf: 8000, lotSqFt: 43560 }), { palmCount: 15 });
    expect(ts.estimatedOnSiteMinutes).toBe(Math.round(ts.onSiteMin));
  });

  test('already-sent live Bora-Care 3.3h quote (no estimatedOnSiteMinutes field yet) trips >2h hold and rounds to 3h', () => {
    const legacySentQuote = {
      estimate_data: {
        engineResult: {
          lineItems: [{ service: 'bora_care', atticSqFt: 2400, laborHrs: 3.3, price: 2450 }],
        },
        oneTimeBreakdown: {
          items: [{ service: 'bora_care', name: 'Bora-Care Attic Treatment', price: 2450 }],
        },
      },
    };
    const verdict = evaluateMultiHourOfficeSchedule(legacySentQuote, null, { serviceMode: 'one_time' });
    expect(verdict.multiHourOfficeSchedule).toBe(true);
    expect(verdict.onSiteMinutes).toBe(198);
    expect(verdict.slotMinutes).toBe(180);
    expect(verdict.multiDay).toBe(false);
  });

  test('Bora-Care uses owner 25m/gal + 20m setup formula (6 gal = 170m, 7 gal = 195m <= 3.5h) and whole-hour cutoff holds at >=2h30m', () => {
    const attic1554 = priceBoraCare({ atticSqFt: 1554 });
    expect(attic1554.gallons).toBe(6);
    expect(attic1554.estimatedOnSiteMinutes).toBe(170);
    const sevenGalBoraCare = priceBoraCare({ atticSqFt: 1850 });
    expect(sevenGalBoraCare.gallons).toBe(7);
    expect(sevenGalBoraCare.estimatedOnSiteMinutes).toBe(195);
    expect(sevenGalBoraCare.estimatedOnSiteMinutes).toBeLessThanOrEqual(210);

    const smallBora = priceBoraCare({ atticSqFt: 540 }, { atticV2: false });
    expect(smallBora.gallons).toBe(3);
    expect(smallBora.estimatedOnSiteMinutes).toBe(95);

    // 149m (2h29m) rounds down to 2h (120m) and fits the 2h self-book cap.
    const underHalfLine = { service: 'bora_care', laborHrs: 2, estimatedOnSiteMinutes: 149 };
    expect(estimateLineOnSiteMinutes(underHalfLine)).toBe(149);
    const underVerdict = evaluateMultiHourOfficeSchedule(
      { estimate_data: { engineResult: { lineItems: [underHalfLine] } } },
      null,
      { serviceMode: 'one_time' },
    );
    expect(underVerdict.multiHourOfficeSchedule).toBe(false);
    expect(underVerdict.onSiteMinutes).toBe(149);
    expect(underVerdict.slotMinutes).toBe(120);

    // 151m (2h31m) rounds up to 3h (180m) and holds for office scheduling.
    const overHalfLine = { service: 'bora_care', laborHrs: 2.5, estimatedOnSiteMinutes: 151 };
    const overVerdict = evaluateMultiHourOfficeSchedule(
      { estimate_data: { engineResult: { lineItems: [overHalfLine] } } },
      null,
      { serviceMode: 'one_time' },
    );
    expect(overVerdict.multiHourOfficeSchedule).toBe(true);
    expect(overVerdict.onSiteMinutes).toBe(151);
    expect(overVerdict.slotMinutes).toBe(180);
  });

  test('routine 4-service residential Platinum bundle stays self-bookable (never falsely held)', () => {
    const engineResult = generateEstimate({
      homeSqFt: 2000,
      footprint: 2000,
      lotSqFt: 10000,
      turfSf: 5000,
      stories: 1,
      serviceZone: 'A',
      estimatedBedAreaSf: 1500,
      services: { pest: true, lawn: true, treeShrub: true, mosquito: true },
    });
    const verdict = evaluateMultiHourOfficeSchedule({ estimate_data: { engineResult } }, null, { serviceMode: 'recurring' });
    expect(verdict.multiHourOfficeSchedule).toBe(false);
  });
});

describe('catalog 7 pure one-time big-job floors & termite_bait separation', () => {
  const SEVEN_KEYS = [
    'termite_trenching',
    'termite_liquid',
    'termite_installation_setup',
    'rodent_sanitation_heavy',
    'rodent_trapping_exclusion',
    'rodent_trapping_sanitation',
    'rodent_trapping_exclusion_sanitation',
  ];

  test.each(SEVEN_KEYS)('%s lifts from 60m default to min_duration_minutes floor', (serviceKey) => {
    expect(serviceDurationMinutes({
      service_key: serviceKey,
      default_duration_minutes: 60,
      min_duration_minutes: 150,
    })).toBe(150);
  });

  test('termite_bait recurring monitoring stays at 60m even if min_duration_minutes is larger', () => {
    expect(serviceDurationMinutes({
      service_key: 'termite_bait',
      default_duration_minutes: 60,
      min_duration_minutes: 120,
    })).toBe(60);
  });
});

describe('slot sizing under GATE_SCHEDULING_CAPACITY=plan (whole-hour rounding >60m; <=60m unchanged)', () => {
  const prevCap = process.env.GATE_SCHEDULING_CAPACITY;
  beforeAll(() => { process.env.GATE_SCHEDULING_CAPACITY = 'plan'; });
  afterAll(() => {
    if (prevCap === undefined) delete process.env.GATE_SCHEDULING_CAPACITY;
    else process.env.GATE_SCHEDULING_CAPACITY = prevCap;
  });

  test('one-time 2-room bed bug chemical (68m -> 1h) and 3-room (90m -> 2h) round to nearest whole hour while routine pest stays 60m', () => {
    const routineEst = {
      estimate_data: {
        oneTimeBreakdown: { items: [{ service: 'one_time_pest', name: 'One-Time Pest Control', price: 249 }] },
        engineResult: { lineItems: [{ service: 'one_time_pest', diagnosticEstimatedMinutes: 35, price: 249 }] },
      },
    };
    expect(resolveEstimateSlotProfile(routineEst, { serviceMode: 'one_time' }).durationMinutes).toBe(60);

    const bedBug2Est = {
      estimate_data: {
        oneTimeBreakdown: { items: [{ service: 'bed_bug', name: 'Bed Bug Treatment', price: 795 }] },
        engineResult: { lineItems: [{ service: 'bed_bug', rooms: 2, method: 'CHEMICAL', estimatedOnSiteMinutes: 68, price: 795 }] },
      },
    };
    expect(resolveEstimateSlotProfile(bedBug2Est, { serviceMode: 'one_time' }).durationMinutes).toBe(60);

    const bedBug3Est = {
      estimate_data: {
        oneTimeBreakdown: { items: [{ service: 'bed_bug', name: 'Bed Bug Treatment', price: 995 }] },
        engineResult: { lineItems: [{ service: 'bed_bug', rooms: 3, method: 'CHEMICAL', estimatedOnSiteMinutes: 90, price: 995 }] },
      },
    };
    expect(resolveEstimateSlotProfile(bedBug3Est, { serviceMode: 'one_time' }).durationMinutes).toBe(120);
  });

  test('recurring 1-acre lawn (91m) books 120m (2h) whole-hour slot in plan mode while routine lawn stays 60m', () => {
    const oneAcreLawnEst = {
      estimate_data: {
        services: [{ service: 'lawn_care', name: 'Lawn Care', monthly: 149, visitsPerYear: 9, estimatedOnSiteMinutes: 91 }],
        engineResult: {
          property: { turfSf: 43560 },
          lineItems: [{ service: 'lawn_care', lawnSqFt: 43560, estimatedOnSiteMinutes: 91 }],
        },
      },
    };
    expect(resolveEstimateSlotProfile(oneAcreLawnEst, { serviceMode: 'recurring' }).durationMinutes).toBe(120);

    const routineLawnEst = {
      estimate_data: {
        services: [{ service: 'lawn_care', name: 'Lawn Care', monthly: 69, visitsPerYear: 9 }],
        engineResult: {
          property: { turfSf: 5000 },
          lineItems: [{ service: 'lawn_care', lawnSqFt: 5000, estimatedOnSiteMinutes: 25 }],
        },
      },
    };
    expect(resolveEstimateSlotProfile(routineLawnEst, { serviceMode: 'recurring' }).durationMinutes).toBe(60);
  });

  test('recurring termite_bait 20-station install (90m) rounds to 120m (2h) and 14-station (72m) rounds to 60m; monitoring stays 60m', () => {
    const install20Est = {
      estimate_data: {
        services: [{ service: 'termite_bait', name: 'Termite Bait Stations', monthly: 45, visitsPerYear: 4, stations: 20 }],
        oneTime: { tmInstall: 1100 },
        engineResult: {
          lineItems: [{ service: 'termite_bait', stations: 20, installation: { price: 1100 }, installEstimatedOnSiteMinutes: 90 }],
        },
      },
    };
    expect(resolveEstimateSlotProfile(install20Est, { serviceMode: 'recurring' }).durationMinutes).toBe(120);

    const install14Est = {
      estimate_data: {
        services: [{ service: 'termite_bait', name: 'Termite Bait Stations', monthly: 45, visitsPerYear: 4, stations: 14 }],
        oneTime: { tmInstall: 950 },
        engineResult: {
          lineItems: [{ service: 'termite_bait', stations: 14, installation: { price: 950 }, installEstimatedOnSiteMinutes: 72 }],
        },
      },
    };
    expect(resolveEstimateSlotProfile(install14Est, { serviceMode: 'recurring' }).durationMinutes).toBe(60);

    const monitoringRenewalEst = {
      estimate_data: {
        services: [{ service: 'termite_bait', name: 'Termite Bait Monitoring', monthly: 45, visitsPerYear: 4 }],
        engineResult: {
          lineItems: [{ service: 'termite_bait', monitoringOnly: true, stations: 14 }],
        },
      },
    };
    expect(resolveEstimateSlotProfile(monitoringRenewalEst, { serviceMode: 'recurring' }).durationMinutes).toBe(60);
  });

  test('estimate-converter honors >60m estimatedOnSiteMinutes (rounded to whole hour) on recurring visits and leaves termite checks at 60m', () => {
    expect(durationMinutesForRecurringService({ service: 'lawn_care', estimatedOnSiteMinutes: 91 }, 'every_6_weeks')).toBe(120);
    expect(durationMinutesForRecurringService({ service: 'lawn_care', estimatedOnSiteMinutes: 30 }, 'every_6_weeks')).toBe(60);
    expect(durationMinutesForRecurringService({ service: 'termite_bait', installEstimatedOnSiteMinutes: 150 }, 'quarterly')).toBeNull();
  });
});

describe('Admin schedule-estimates pre-fill & multi-day flag', () => {
  test('scheduleLinesFromEstimate pre-fills whole-hour rounded duration and sets multiDay above 480m', () => {
    const serviceIndex = adminCustomersPrivate.indexServicesForSchedule([
      { id: 'svc-bora', service_key: 'bora_care', name: 'Bora-Care Treatment', category: 'termite', billing_type: 'one_time', default_duration_minutes: 60 },
      { id: 'svc-san', service_key: 'rodent_sanitation_heavy', name: 'Rodent Sanitation (Heavy)', category: 'rodent', billing_type: 'one_time', default_duration_minutes: 60, min_duration_minutes: 180 },
      { id: 'svc-tb', service_key: 'termite_bait', name: 'Termite Bait Stations', category: 'termite', billing_type: 'recurring', frequency: 'quarterly', visits_per_year: 4, default_duration_minutes: 60, min_duration_minutes: 120 },
      { id: 'svc-tbi', service_key: 'termite_installation_setup', name: 'Trelona Installation', category: 'termite', billing_type: 'one_time', default_duration_minutes: 60, min_duration_minutes: 120 },
    ]);

    const boraEst = {
      id: 'est-bora',
      onetime_total: 2450,
      estimate_data: {
        engineResult: { lineItems: [{ service: 'bora_care', atticSqFt: 2400, laborHrs: 3.3, price: 2450 }] },
        oneTimeBreakdown: { items: [{ service: 'bora_care', name: 'Bora-Care Treatment', price: 2450 }] },
      },
    };
    const boraLines = adminCustomersPrivate.scheduleLinesFromEstimate(boraEst, serviceIndex);
    expect(boraLines[0].duration).toBe(180);
    expect(boraLines[0].estimatedOnSiteMinutes).toBe(198);
    expect(boraLines[0].multiDay).toBeUndefined();

    const heavySanEst = {
      id: 'est-san',
      onetime_total: 1850,
      estimate_data: {
        engineResult: {
          lineItems: [{
            service: 'rodent_sanitation', tier: 'heavy', sqFtOverage: 750, debrisOverage: 15, accessType: 'tight', accessMult: 1.25, price: 1850,
          }],
        },
        oneTimeBreakdown: { items: [{ service: 'rodent_sanitation', name: 'Rodent Sanitation (Heavy)', price: 1850 }] },
      },
    };
    const sanLines = adminCustomersPrivate.scheduleLinesFromEstimate(heavySanEst, serviceIndex);
    expect(sanLines[0].duration).toBe(660);
    expect(sanLines[0].multiDay).toBe(true);

    const baitEst = {
      id: 'est-bait',
      monthly_total: 45,
      onetime_total: 1200,
      estimate_data: {
        services: [{ service: 'termite_bait', name: 'Termite Bait Stations', mo: 45, visitsPerYear: 4 }],
        oneTimeBreakdown: { items: [{ service: 'termite_bait_installation', name: 'Trelona Installation', price: 1200, stations: 24 }] },
        engineResult: {
          lineItems: [{
            service: 'termite_bait',
            stations: 24,
            monthly: 45,
            annual: 540,
            installation: { price: 1200 },
            monitoring: { monthly: 45, annual: 540 },
          }],
        },
      },
    };
    const baitLines = adminCustomersPrivate.scheduleLinesFromEstimate(baitEst, serviceIndex);
    const recurringBaitLine = baitLines.find((l) => l.source === 'recurring');
    const installBaitLine = baitLines.find((l) => l.source === 'one_time');
    expect(recurringBaitLine.duration).toBe(60);
    expect(installBaitLine.duration).toBe(120);
  });
});

describe('2-hour self-book hold acceptance contract, success payload, and office bell', () => {
  test('buildEstimateAcceptanceContract yields to higher-precedence modes and returns multi_hour_office_schedule', () => {
    expect(estimatePublic.buildEstimateAcceptanceContract({
      multiHourOfficeSchedule: true,
      multiHourMinutes: 210,
    })).toEqual({
      mode: 'multi_hour_office_schedule',
      ctaLabel: 'Approve estimate',
      reason: null,
      estimatedMinutes: 210,
    });

    expect(estimatePublic.buildEstimateAcceptanceContract({
      existingAppointment: { id: 'ss-1', scheduled_date: '2026-12-05', window_start: '09:00', window_end: '12:00' },
      multiHourOfficeSchedule: true,
      multiHourMinutes: 210,
    }).mode).toBe('existing_appointment');

    expect(estimatePublic.buildEstimateAcceptanceContract({
      quoteRequirement: { quoteRequired: true, reason: 'custom' },
      multiHourOfficeSchedule: true,
    }).mode).toBe('quote_required');
  });

  test('buildAcceptSuccessPayload returns office_schedule with no booking link', () => {
    const payload = estimatePublic.buildAcceptSuccessPayload({
      treatAsOneTime: true,
      reservationCommitted: false,
      multiHourOfficeSchedule: true,
      multiHourMinutes: 210,
      bookingUrl: null,
    });
    expect(payload.nextStep).toBe('office_schedule');
    expect(payload.multiHourOfficeSchedule).toBe(true);
    expect(payload.estimatedMinutes).toBe(210);
    expect(payload.bookingUrl).toBeNull();
  });

  test('buildAcceptNotificationPayload alerts office with visit_booked doneWhen and estimated hours', () => {
    const notify = estimatePublic.buildAcceptNotificationPayload({
      customerName: 'Alex Homeowner',
      serviceLabel: 'Bora-Care Attic Treatment',
      treatAsOneTime: true,
      reservationCommitted: false,
      multiHourOfficeSchedule: true,
      multiHourMinutes: 210,
    });
    expect(notify.adminDoneWhen).toBe('visit_booked');
    expect(notify.adminBody).toContain('3.5 hrs');
    expect(notify.adminBody).toContain('>2h');
    expect(notify.customerBody).toContain('dedicated time block');
  });

  test('v1-legacy-mapper omits estimatedOnSiteMinutes on routine <=60m estimates and carries >60m on big jobs', () => {
    const routineEngine = generateEstimate({
      homeSqFt: 2000,
      footprint: 2000,
      lotSqFt: 10000,
      turfSf: 5000,
      stories: 1,
      serviceZone: 'A',
      services: { pest: true, lawn: true },
    });
    const routineMapped = mapV1ToLegacyShape(routineEngine);
    expect(JSON.stringify(routineMapped)).not.toMatch(/estimatedOnSiteMinutes/);

    const bigEngine = generateEstimate({
      homeSqFt: 2000,
      footprint: 2000,
      lotSqFt: 60000,
      measuredTurfSf: 43560,
      stories: 1,
      serviceZone: 'A',
      services: { lawn: true },
    });
    const bigMapped = mapV1ToLegacyShape(bigEngine);
    const mappedServices = bigMapped.recurring?.services || [];
    const lawnSvc = mappedServices.find((s) => s.service === 'lawn_care');
    expect(lawnSvc.estimatedOnSiteMinutes).toBe(91);
    expect(roundUpToQuarterHour(lawnSvc.estimatedOnSiteMinutes)).toBe(105);
  });
});

describe('Codex Round 1 regressions (capacity=true catalog pass, authoritative container revisions, prepay alignment)', () => {
  test('GATE_SCHEDULING_CAPACITY=true rounds calibrated >60m one-time specialty duration to nearest whole hour through resolveCatalogSlotProfile (keeping <=60m routine untouched)', async () => {
    const prevCap = process.env.GATE_SCHEDULING_CAPACITY;
    process.env.GATE_SCHEDULING_CAPACITY = 'true';
    const reservation = require('../services/slot-reservation');
    const linkSpy = jest.spyOn(reservation, 'catalogLinkForProfile').mockResolvedValue({
      service_key: 'bed_bug',
      default_duration_minutes: 60,
    });
    try {
      const bedBug2Est = {
        estimate_data: {
          oneTimeBreakdown: { items: [{ service: 'bed_bug', name: 'Bed Bug Treatment', price: 795 }] },
          engineResult: { lineItems: [{ service: 'bed_bug', rooms: 2, method: 'CHEMICAL', estimatedOnSiteMinutes: 75, price: 795 }] },
        },
      };
      const profile = await resolveCatalogSlotProfile(bedBug2Est, { serviceMode: 'one_time' });
      // 75m rounds down to 60m (1h) under whole-hour rounding in capacity mode too
      expect(profile.durationMinutes).toBe(60);
      expect(profile.services[0].durationMinutes).toBe(60);

      // 149m (2h 29m) passes <=120m self-book cutoff and MUST reserve 120m (not 149m) under capacity=true
      const bora149Est = {
        estimate_data: {
          oneTimeBreakdown: { items: [{ service: 'bora_care', name: 'Bora-Care Wood Treatment', price: 1100, estimatedOnSiteMinutes: 149 }] },
          engineResult: { lineItems: [{ service: 'bora_care', estimatedOnSiteMinutes: 149, price: 1100 }] },
        },
      };
      expect(evaluateMultiHourOfficeSchedule(bora149Est, null, { serviceMode: 'one_time' }).multiHourOfficeSchedule).toBe(false);
      const boraProfile = await resolveCatalogSlotProfile(bora149Est, { serviceMode: 'one_time' });
      expect(boraProfile.durationMinutes).toBe(120);

      const bedBug1Est = {
        estimate_data: {
          oneTimeBreakdown: { items: [{ service: 'bed_bug', name: 'Bed Bug Treatment', price: 450 }] },
          engineResult: { lineItems: [{ service: 'bed_bug', rooms: 1, method: 'CHEMICAL', price: 450 }] },
        },
      };
      const routineProfile = await resolveCatalogSlotProfile(bedBug1Est, { serviceMode: 'one_time' });
      expect(routineProfile.durationMinutes).toBe(60);

      // Multi-service one-time (105m bed bug + 30m wasp = 135m raw -> 120m rounded) must reserve 120m
      // under GATE_SCHEDULING_CAPACITY=true — matching plan mode and the <=120m self-book cutoff (not 180m).
      const multiOneTimeEst = {
        estimate_data: {
          oneTimeBreakdown: {
            items: [
              { service: 'bed_bug', name: 'Bed Bug Treatment', price: 995, estimatedOnSiteMinutes: 105 },
              { service: 'stinging_insects', name: 'Wasp Nest Removal', price: 185, estimatedOnSiteMinutes: 30 },
            ],
          },
          engineResult: {
            lineItems: [
              { service: 'bed_bug', method: 'CHEMICAL', estimatedOnSiteMinutes: 105, price: 995 },
              { service: 'stinging_insects', estimatedOnSiteMinutes: 30, price: 185 },
            ],
          },
        },
      };
      expect(evaluateMultiHourOfficeSchedule(multiOneTimeEst, null, { serviceMode: 'one_time' })).toMatchObject({
        multiHourOfficeSchedule: false,
        onSiteMinutes: 135,
        slotMinutes: 120,
      });
      const multiProfile = await resolveCatalogSlotProfile(multiOneTimeEst, { serviceMode: 'one_time' });
      expect(multiProfile.durationMinutes).toBe(120);

      // Enforced catalog minimums (e.g. 180m min_duration_minutes) are preserved when reconciling one-time durations
      linkSpy.mockResolvedValueOnce({
        service_key: 'rodent_trapping_exclusion',
        default_duration_minutes: 180,
        scheduling_duration_policy: { version: 1, default_duration_minutes: 180, min_duration_minutes: 180, max_duration_minutes: 240 },
      });
      const minCatalogEst = {
        estimate_data: {
          oneTimeBreakdown: { items: [{ service: 'rodent_exclusion', name: 'Rodent Exclusion', price: 850, estimatedOnSiteMinutes: 105 }] },
          engineResult: { lineItems: [{ service: 'rodent_exclusion', estimatedOnSiteMinutes: 105, price: 850 }] },
        },
      };
      const minCatalogProfile = await resolveCatalogSlotProfile(minCatalogEst, { serviceMode: 'one_time' });
      expect(minCatalogProfile.durationMinutes).toBe(180);
      expect(minCatalogProfile.services[0].durationMinutes).toBe(180);
    } finally {
      linkSpy.mockRestore();
      if (prevCap === undefined) delete process.env.GATE_SCHEDULING_CAPACITY;
      else process.env.GATE_SCHEDULING_CAPACITY = prevCap;
    }
  });

  test('non-combined Pest + companion 1-acre Lawn bundle does not inflate the Pest-only Visit 1 slot', () => {
    const prevCap = process.env.GATE_SCHEDULING_CAPACITY;
    const prevCombo = process.env.GATE_VISIT_COMBINED_CAPACITY;
    process.env.GATE_SCHEDULING_CAPACITY = 'plan';
    delete process.env.GATE_VISIT_COMBINED_CAPACITY;
    try {
      const bundleEst = {
        estimate_data: {
          services: [
            { service: 'pest_control', name: 'Pest Control', monthly: 55, visitsPerYear: 4 },
            { service: 'lawn_care', name: 'Lawn Care', monthly: 149, visitsPerYear: 9, estimatedOnSiteMinutes: 91 },
          ],
          engineResult: {
            property: { homeSqFt: 2000, turfSf: 43560 },
            lineItems: [
              { service: 'pest_control', monthly: 55, estimatedOnSiteMinutes: 30 },
              { service: 'lawn_care', lawnSqFt: 43560, monthly: 149, estimatedOnSiteMinutes: 91 },
            ],
          },
        },
      };
      expect(resolveEstimateSlotProfile(bundleEst, { serviceMode: 'recurring' }).durationMinutes).toBe(60);
    } finally {
      if (prevCap === undefined) delete process.env.GATE_SCHEDULING_CAPACITY;
      else process.env.GATE_SCHEDULING_CAPACITY = prevCap;
      if (prevCombo === undefined) delete process.env.GATE_VISIT_COMBINED_CAPACITY;
      else process.env.GATE_VISIT_COMBINED_CAPACITY = prevCombo;
    }
  });

  test('authoritative result container wins over stale engineResult on revisions and SERVER reprices (no specItems double-count)', () => {
    // 1. Mapped 2-room bed bug (populates BOTH result.oneTime.specItems AND result.specItems)
    // must count ONCE (105m), never double-count to 210m.
    const bedBug2Engine = generateEstimate({
      homeSqFt: 2000,
      footprint: 2000,
      lotSqFt: 10000,
      turfSf: 5000,
      stories: 1,
      serviceZone: 'A',
      services: { bedBug: { rooms: 2, method: 'CHEMICAL', severity: 'light', prepStatus: 'ready', occupancyType: 'singleFamily' } },
    });
    const bedBug2Mapped = mapV1ToLegacyShape(bedBug2Engine);
    expect(bedBug2Mapped.oneTime.specItems[0].estimatedOnSiteMinutes).toBe(75);
    const mappedVerdict = evaluateMultiHourOfficeSchedule(
      { estimate_data: { result: bedBug2Mapped, engineResult: bedBug2Engine } },
      null,
      { serviceMode: 'one_time' },
    );
    expect(mappedVerdict.onSiteMinutes).toBe(75);
    expect(mappedVerdict.multiHourOfficeSchedule).toBe(false);

    // 2. Revised 1-room -> 7-room bed bug in result beside stale 1-room engineResult -> 150m (rounds to 3h -> office hold).
    const revisedUp = {
      estimate_data: {
        result: {
          oneTime: {
            items: [],
            specItems: [{ service: 'bed_bug', name: 'Bed Bug Treatment', rooms: 7, estimatedOnSiteMinutes: 150, price: 1795 }],
            total: 1795,
          },
          specItems: [{ service: 'bed_bug', name: 'Bed Bug Treatment', rooms: 7, estimatedOnSiteMinutes: 150, price: 1795 }],
        },
        engineResult: {
          lineItems: [{ service: 'bed_bug', rooms: 1, method: 'CHEMICAL', estimatedOnSiteMinutes: 60, price: 450 }],
        },
      },
    };
    const upVerdict = evaluateMultiHourOfficeSchedule(revisedUp, null, { serviceMode: 'one_time' });
    expect(upVerdict.onSiteMinutes).toBe(150);
    expect(upVerdict.slotMinutes).toBe(180);
    expect(upVerdict.multiHourOfficeSchedule).toBe(true);

    // 3. Revised 6-room -> 1-room bed bug in result beside stale 6-room engineResult -> 60m (no hold).
    const revisedDown = {
      estimate_data: {
        result: {
          oneTime: {
            items: [],
            specItems: [{ service: 'bed_bug', name: 'Bed Bug Treatment', rooms: 1, price: 450 }],
            total: 450,
          },
        },
        engineResult: {
          lineItems: [{ service: 'bed_bug', rooms: 6, method: 'CHEMICAL', estimatedOnSiteMinutes: 135, price: 1595 }],
        },
      },
    };
    const downVerdict = evaluateMultiHourOfficeSchedule(revisedDown, null, { serviceMode: 'one_time' });
    expect(downVerdict.onSiteMinutes).toBe(60);
    expect(downVerdict.multiHourOfficeSchedule).toBe(false);

    // 4. SERVER-authoritative reprice replacing Bora-Care beside stale 3.3h engineResult -> never reads stale engineResult.
    const serverRepriced = {
      pricing_authority: 'SERVER',
      estimate_data: {
        result: {
          oneTime: {
            items: [{ service: 'one_time_pest', name: 'One-Time Pest Control', price: 249 }],
            specItems: [],
            total: 249,
          },
        },
        engineResult: {
          lineItems: [{ service: 'bora_care', atticSqFt: 2400, laborHrs: 3.3, price: 2450 }],
        },
      },
    };
    const serverVerdict = evaluateMultiHourOfficeSchedule(serverRepriced, null, { serviceMode: 'one_time' });
    expect(serverVerdict.multiHourOfficeSchedule).toBe(false);

    // 5. Unrevised pre-PR Bora-Care quote (result has bare $2450 row, engineResult has $2450 + laborHrs: 3.3) -> enriches to 198m.
    const unrevisedPrePr = {
      estimate_data: {
        result: {
          oneTime: {
            items: [],
            specItems: [{ service: 'bora_care', name: 'Bora-Care Attic Treatment', price: 2450 }],
            total: 2450,
          },
        },
        engineResult: {
          lineItems: [{ service: 'bora_care', atticSqFt: 2400, laborHrs: 3.3, price: 2450 }],
        },
      },
    };
    const unrevisedVerdict = evaluateMultiHourOfficeSchedule(unrevisedPrePr, null, { serviceMode: 'one_time' });
    expect(unrevisedVerdict.onSiteMinutes).toBe(198);
    expect(unrevisedVerdict.multiHourOfficeSchedule).toBe(true);
  });

  test('closeAnnualPrepayOnBundle closes annualPrepayEligible across root, frequencies, combos, and setup waivers', () => {
    const bundle = {
      annualPrepayEligible: true,
      frequencies: [
        { key: 'every_6_weeks', annualPrepayEligible: true, monthly: 349 },
        { key: 'monthly', annualPrepayEligible: true, monthly: 399 },
      ],
      hiddenLawnFrequencies: [{ key: 'every_8_weeks', annualPrepayEligible: true }],
      serviceCadenceCombos: [{ key: 'lawn:every_6_weeks', annualPrepayEligible: true }],
      setupFee: { service: 'waveguard_setup', amount: 99, waivedWithPrepay: true },
      firstVisitFees: [{ service: 'waveguard_setup', amount: 99, waivedWithPrepay: true }],
    };
    const closed = estimatePublic.closeAnnualPrepayOnBundle(bundle);
    expect(closed.annualPrepayEligible).toBe(false);
    expect(closed.frequencies.every((f) => f.annualPrepayEligible === false)).toBe(true);
    expect(closed.hiddenLawnFrequencies.every((f) => f.annualPrepayEligible === false)).toBe(true);
    expect(closed.serviceCadenceCombos.every((c) => c.annualPrepayEligible === false)).toBe(true);
    expect(closed.setupFee.waivedWithPrepay).toBe(false);
    expect(closed.firstVisitFees[0].waivedWithPrepay).toBe(false);
  });
});

describe('Codex Round 2 regressions (mapped termite install in recurring checks, annual-agreement precedence, mode-aware multiHourByMode)', () => {
  test('mapped recurring termite bait estimate pulls installation duration from result.oneTime.items even under SERVER authority and stays office-confirmed', () => {
    const bigTermiteEngine = generateEstimate({
      homeSqFt: 8000,
      footprint: 8000,
      lotSqFt: 15000,
      turfSf: 5000,
      stories: 1,
      serviceZone: 'A',
      services: { termite: true },
    });
    const bigTermiteMapped = mapV1ToLegacyShape(bigTermiteEngine);
    const engineSummary = estimateVisitDurationSummary({ estimate_data: { engineResult: bigTermiteEngine } }, { serviceMode: 'recurring' });
    expect(engineSummary.onSiteMinutes).toBeGreaterThan(60);
    expect(engineSummary.slotMinutes).toBe(120);
    expect(engineSummary.hasTermiteBaitInstall).toBe(true);

    const mappedVerdict = evaluateMultiHourOfficeSchedule(
      { estimate_data: { result: bigTermiteMapped, engineResult: bigTermiteEngine } },
      null,
      { serviceMode: 'recurring' },
    );
    expect(mappedVerdict.onSiteMinutes).toBe(engineSummary.onSiteMinutes);
    expect(mappedVerdict.slotMinutes).toBe(120);
    expect(mappedVerdict.multiHourOfficeSchedule).toBe(true);
    expect(mappedVerdict.officeScheduleReason).toBe(TERMITE_BAIT_INSTALL_OFFICE_REASON);

    const serverOnlyVerdict = evaluateMultiHourOfficeSchedule(
      { pricing_authority: 'SERVER', estimate_data: { result: bigTermiteMapped } },
      null,
      { serviceMode: 'recurring' },
    );
    expect(serverOnlyVerdict.onSiteMinutes).toBe(engineSummary.onSiteMinutes);
    expect(serverOnlyVerdict.multiHourOfficeSchedule).toBe(true);
    expect(serverOnlyVerdict.officeScheduleReason).toBe(TERMITE_BAIT_INSTALL_OFFICE_REASON);

    // Mid-sized mapped termite install also stays office-confirmed (owner 2026-12-18 bait office pick) with whole-hour duration.
    const midTermiteEngine = generateEstimate({
      homeSqFt: 2000,
      footprint: 2000,
      lotSqFt: 10000,
      turfSf: 5000,
      stories: 1,
      serviceZone: 'A',
      services: { termite: true },
    });
    const midTermiteMapped = mapV1ToLegacyShape(midTermiteEngine);
    const midVerdict = evaluateMultiHourOfficeSchedule(
      { pricing_authority: 'SERVER', estimate_data: { result: midTermiteMapped } },
      null,
      { serviceMode: 'recurring' },
    );
    expect(midVerdict.multiHourOfficeSchedule).toBe(true);
    expect(midVerdict.officeScheduleReason).toBe(TERMITE_BAIT_INSTALL_OFFICE_REASON);
    expect(midVerdict.onSiteMinutes).toBeGreaterThan(60);
    expect(resolveEstimateSlotProfile(
      { pricing_authority: 'SERVER', estimate_data: { result: midTermiteMapped } },
      { serviceMode: 'recurring' },
    ).durationMinutes).toBe(roundToNearestHour(midVerdict.onSiteMinutes));
  });

  test('buildAcceptSuccessPayload gives termite annual-agreement outcomes precedence over multi-hour office_schedule', () => {
    expect(estimatePublic.buildAcceptSuccessPayload({
      treatAsOneTime: false,
      reservationCommitted: false,
      multiHourOfficeSchedule: true,
      multiHourMinutes: 150,
      billingTerm: 'prepay_annual',
      invoiceKind: 'annual_prepay_deferred',
    }).nextStep).toBe('sign_agreement');

    expect(estimatePublic.buildAcceptSuccessPayload({
      treatAsOneTime: false,
      reservationCommitted: false,
      multiHourOfficeSchedule: true,
      multiHourMinutes: 150,
      billingTerm: 'prepay_annual',
      invoiceKind: 'annual_prepay_activation_pending',
    }).nextStep).toBe('activation_pending');

    expect(estimatePublic.buildAcceptSuccessPayload({
      treatAsOneTime: false,
      reservationCommitted: false,
      multiHourOfficeSchedule: true,
      multiHourMinutes: 150,
      billingTerm: 'prepay_annual',
      invoiceKind: 'annual_prepay_signature_expired',
    }).nextStep).toBe('offer_closed');
  });

  test('buildEstimateAcceptanceContract attaches multiHourByMode when recurring and one-time modes differ', () => {
    const byMode = {
      recurring: { multiHourOfficeSchedule: false },
      one_time: { multiHourOfficeSchedule: true, estimatedMinutes: 150 },
    };
    const contract = estimatePublic.buildEstimateAcceptanceContract({
      multiHourOfficeSchedule: false,
      multiHourByMode: byMode,
    });
    expect(contract.mode).toBe('standard_slot_pick');
    expect(contract.multiHourByMode).toEqual(byMode);

    // Higher-precedence modes omit multiHourByMode.
    expect(estimatePublic.buildEstimateAcceptanceContract({
      quoteRequirement: { quoteRequired: true, reason: 'custom' },
      multiHourByMode: byMode,
    }).multiHourByMode).toBeUndefined();
  });
});

describe('Codex Round 3 regressions (synthetic primary one-time duration)', () => {
  test('show_one_time_option includes synthetic primary pest duration alongside 6-room bed bug (19m + 135m = 154m -> 3h hold)', () => {
    const pestPlusBedBugEngine = generateEstimate({
      homeSqFt: 2000,
      footprint: 2000,
      lotSqFt: 10000,
      turfSf: 5000,
      stories: 1,
      serviceZone: 'A',
      services: {
        pest: true,
        bedBug: { rooms: 6, method: 'CHEMICAL', severity: 'light', prepStatus: 'ready', occupancyType: 'singleFamily' },
      },
    });
    const pestLine = pestPlusBedBugEngine.lineItems.find((li) => li.service === 'pest_control');
    const pestMin = Math.round(pestLine.diagnosticEstimatedMinutes || pestLine.estimatedOnSiteMinutes);
    const mapped = mapV1ToLegacyShape(pestPlusBedBugEngine);
    const estimate = {
      show_one_time_option: true,
      estimate_data: { result: mapped, engineResult: pestPlusBedBugEngine },
    };

    // Recurring mode only runs pest (routine <= 60m) -> self-bookable.
    const recurringVerdict = evaluateMultiHourOfficeSchedule(estimate, null, { serviceMode: 'recurring' });
    expect(recurringVerdict.multiHourOfficeSchedule).toBe(false);

    // One-time mode includes synthetic primary pest + 6-room bed bug (135m) -> 154m rounds to 180m (3h hold)!
    const oneTimeVerdict = evaluateMultiHourOfficeSchedule(estimate, null, { serviceMode: 'one_time' });
    expect(oneTimeVerdict.onSiteMinutes).toBe(pestMin + 135);
    expect(oneTimeVerdict.slotMinutes).toBe(180);
    expect(oneTimeVerdict.multiHourOfficeSchedule).toBe(true);

    // Smaller combo (pest + 2-room bed bug 75m = ~94m) stays self-bookable and reserves whole-hour slot in plan mode.
    const pestPlus2RoomEngine = generateEstimate({
      homeSqFt: 2000,
      footprint: 2000,
      lotSqFt: 10000,
      turfSf: 5000,
      stories: 1,
      serviceZone: 'A',
      services: {
        pest: true,
        bedBug: { rooms: 2, method: 'CHEMICAL', severity: 'light', prepStatus: 'ready', occupancyType: 'singleFamily' },
      },
    });
    const mapped2Room = mapV1ToLegacyShape(pestPlus2RoomEngine);
    const est2Room = {
      show_one_time_option: true,
      estimate_data: { result: mapped2Room, engineResult: pestPlus2RoomEngine },
    };
    const verdict2Room = evaluateMultiHourOfficeSchedule(est2Room, null, { serviceMode: 'one_time' });
    expect(verdict2Room.onSiteMinutes).toBe(pestMin + 75);
    expect(verdict2Room.multiHourOfficeSchedule).toBe(false);
    expect(resolveEstimateSlotProfile(est2Room, { serviceMode: 'one_time' }).durationMinutes).toBe(
      roundToNearestHour(pestMin + 75),
    );
  });
});

describe('Codex Round 4 regressions (non-combined recurring cutoff, exclusion barrel-tile collapse, termite follow-up monitoring duration, plan_start)', () => {
  test('non-combined Pest + 75k sq ft Lawn evaluates only the booked primary visit; combined visits sums both into 3h hold', () => {
    const prevCombo = process.env.GATE_VISIT_COMBINED_CAPACITY;
    delete process.env.GATE_VISIT_COMBINED_CAPACITY;
    try {
      const bundleEst = {
        estimate_data: {
          engineResult: {
            property: { homeSqFt: 2500, turfSf: 75000 },
            lineItems: [
              { service: 'pest_control', monthly: 55, diagnosticEstimatedMinutes: 28 },
              { service: 'lawn_care', lawnSqFt: 75000, monthly: 249, estimatedOnSiteMinutes: 131 },
            ],
          },
        },
      };
      // Combined visits OFF -> primary booked appointment is Pest (28m), NOT held!
      const nonCombined = evaluateMultiHourOfficeSchedule(bundleEst, null, { serviceMode: 'recurring' });
      expect(nonCombined.multiHourOfficeSchedule).toBe(false);
      expect(nonCombined.onSiteMinutes).toBe(28);

      // Combined visits ON -> combined booked visit is 28 + 131 = 159m -> rounds to 180m (3h) -> held!
      process.env.GATE_VISIT_COMBINED_CAPACITY = 'true';
      const combined = evaluateMultiHourOfficeSchedule(bundleEst, null, { serviceMode: 'recurring' });
      expect(combined.multiHourOfficeSchedule).toBe(true);
      expect(combined.onSiteMinutes).toBe(159);
      expect(combined.slotMinutes).toBe(180);
    } finally {
      if (prevCombo === undefined) delete process.env.GATE_VISIT_COMBINED_CAPACITY;
      else process.env.GATE_VISIT_COMBINED_CAPACITY = prevCombo;
    }
  });

  test('rodent exclusion wire-mesh + barrel-tile eave closure counts 85m job duration ONCE under GATE_SCHEDULING_CAPACITY=true', async () => {
    const prevCap = process.env.GATE_SCHEDULING_CAPACITY;
    process.env.GATE_SCHEDULING_CAPACITY = 'true';
    const reservation = require('../services/slot-reservation');
    const linkSpy = jest.spyOn(reservation, 'catalogLinkForProfile').mockResolvedValue({
      service_key: 'rodent_exclusion',
      default_duration_minutes: 60,
    });
    try {
      const excl = priceRodentExclusionV2({
        standardWireMeshPoints: 4,
        barrelEaveFt: 10,
        roofStyle: 'barrel_tile',
        stories: 1,
      });
      // 4 pts sliding (30+20+20+20=90) + 10*1.5 = 105m
      expect(excl.estimatedOnSiteMinutes).toBe(105);
      const exclEst = {
        estimate_data: {
          oneTimeBreakdown: {
            items: [
              { service: 'rodent_exclusion', name: 'Rodent Exclusion — Wire Mesh Points', price: 320, jobEstimatedOnSiteMinutes: 105 },
              { service: 'rodent_exclusion', name: 'Barrel Tile Eave Closure', price: 250, jobEstimatedOnSiteMinutes: 105 },
            ],
          },
          engineResult: { lineItems: excl.lineItems },
        },
      };
      const profile = await resolveCatalogSlotProfile(exclEst, { serviceMode: 'one_time' });
      expect(profile.services).toHaveLength(1);
      // 105m rounds up to 120m (2h) under whole-hour rounding in capacity mode too
      expect(profile.durationMinutes).toBe(120);
    } finally {
      linkSpy.mockRestore();
      if (prevCap === undefined) delete process.env.GATE_SCHEDULING_CAPACITY;
      else process.env.GATE_SCHEDULING_CAPACITY = prevCap;
    }
  });

  test('termite bait quarterly monitoring follow-ups never inherit Visit 1 installation duration or window', async () => {
    const installParent = {
      id: 'ss-install-1',
      customer_id: 'cust-1',
      service_type: 'Termite Bait Stations',
      window_start: '09:00',
      window_end: '10:40',
      estimated_duration_minutes: 100,
      reservation_policy_version: 2,
    };
    const svc = { service: 'termite_bait', name: 'Termite Bait Stations', frequency: 'quarterly', visitsPerYear: 4 };
    expect(durationMinutesForRecurringService(svc, 'quarterly', installParent)).toBe(60);

    const seeder = require('../services/recurring-appointment-seeder');
    const seedSpy = jest.spyOn(seeder, 'seedFollowUpsForParent').mockResolvedValue({ insertedCount: 3, insertedRows: [] });
    const mockDb = (table) => ({
      where: () => ({
        first: async () => (table === 'services'
          ? { service_key: 'termite_bait', default_duration_minutes: 60, min_duration_minutes: 120 }
          : null),
      }),
    });
    try {
      await seedRecurringFollowUpsForParent(mockDb, installParent, svc, { registerReminders: false });
      expect(seedSpy).toHaveBeenCalledWith(
        mockDb,
        installParent,
        expect.objectContaining({
          pattern: 'quarterly',
          durationMinutes: 60,
          windowEnd: '10:00',
        }),
      );
    } finally {
      seedSpy.mockRestore();
    }
  });

  test('plan_start >2h estimates are reconciled with slotless office scheduling in /accept', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'routes', 'estimate-public.js'), 'utf8');
    const idx = src.indexOf("if (estimate.source === 'plan_start' && !slotId && !existingAppointmentId)");
    expect(idx).toBeGreaterThan(-1);
    expect(src.slice(idx, idx + 380)).toContain('evaluateMultiHourOfficeSchedule');
  });
});

describe('Codex Round 5 regression (authoritative property measurements on revised estimates)', () => {
  test('smaller revised lawn result stored beside stale large-property engineResult uses new property turf area', () => {
    const bigLawnEngine = generateEstimate({
      homeSqFt: 3000,
      footprint: 3000,
      lotSqFt: 120000,
      measuredTurfSf: 98000,
      stories: 1,
      serviceZone: 'A',
      services: { lawn: true },
    });
    const smallLawnEngine = generateEstimate({
      homeSqFt: 2000,
      footprint: 2000,
      lotSqFt: 10000,
      measuredTurfSf: 5500,
      stories: 1,
      serviceZone: 'A',
      services: { lawn: true },
    });
    const smallMapped = mapV1ToLegacyShape(smallLawnEngine);

    // Big engine alone is >2h (160m).
    const bigVerdict = evaluateMultiHourOfficeSchedule(
      { estimate_data: { engineResult: bigLawnEngine } },
      null,
      { serviceMode: 'recurring' },
    );
    expect(bigVerdict.onSiteMinutes).toBeGreaterThan(120);
    expect(bigVerdict.multiHourOfficeSchedule).toBe(true);

    // Revised smaller mapped result stored beside stale big engineResult -> 26m, NOT 160m!
    const revised = evaluateMultiHourOfficeSchedule(
      { estimate_data: { result: smallMapped, engineResult: bigLawnEngine } },
      null,
      { serviceMode: 'recurring' },
    );
    expect(revised.onSiteMinutes).toBeLessThanOrEqual(60);
    expect(revised.multiHourOfficeSchedule).toBe(false);

    // SERVER-authoritative reprice also ignores stale engineResult.property.
    const serverRepriced = evaluateMultiHourOfficeSchedule(
      { pricing_authority: 'SERVER', estimate_data: { result: smallMapped, engineResult: bigLawnEngine } },
      null,
      { serviceMode: 'recurring' },
    );
    expect(serverRepriced.onSiteMinutes).toBeLessThanOrEqual(60);
    expect(serverRepriced.multiHourOfficeSchedule).toBe(false);
  });

  test('combined plan-mode booking preserves enlarged whole-hour member duration (pest 60m + 1-acre lawn 120m = 180m)', () => {
    const prevCap = process.env.GATE_SCHEDULING_CAPACITY;
    const prevCombo = process.env.GATE_VISIT_COMBINED_CAPACITY;
    const prevSep = process.env.GATE_SEPARATE_COMBO_VISITS;
    process.env.GATE_SCHEDULING_CAPACITY = 'plan';
    process.env.GATE_VISIT_COMBINED_CAPACITY = 'true';
    process.env.GATE_SEPARATE_COMBO_VISITS = 'true';
    try {
      const { windowForCapacityService } = require('../services/combined-visit-capacity');
      const est = {
        estimate_data: {
          services: [
            { service: 'pest_control', name: 'Pest Control', mo: 55, visitsPerYear: 4 },
            { service: 'lawn_care', name: 'Lawn Care', mo: 149, visitsPerYear: 9, estimatedOnSiteMinutes: 91 },
          ],
          engineResult: {
            property: { homeSqFt: 2000, turfSf: 43560 },
            lineItems: [
              { service: 'pest_control', monthly: 55, diagnosticEstimatedMinutes: 28 },
              { service: 'lawn_care', lawnSqFt: 43560, monthly: 149, estimatedOnSiteMinutes: 91 },
            ],
          },
        },
      };
      // Total on-site is 28 + 91 = 119m (rounds to 120m / 2h -> self-bookable).
      expect(evaluateMultiHourOfficeSchedule(est, null, { serviceMode: 'recurring' }).multiHourOfficeSchedule).toBe(false);

      const profile = resolveEstimateSlotProfile(est, { serviceMode: 'recurring' });
      expect(profile.durationMinutes).toBe(180);
      expect(profile.reservationServiceMix).toEqual({
        version: 2,
        services: ['pest_control', 'lawn_care'],
        durations: [60, 120],
        durationMinutes: 180,
      });
      expect(profile.services.map((s) => s.durationMinutes)).toEqual([60, 120]);

      const anchor = { window_start: '09:00', reservation_service_mix: profile.reservationServiceMix };
      expect(windowForCapacityService(anchor, 0, 'pest_quarterly')).toEqual({
        window_start: '09:00',
        window_end: '10:00',
        estimated_duration_minutes: 60,
      });
      expect(windowForCapacityService(anchor, 1, 'lawn_care_enhanced')).toEqual({
        window_start: '09:00',
        window_end: '11:00',
        estimated_duration_minutes: 120,
      });
    } finally {
      if (prevCap === undefined) delete process.env.GATE_SCHEDULING_CAPACITY;
      else process.env.GATE_SCHEDULING_CAPACITY = prevCap;
      if (prevCombo === undefined) delete process.env.GATE_VISIT_COMBINED_CAPACITY;
      else process.env.GATE_VISIT_COMBINED_CAPACITY = prevCombo;
      if (prevSep === undefined) delete process.env.GATE_SEPARATE_COMBO_VISITS;
      else process.env.GATE_SEPARATE_COMBO_VISITS = prevSep;
    }
  });

  test('SERVER-authoritative mapped mixed routine + big-job bundle retains routine pest duration for combined >2h cutoff', () => {
    const prevCombo = process.env.GATE_VISIT_COMBINED_CAPACITY;
    process.env.GATE_VISIT_COMBINED_CAPACITY = 'true';
    try {
      const mixedEngine = generateEstimate({
        homeSqFt: 2500,
        footprint: 2500,
        lotSqFt: 95000,
        measuredTurfSf: 75000,
        stories: 1,
        serviceZone: 'A',
        services: { pest: true, lawn: true },
      });
      const mixedMapped = mapV1ToLegacyShape(mixedEngine);
      const rawVerdict = evaluateMultiHourOfficeSchedule(
        { estimate_data: { engineResult: mixedEngine } },
        null,
        { serviceMode: 'recurring' },
      );
      expect(rawVerdict.onSiteMinutes).toBeGreaterThanOrEqual(150);
      expect(rawVerdict.slotMinutes).toBeGreaterThan(120);
      expect(rawVerdict.multiHourOfficeSchedule).toBe(true);

      // Mapped result ALONE under SERVER authority (no engineResult) must agree!
      const serverMappedVerdict = evaluateMultiHourOfficeSchedule(
        { pricing_authority: 'SERVER', estimate_data: { result: mixedMapped } },
        null,
        { serviceMode: 'recurring' },
      );
      expect(serverMappedVerdict.onSiteMinutes).toBe(rawVerdict.onSiteMinutes);
      expect(serverMappedVerdict.multiHourOfficeSchedule).toBe(true);
    } finally {
      if (prevCombo === undefined) delete process.env.GATE_VISIT_COMBINED_CAPACITY;
      else process.env.GATE_VISIT_COMBINED_CAPACITY = prevCombo;
    }
  });

  test('multi-hour estimates force React view and redirect /api/estimates/:token away from legacy slot-only renderer', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'routes', 'estimate-public.js'), 'utf8');
    expect(src).toContain('const multiHourForcesReactView = isEstimateAcceptActive(estimate)');
    expect(src).toContain('|| multiHourForcesReactView;');
    expect(src).toContain('&& !multiHourForcesReactView');
    expect(src).toContain('planQuoteForcesReactView || multiHourForcesReactView)');
  });

  test('inferHeldReservationServiceMode recognizes cadence-specific recurring catalog snapshots vs one-time snapshots', () => {
    const { inferHeldReservationServiceMode } = require('../services/pricing-engine/service-duration');
    expect(inferHeldReservationServiceMode({ service_key_snapshot: 'pest_general_quarterly', service_type: 'Pest Control' })).toBe('recurring');
    expect(inferHeldReservationServiceMode({ service_key_snapshot: 'lawn_care_enhanced', service_type: 'Lawn Care' })).toBe('recurring');
    expect(inferHeldReservationServiceMode({ service_key_snapshot: 'tree_shrub_6week', service_type: 'Tree & Shrub Care' })).toBe('recurring');
    expect(inferHeldReservationServiceMode({ service_key_snapshot: 'mosquito_seasonal', service_type: 'Mosquito Control' })).toBe('recurring');
    expect(inferHeldReservationServiceMode({ service_key_snapshot: 'one_time_pest', service_type: 'One-Time Pest Control' })).toBe('one_time');
    expect(inferHeldReservationServiceMode({ service_key_snapshot: 'bed_bug', service_type: 'Bed Bug Treatment' })).toBe('one_time');
    expect(inferHeldReservationServiceMode({ service_key_snapshot: 'termite_installation_setup', service_type: 'Trelona Installation' })).toBe('one_time');
  });

  test('pest-only recurring choice with show_one_time_option filters companions before >2h combined cutoff', () => {
    const prevCombo = process.env.GATE_VISIT_COMBINED_CAPACITY;
    process.env.GATE_VISIT_COMBINED_CAPACITY = 'true';
    try {
      const mixedEngine = generateEstimate({
        homeSqFt: 2500,
        footprint: 2500,
        lotSqFt: 65000,
        measuredTurfSf: 50000,
        stories: 1,
        serviceZone: 'A',
        services: { pest: true, lawn: true },
      });
      const mixedMapped = mapV1ToLegacyShape(mixedEngine);
      const pestOnlyChoiceEst = {
        show_one_time_option: true,
        estimate_data: { result: mixedMapped, engineResult: mixedEngine },
      };
      // shouldPersistPestOnlyRecurringChoice is true for a show_one_time_option quote -> only Pest counts (<=60m, self-bookable)!
      const verdict = evaluateMultiHourOfficeSchedule(pestOnlyChoiceEst, null, { serviceMode: 'recurring' });
      expect(verdict.multiHourOfficeSchedule).toBe(false);
      expect(verdict.onSiteMinutes).toBeLessThanOrEqual(60);
    } finally {
      if (prevCombo === undefined) delete process.env.GATE_VISIT_COMBINED_CAPACITY;
      else process.env.GATE_VISIT_COMBINED_CAPACITY = prevCombo;
    }
  });

  test('scheduleLinesFromEstimate allocates itemized rodent exclusion job duration ONCE across component rows while preserving prices', () => {
    const serviceIndex = adminCustomersPrivate.indexServicesForSchedule([
      { id: 'svc-excl', service_key: 'rodent_exclusion', name: 'Rodent Exclusion', category: 'rodent', billing_type: 'one_time', default_duration_minutes: 60 },
    ]);
    const excl = priceRodentExclusionV2({
      standardWireMeshPoints: 4,
      barrelEaveFt: 10,
      roofStyle: 'barrel_tile',
      stories: 1,
    });
    expect(excl.estimatedOnSiteMinutes).toBe(105); // 90 + 10*1.5 = 105
    const exclEst = {
      id: 'est-excl-admin',
      onetime_total: excl.total,
      estimate_data: {
        oneTimeBreakdown: {
          items: [
            { service: 'rodent_exclusion', name: 'Rodent Exclusion — Wire Mesh Points', price: 320, jobEstimatedOnSiteMinutes: 105 },
            { service: 'rodent_exclusion', name: 'Barrel Tile Eave Closure', price: 395, jobEstimatedOnSiteMinutes: 105 },
            { service: 'rodent_exclusion', name: 'Rodent Exclusion — Inspection', price: 150, jobEstimatedOnSiteMinutes: 105 },
          ],
        },
        engineResult: { lineItems: excl.lineItems },
      },
    };
    const lines = adminCustomersPrivate.scheduleLinesFromEstimate(exclEst, serviceIndex);
    expect(lines).toHaveLength(3);
    expect(lines.map((l) => l.price)).toEqual(excl.lineItems.map((li) => li.price));
    expect(lines.map((l) => l.duration)).toEqual([120, 0, 0]);
    expect(lines.reduce((sum, l) => sum + (l.duration ?? 30), 0)).toBe(120);
  });

  test('attaches read-only durationLaborReport on big-job quotes without mutating customer prices', () => {
    const est = generateEstimate({
      homeSqFt: 2200,
      footprint: 2200,
      lotSqFt: 8000,
      stories: 1,
      serviceZone: 'A',
      services: { trenching: { perimeterLF: 200, concretePct: 25 }, foam: { points: 10 }, topDressing: { depth: 'eighth' }, boraCare: { atticSqFt: 2400 } },
    });
    const boraLine = est.lineItems.find((li) => li.service === 'bora_care');
    expect(boraLine).toBeDefined();
    expect(boraLine.materialCost).toBeGreaterThan(0);
    expect(boraLine.durationLaborReport.estimatedDirectCost).toBe(
      Math.round((boraLine.durationLaborReport.estimatedLaborCost + boraLine.durationLaborReport.estimatedDriveCost + boraLine.materialCost) * 100) / 100,
    );
    expect(boraLine.durationLaborReport.estimatedGrossMargin).toBeLessThan(0.7);
    const trench = est.lineItems.find((li) => li.service === 'trenching');
    expect(trench).toBeDefined();
    expect(trench.estimatedOnSiteMinutes).toBe(445);
    expect(trench.durationLaborReport).toBeDefined();
    expect(trench.durationLaborReport.estimatedOnSiteMinutes).toBe(445);
    expect(trench.durationLaborReport.estimatedDriveMinutes).toBe(12);
    expect(trench.durationLaborReport.estimatedLaborCost).toBeGreaterThan(0);
    expect(trench.durationLaborReport.estimatedDirectCost).toBe(
      Math.round((trench.durationLaborReport.estimatedLaborCost + trench.durationLaborReport.estimatedDriveCost + trench.allocatedChemicalCost) * 100) / 100,
    );
    expect(trench.durationLaborReport.estimatedGrossMargin).toBeGreaterThan(0);

    const tdLine = est.lineItems.find((li) => li.service === 'top_dressing');
    expect(tdLine).toBeDefined();
    expect(tdLine.materialCost).toBeGreaterThan(0);
    expect(tdLine.durationLaborReport.estimatedDirectCost).toBe(
      Math.round((tdLine.durationLaborReport.estimatedLaborCost + tdLine.durationLaborReport.estimatedDriveCost + tdLine.materialCost) * 100) / 100,
    );

    const foam = est.lineItems.find((li) => li.service === 'foam_drill');
    expect(foam).toBeDefined();
    expect(foam.materialCost).toBeGreaterThan(0);
    expect(foam.durationLaborReport.estimatedDirectCost).toBe(
      Math.round((foam.durationLaborReport.estimatedLaborCost + foam.durationLaborReport.estimatedDriveCost + foam.materialCost) * 100) / 100,
    );

    const discounted = generateEstimate({
      homeSqFt: 2200,
      footprint: 2200,
      lotSqFt: 8000,
      stories: 1,
      serviceZone: 'A',
      services: { foam: { points: 10 } },
      manualDiscount: { type: 'PERCENT', value: 50 },
    });
    const dFoam = discounted.lineItems.find((li) => li.service === 'foam_drill');
    expect(dFoam.manualFinalOneTime).toBeLessThan(dFoam.price);
    expect(dFoam.durationLaborReport.estimatedGrossMargin).toBe(
      Math.round(((dFoam.manualFinalOneTime - dFoam.durationLaborReport.estimatedDirectCost) / dFoam.manualFinalOneTime) * 1000) / 1000,
    );

    const bbPkg = generateEstimate({
      homeSqFt: 2200,
      footprint: 2200,
      lotSqFt: 8000,
      stories: 1,
      serviceZone: 'A',
      services: {
        bedBug: { rooms: 1, method: 'CHEMICAL', severity: 'moderate', prepStatus: 'ready', occupancyType: 'singleFamily' },
      },
    });
    const bbLine = bbPkg.lineItems.find((li) => li.service === 'bed_bug');
    expect(bbLine).toBeDefined();
    expect(bbLine.includedVisits).toBe(3);
    expect(bbLine.durationLaborReport).toMatchObject({
      visitCount: 3,
      estimatedOnSiteMinutes: 120,
      estimatedDriveMinutes: 36,
      estimatedDirectCost: 179.24,
    });

    const heatSub = generateEstimate({
      homeSqFt: 2200,
      footprint: 2200,
      lotSqFt: 8000,
      stories: 1,
      serviceZone: 'A',
      services: {
        bedBug: {
          rooms: 1,
          method: 'HEAT',
          equipment: 'SUBCONTRACT',
          subcontractCost: 1000,
          severity: 'moderate',
          prepStatus: 'ready',
          heatScope: 'ROOMS_ONLY',
          occupancyType: 'singleFamily',
        },
      },
    });
    const heatLine = heatSub.lineItems.find((li) => li.service === 'bed_bug');
    expect(heatLine.subcontractCost).toBe(1000);
    expect(heatLine.durationLaborReport.visitCount).toBe(2);
    expect(heatLine.durationLaborReport.estimatedDirectCost).toBe(
      Math.round((heatLine.durationLaborReport.estimatedLaborCost + heatLine.durationLaborReport.estimatedDriveCost + 1000) * 100) / 100,
    );
    expect(heatLine.durationLaborReport.estimatedGrossMargin).toBeLessThan(0.5);

    const hybridSub = generateEstimate({
      homeSqFt: 2200,
      footprint: 2200,
      lotSqFt: 8000,
      stories: 1,
      serviceZone: 'A',
      services: {
        bedBug: {
          rooms: 1,
          method: 'HYBRID',
          equipment: 'SUBCONTRACT',
          subcontractCost: 1000,
          severity: 'moderate',
          prepStatus: 'ready',
          heatScope: 'ROOMS_ONLY',
          occupancyType: 'singleFamily',
        },
      },
    });
    const hybridLine = hybridSub.lineItems.find((li) => li.service === 'bed_bug');
    expect(hybridLine.subcontractCost).toBe(1000);
    expect(hybridLine.durationLaborReport.estimatedDirectCost).toBe(
      Math.round((hybridLine.durationLaborReport.estimatedLaborCost + hybridLine.durationLaborReport.estimatedDriveCost + 1000) * 100) / 100,
    );

    const dethatchEst = generateEstimate({
      homeSqFt: 2200,
      footprint: 2200,
      lotSqFt: 8000,
      lawnSqFt: 5000,
      stories: 1,
      serviceZone: 'A',
      services: { dethatching: { grassType: 'bermuda', cleanupLevel: 'light' } },
    });
    const dethatchLine = dethatchEst.lineItems.find((li) => li.service === 'dethatching');
    expect(dethatchLine.equipmentCost).toBeGreaterThan(0);
    expect(dethatchLine.durationLaborReport.estimatedDirectCost).toBe(
      Math.round((dethatchLine.durationLaborReport.estimatedLaborCost + dethatchLine.durationLaborReport.estimatedDriveCost + dethatchLine.materialCost + dethatchLine.equipmentCost) * 100) / 100,
    );
  });

  test('SERVER-authoritative rental termite bait install retains office hold & station minutes after mapV1ToLegacyShape', () => {
    const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
    const prevRental = process.env.GATE_TERMITE_STATION_RENTAL;
    process.env.GATE_TERMITE_STATION_RENTAL = 'true';
    try {
      const engineResult = generateEstimate({
        homeSqFt: 2400,
        footprint: 2400,
        perimeterLF: 480,
        lotSqFt: 9000,
        stories: 1,
        serviceZone: 'A',
        services: {
          termiteBait: { ownership: 'rent', plan: 'quarterly' },
        },
      });
      const mapped = mapV1ToLegacyShape(engineResult, {});
      // Rental emits no billed one-time install row, only tbRentLI + recurring termite_bait
      expect(mapped.oneTime?.tmInstall || 0).toBe(0);
      const tbService = mapped.recurring.services.find((s) => s.service === 'termite_bait');
      expect(tbService).toMatchObject({
        hasTermiteInstall: true,
        stations: 25,
        installEstimatedOnSiteMinutes: 105,
      });
      const verdict = evaluateMultiHourOfficeSchedule(
        { pricing_authority: 'SERVER', estimate_data: { result: mapped, engineResult } },
        null,
        { serviceMode: 'recurring' },
      );
      expect(verdict).toMatchObject({
        multiHourOfficeSchedule: true,
        officeScheduleReason: 'termite_bait_install_office_schedule',
        onSiteMinutes: 105,
        slotMinutes: 120,
      });

      // Monitoring-only renewal (no new installation) stays self-bookable at 60m after mapping
      const monitoringEngine = {
        ...engineResult,
        lineItems: engineResult.lineItems
          .filter((li) => li.service !== 'termite_station_rental')
          .map((li) => (li.service === 'termite_bait' ? { ...li, monitoringOnly: true, installation: null } : li)),
      };
      const monitoringMapped = mapV1ToLegacyShape(monitoringEngine, {});
      const monitoringVerdict = evaluateMultiHourOfficeSchedule(
        { pricing_authority: 'SERVER', estimate_data: { result: monitoringMapped, engineResult: monitoringEngine } },
        null,
        { serviceMode: 'recurring' },
      );
      expect(monitoringVerdict.multiHourOfficeSchedule).toBe(false);
    } finally {
      if (prevRental === undefined) delete process.env.GATE_TERMITE_STATION_RENTAL;
      else process.env.GATE_TERMITE_STATION_RENTAL = prevRental;
    }
  });

  test('large pre-slab mapped row with frozen preSlabLargeRules=false estimatedOnSiteMinutes preserves 300m instead of drifting to 421m', () => {
    const { estimateLineOnSiteMinutes } = require('../services/pricing-engine/service-duration');
    expect(estimateLineOnSiteMinutes({
      service: 'pre_slab',
      slabSqFt: 12000,
      estimatedOnSiteMinutes: 300,
    }, { isInstall: true })).toBe(300);
    // Without laborHrs or stamped minutes, formula computes rig-refill hours (6,500 sf = 271m)
    expect(estimateLineOnSiteMinutes({
      service: 'pre_slab',
      slabSqFt: 6500,
    }, { isInstall: true })).toBe(271);
  });

  test('buildMultiHourHoldRefusalBody emits bait-install reason and wording consistently for /reserve and /accept 409 paths', () => {
    const { buildMultiHourHoldRefusalBody } = require('../services/pricing-engine/service-duration');
    const baitBody = buildMultiHourHoldRefusalBody({
      multiHourOfficeSchedule: true,
      officeScheduleReason: 'termite_bait_install_office_schedule',
      slotMinutes: 120,
      onSiteMinutes: 90,
      multiDay: false,
    });
    expect(baitBody).toEqual({
      error: 'Approve online and our office will confirm station inventory and call to schedule your termite bait installation.',
      multiHourManualScheduling: true,
      estimatedMinutes: 120,
      reason: 'termite_bait_install_office_schedule',
    });
    const bigJobBody = buildMultiHourHoldRefusalBody({
      multiHourOfficeSchedule: true,
      slotMinutes: 300,
      onSiteMinutes: 271,
      multiDay: false,
    });
    expect(bigJobBody).toEqual({
      error: 'Because this service takes over 2 hours, approve online and our office will call to schedule your dedicated time block.',
      multiHourManualScheduling: true,
      estimatedMinutes: 300,
    });
  });

  test('large termite bait installs (>=150m / 40 stations) still keep termite_bait_install_office_schedule reason', () => {
    const largeBaitEst = {
      estimate_data: {
        engineResult: {
          lineItems: [{ service: 'termite_bait', stations: 40, installation: { price: 1400 }, monitoring: { monthly: 65 } }],
        },
      },
    };
    expect(evaluateMultiHourOfficeSchedule(largeBaitEst, null, { serviceMode: 'recurring' })).toMatchObject({
      multiHourOfficeSchedule: true,
      officeScheduleReason: 'termite_bait_install_office_schedule',
      onSiteMinutes: 150,
      slotMinutes: 180,
    });
  });

  test('pre-PR saved rental termite bait estimate (lacking hasTermiteInstall) still holds via termite_station_rental rider & tmBait.sta', () => {
    const legacyRental = {
      pricing_authority: 'SERVER',
      estimate_data: {
        result: {
          results: { tmBait: { sta: 25 } },
          recurring: {
            services: [
              { service: 'termite_bait', name: 'Termite Bait', mo: 45 },
              { service: 'termite_station_rental', name: 'Termite Station Rental', mo: 25 },
            ],
          },
          oneTime: { total: 0, items: [] },
        },
      },
    };
    expect(evaluateMultiHourOfficeSchedule(legacyRental, null, { serviceMode: 'recurring' })).toMatchObject({
      multiHourOfficeSchedule: true,
      officeScheduleReason: 'termite_bait_install_office_schedule',
      onSiteMinutes: 105,
      slotMinutes: 120,
    });
  });

  test('resolveAdminScheduleLineDuration rounds >60m big jobs to whole hours even when legacy catalog default is non-whole-hour (195m)', () => {
    const { resolveAdminScheduleLineDuration } = require('../services/pricing-engine/service-duration');
    const res = resolveAdminScheduleLineDuration(
      { service: 'bora_care', estimatedOnSiteMinutes: 198 },
      { service_key: 'bora_care', default_duration_minutes: 195 },
      { estimate_data: {} },
      'one_time',
    );
    expect(res.duration).toBe(180);
    // Genuine higher whole-hour catalog minimum (240m) is preserved
    const higherCatalog = resolveAdminScheduleLineDuration(
      { service: 'bora_care', estimatedOnSiteMinutes: 198 },
      { service_key: 'bora_care', default_duration_minutes: 240 },
      { estimate_data: {} },
      'one_time',
    );
    expect(higherCatalog.duration).toBe(240);
  });

  test('resolveRecurringSlotBigJobDuration preserves explicit operator override in capacity mode while rounding calibrated >60m engine durations', () => {
    const { resolveRecurringSlotBigJobDuration } = require('../services/pricing-engine/service-duration');
    expect(resolveRecurringSlotBigJobDuration({ estimatedDurationMinutes: 90 }, {}, 'pest_control', { capacityLive: true })).toBe(90);
    expect(resolveRecurringSlotBigJobDuration({ estimatedDurationMinutes: 90 }, {}, 'pest_control', { capacityLive: false })).toBe(120);
    expect(resolveRecurringSlotBigJobDuration(
      { service: 'lawn_care', estimatedOnSiteMinutes: 90 },
      {},
      'lawn_care',
      { capacityLive: true },
    )).toBe(120);
  });
});
