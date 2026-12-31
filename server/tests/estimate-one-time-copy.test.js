process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
jest.mock('../models/db', () => jest.fn(() => {
  throw new Error('Warranty projection tests must not access a database');
}));

// One-time service copy pack (owner directive 2026-09-03): every one-time
// row reads like a recurring plan card — outcome line, "what the visit
// includes" bullets, terms — and a one-time-ONLY estimate's Waves AI card +
// Ask Waves chips describe the service actually quoted. One pack, resolved
// server-side, delivered to BOTH render paths (SSR directly, React via the
// /data contract) so they cannot drift.

const {
  oneTimeCopyKeyFor,
  resolveOneTimeServiceCopy,
  resolveOneTimeRowCopies,
  oneTimeOnlyIntelligenceCopy,
  ONE_TIME_SERVICE_COPY,
} = require('../services/estimate-one-time-copy');
const { hasPurchasedTrenchingWarranty } = require('../../shared/estimate-purchased-warranty.cjs');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const {
  attachPublicPricingContract,
  buildPricingBundle,
  buildWaveGuardIntelligencePayload,
  estimateMakesNoGuaranteeClaim,
  renderPage,
} = require('../routes/estimate-public');

const roach2 = { service: 'german_roach', label: 'German Roach Cleanout Service — 2 Visit Program', amount: 350, visits: 2 };
const roach3 = { service: 'german_roach', label: 'German Roach Cleanout Service — 3 Visit Program', amount: 450, visits: 3 };

describe('interior spray copy (owner R1 2026-09-29)', () => {
  test('one-time pest copy says an interior spray is included and never disclaims baseboard spraying', () => {
    expect(ONE_TIME_SERVICE_COPY.one_time_pest).toBeDefined();
    const pest = JSON.stringify(ONE_TIME_SERVICE_COPY.one_time_pest);
    expect(pest).toContain('an interior spray plus baits, gels, and crack-and-crevice work');
    // No one-time service in the pack may disclaim the interior spray.
    expect(JSON.stringify(ONE_TIME_SERVICE_COPY)).not.toMatch(/not baseboard spraying/i);
  });
});

describe('oneTimeCopyKeyFor', () => {
  test('classifies every one-time service the pack covers, by service key and by name', () => {
    expect(oneTimeCopyKeyFor(roach2)).toBe('german_roach');
    expect(oneTimeCopyKeyFor({ name: 'German Roach Cleanout — 4 Visit Program' })).toBe('german_roach');
    expect(oneTimeCopyKeyFor({ name: 'Initial German Roach Knockdown' })).toBeNull();
    expect(oneTimeCopyKeyFor({ label: 'Flea Elimination Package' })).toBe('flea');
    expect(oneTimeCopyKeyFor({ service: 'flea_package', label: 'Flea Elimination Package', offerKey: 'flea_elimination_two_visit' })).toBe('flea');
    expect(oneTimeCopyKeyFor({ service: 'bed_bug', label: 'Bed Bug Heat Treatment — 2 room(s)' })).toBe('bed_bug');
    expect(oneTimeCopyKeyFor({ service: 'wasp', label: 'Wasp / Hornet Nest Treatment' })).toBe('wasp');
    expect(oneTimeCopyKeyFor({ service: 'stinging_insect', label: 'Yellowjacket Ground Nest' })).toBe('wasp');
    expect(oneTimeCopyKeyFor({ service: 'rodent_exclusion', label: 'Full Rodent Exclusion' })).toBe('rodent_exclusion');
    expect(oneTimeCopyKeyFor({ service: 'stinging_insect_v2', label: 'Stinging Insect — Paper wasp' })).toBe('wasp');
    // Component rodent work (N entry points / measured mesh) is NOT the whole-home exclusion pack.
    expect(oneTimeCopyKeyFor({ service: 'rodent_plugging', label: 'Rodent Entry-Point Plugging' })).toBeNull();
    expect(oneTimeCopyKeyFor({ service: 'rodent_wire_mesh', label: 'Rodent Wire Mesh Exclusion Service' })).toBeNull();
    // …and keyless legacy rows with those component labels stay bare too (codex r7 P1).
    expect(oneTimeCopyKeyFor({ name: 'Rodent Wire Mesh Exclusion' })).toBeNull();
    expect(oneTimeCopyKeyFor({ name: 'Rodent Entry-Point Plugging' })).toBeNull();
    expect(oneTimeCopyKeyFor({ label: 'Full Rodent Exclusion' })).toBe('rodent_exclusion');
    expect(oneTimeCopyKeyFor({ service: 'rodent_trapping', label: 'Rodent Trapping' })).toBe('rodent_trapping');
    // Only the retainer row carries the monitoring pack; component fees stay bare.
    expect(oneTimeCopyKeyFor({ service: 'trap_only_setup', label: 'Trap-Only Setup / Inspection' })).toBeNull();
    expect(oneTimeCopyKeyFor({ service: 'trap_only_extra_callback', label: 'Extra callback' })).toBeNull();
    expect(oneTimeCopyKeyFor({ service: 'trap_only_retainer', label: 'Standard Trap-Only Retainer Service' })).toBe('trap_only');
    expect(oneTimeCopyKeyFor({ service: 'termite_foam', label: 'Termidor Foam Spot Treatment' })).toBe('termite_foam');
    expect(oneTimeCopyKeyFor({ service: 'trenching', label: 'Termite Trenching' })).toBe('termite_trenching');
    expect(oneTimeCopyKeyFor({ service: 'one_time_pest', label: 'One-Time Pest Control' })).toBe('one_time_pest');
    expect(oneTimeCopyKeyFor({ service: 'pest_initial_cleanout', label: 'Initial Pest Cleanout' })).toBe('one_time_pest');
    expect(oneTimeCopyKeyFor({ service: 'one_time_mosquito', label: 'One-Time Mosquito Treatment' })).toBe('one_time_mosquito');
    expect(oneTimeCopyKeyFor({ service: 'one_time_lawn', label: 'One-Time Lawn Treatment' })).toBe('one_time_lawn');
    expect(oneTimeCopyKeyFor({ service: 'rodent_inspection', label: 'Rodent Inspection' })).toBe('rodent_inspection');
    expect(oneTimeCopyKeyFor({ service: 'rodent_sanitation', label: 'Rodent Sanitation' })).toBe('rodent_sanitation');
    expect(oneTimeCopyKeyFor({ service: 'rodent_bait_setup', label: 'Rodent Bait Station Setup' })).toBe('rodent_bait_setup');
    expect(oneTimeCopyKeyFor({ service: 'termite_bait', label: 'Termite Bait Station Installation' })).toBe('termite_bait');
    expect(oneTimeCopyKeyFor({ service: 'termite_bait_installation', label: 'Sentricon Installation' })).toBe('termite_bait');
    expect(oneTimeCopyKeyFor({ service: 'exclusion_v2', label: 'Full Rodent Exclusion' })).toBe('rodent_exclusion');
    // Pre-slab is a regulated certificate surface like WDO — never a pack.
    expect(oneTimeCopyKeyFor({ service: 'pre_slab_termiticide', label: 'Pre-Slab Termite Treatment' })).toBeNull();
    expect(oneTimeCopyKeyFor({ service: 'bora_care', label: 'Bora-Care Wood Treatment' })).toBe('bora_care');
    expect(oneTimeCopyKeyFor({ service: 'plugging', label: 'Lawn Plugging Service' })).toBe('plugging');
    expect(oneTimeCopyKeyFor({ service: 'dethatching', label: 'Lawn Dethatching' })).toBeNull();
    expect(oneTimeCopyKeyFor({ service: 'top_dressing', label: 'Lawn Top Dressing' })).toBeNull();
    expect(oneTimeCopyKeyFor({ service: 'palm_injection', label: 'Palm Injection' })).toBe('palm_injection');
    expect(oneTimeCopyKeyFor({ service: 'tree_shrub', label: 'One-Time Tree & Shrub Visit' })).toBe('tree_shrub_one_time');
  });

  test('rows that must NOT inherit a pack: knockdown add-on, guarantee/bond rows, setup fee, discounts, quote-required', () => {
    expect(oneTimeCopyKeyFor({ service: 'pest_initial_roach', label: 'Initial German Roach Knockdown' })).toBeNull();
    expect(oneTimeCopyKeyFor({ service: 'rodent_guarantee', label: 'Annual Rodent Guarantee' })).toBeNull();
    expect(oneTimeCopyKeyFor({ service: 'termite_bond', label: 'Termite Bond' })).toBeNull();
    expect(oneTimeCopyKeyFor({ service: 'waveguard_setup', label: 'WaveGuard Setup' })).toBeNull();
    expect(oneTimeCopyKeyFor({ service: 'one_time_adjustment', label: 'WaveGuard Member Discount', amount: -50, kind: 'discount' })).toBeNull();
    expect(oneTimeCopyKeyFor({ ...roach2, kind: 'quote_required', quoteRequired: true, amount: null })).toBeNull();
    // The service key is authoritative: label/detail text never overrides it.
    expect(oneTimeCopyKeyFor({ service: 'one_time_pest', label: 'One-Time Pest Control', detail: 'roach cleanout + fleas requested' })).toBe('one_time_pest');
    expect(oneTimeCopyKeyFor({ service: 'rodent_exclusion', label: 'Rodent Exclusion', detail: 'after trapping' })).toBe('rodent_exclusion');
    // An unrecognized service key gets NO pack (fail-safe), even with a matching label.
    expect(oneTimeCopyKeyFor({ service: 'rodent_bird_box', label: 'Rodent Bird Box' })).toBeNull();
    expect(oneTimeCopyKeyFor({ service: 'pest_control', label: 'One-Time Pest Control' })).toBeNull();
    // WDO is a regulated certificate surface — never a pack, by key or by name.
    expect(oneTimeCopyKeyFor({ service: 'wdo_inspection', label: 'WDO Inspection' })).toBeNull();
    expect(oneTimeCopyKeyFor({ label: 'WDO Inspection' })).toBeNull();
  });
});

describe('the one cockroach treatment (owner 2026-12-27)', () => {
  const treatment = { service: 'pest_initial_roach', name: 'Cockroach Treatment Service', amount: 350, pricingModel: 'cockroach_flat', treatments: 2 };
  test('describes two visits for either roach, and promises no gel bait or monitors, which are optional', () => {
    const copy = resolveOneTimeServiceCopy(treatment);
    expect(copy.key).toBe('cockroach_treatment');
    expect(copy.outcome).toMatch(/Two targeted visits for German roaches and the larger native ones/);
    expect(copy.includes.join(' ')).toMatch(/Visit 2 about 14 days later/);
    expect(JSON.stringify([copy, oneTimeOnlyIntelligenceCopy([treatment])])).not.toMatch(/bait|monitor|\{visits\}/i);
  });
  test('makes no guarantee claim where the estimate allows none', () => {
    expect(JSON.stringify(resolveOneTimeServiceCopy(treatment, { guaranteeScope: 'none' }))).not.toMatch(/guarantee/i);
  });
  test("a pest plan's first-visit fee and a quote sold by home size keep their own text", () => {
    for (const row of [{ ...treatment, pricingModel: undefined }, { ...treatment, amount: 139, pricingModel: undefined, treatments: 1 }]) expect(oneTimeCopyKeyFor(row)).toBeNull();
  });
});

describe('resolveOneTimeServiceCopy', () => {
  test('German roach copy adapts its outcome and follow-up bullet to the severity tier visit count', () => {
    const two = resolveOneTimeServiceCopy(roach2);
    expect(two.key).toBe('german_roach');
    expect(two.outcome).toMatch(/Two targeted visits/);
    expect(two.includes).toContain('Visit 2 about 10–14 days later — inspect monitors, refresh bait where consumed, and spot-treat any remaining activity');
    expect(two.includes.some((line) => /Non-repellent crack-and-crevice spray plus a one-time insect growth regulator/.test(line))).toBe(true);
    expect(two.includes.some((line) => /prep email before your first visit/.test(line))).toBe(true);
    expect(two.outcome).not.toMatch(/^Your kitchen back/);
    // Assurance rides as the LAST bullet, like the recurring card's guarantee line.
    expect(two.includes[two.includes.length - 1]).toBe(two.assurance);
    expect(two.assurance).toMatch(/100% guaranteed with the Waves Guarantee/);
    expect(two.terms).toBe('Pay on service day. No recurring schedule, no contract.');

    // A legacy row with no visits field reads the count from its label.
    const legacyThree = resolveOneTimeServiceCopy({ name: 'German Roach Cleanout — 3 Visit Program', price: 450 });
    expect(legacyThree.outcome).toMatch(/Three targeted visits/);
    // …or from a word-number detail ("Two visits").
    expect(resolveOneTimeServiceCopy({ service: 'german_roach', name: 'German Roach Cleanout', price: 350, detail: 'Two visits' }).outcome).toMatch(/Two targeted visits/);
    expect(oneTimeOnlyIntelligenceCopy([{ name: 'German Roach Cleanout — 3 Visit Program', price: 450 }]).hero.sub).toMatch(/^Three targeted visits/);
    const three = resolveOneTimeServiceCopy(roach3);
    expect(three.outcome).toMatch(/Three targeted visits/);
    expect(three.includes).toContain('Follow-up visits every 10–14 days — inspect monitors, refresh bait where consumed, and spot-treat any remaining activity — three visits in total');
    expect(three.includes).not.toContain('Visit 2 about 10–14 days later — inspect monitors, refresh bait where consumed, and spot-treat any remaining activity');
  });

  test('flea: copy follows the priced row — warranty from warrantyType, exact retreat terms from the row, yard bullet only when the exterior was priced', () => {
    const two = resolveOneTimeServiceCopy({ service: 'flea_package', label: 'Flea Elimination Package', offerKey: 'flea_elimination_two_visit', warrantyType: 'conditional_retreat', exteriorStatus: 'priced' });
    expect(two.includes.some((line) => line.startsWith('Follow-up visit at the 14-day egg-hatch window'))).toBe(true);
    expect(two.includes).toContain('Yard treatment focused on shaded harborage where flea larvae develop');
    // No retreat window on the row ⇒ the generic line, no numeric promise.
    expect(two.assurance).toMatch(/retreat guaranteed with the Waves Guarantee once the prep checklist and pet treatment are done/);
    expect(two.assurance).not.toMatch(/\d/);
    expect(two.outcome).toMatch(/house and the yard/);

    // The pricer's persisted retreat window states the exact terms.
    const exact = resolveOneTimeServiceCopy({ service: 'flea_package', label: 'Flea Elimination Package', warrantyType: 'conditional_retreat', guaranteeWindowDaysAfterFollowUp: 30, maxIncludedRetreats: 1, exteriorStatus: 'not_included' });
    expect(exact.assurance).toBe('If they come back after the follow-up, so do we — one free retreat within 30 days, backed by the Waves Guarantee once the prep checklist and pet treatment are done');
    expect(exact.includes[exact.includes.length - 1]).toBe(exact.assurance);
    expect(exact.includes).not.toContain('Yard treatment focused on shaded harborage where flea larvae develop');
    expect(exact.outcome).toBe('Fleas out of the house, with the egg cycle broken so they don’t come back.');
    // A legacy row with no warrantyType fails closed: no guarantee line, default terms.
    const legacy = resolveOneTimeServiceCopy({ service: 'flea_package', label: 'Flea Elimination Package', visits: 2 });
    expect(legacy.assurance).toBeNull();
    expect(legacy.terms).toBe('Pay on service day. No recurring schedule, no contract.');
    // Hero subline follows the priced scope; the follow-up is always built in.
    const interiorHero = oneTimeOnlyIntelligenceCopy([{ service: 'flea_package', label: 'Flea Elimination Package', amount: 350, exteriorStatus: 'not_included' }]).hero.sub;
    expect(interiorHero).toMatch(/^Interior treatment priced from your home, with the follow-up built in — approve/);
    const twoHero = oneTimeOnlyIntelligenceCopy([{ service: 'flea_package', label: 'Flea Elimination Package', amount: 350, visits: 2, exteriorStatus: 'priced' }]).hero.sub;
    expect(twoHero).toMatch(/^Interior and yard treatment priced from your home, with the follow-up built in/);
    // Scope comes from every row of the key, not whichever row is first.
    const dupHero = oneTimeOnlyIntelligenceCopy([
      { service: 'flea_package', label: 'Flea Elimination Package — exterior', amount: 95, exteriorStatus: 'not_included' },
      { service: 'flea_package', label: 'Flea Elimination Package', amount: 350, visits: 2, exteriorStatus: 'priced' },
    ]).hero.sub;
    expect(dupHero).toBe(twoHero);
  });

  test('wasp: physical removal is promised only when the removal add-on was priced', () => {
    const treated = resolveOneTimeServiceCopy({ service: 'wasp', label: 'Wasp Nest Treatment', nestRemovalSelected: false });
    expect(treated.includes[0]).toBe('Nest treatment — physical nest removal is available as an add-on');
    expect(treated.outcome).toMatch(/^The nest knocked out/);
    const removed = resolveOneTimeServiceCopy({ service: 'wasp', label: 'Wasp Nest Treatment', nestRemovalSelected: true });
    expect(removed.includes[0]).toBe('Nest treatment and physical removal');
    expect(removed.outcome).toMatch(/^The nest gone/);
  });

  test('stinging-v2 rows never offer removal as an add-on, and the AI body / hero describe only the v2 pricer inputs', () => {
    const v2 = resolveOneTimeServiceCopy({ service: 'stinging_insect_v2', name: 'Stinging Insect — wasp', price: 120 });
    expect(v2.includes[0]).toBe(ONE_TIME_SERVICE_COPY.wasp.noRemovalBulletV2);
    expect(v2.includes.join(' ')).not.toMatch(/add-on|removal/i);
    const legacy = resolveOneTimeServiceCopy({ service: 'wasp', label: 'Wasp Nest Treatment', amount: 150 });
    expect(legacy.includes[0]).toBe(ONE_TIME_SERVICE_COPY.wasp.noRemovalBullet);
    const ai = oneTimeOnlyIntelligenceCopy([{ service: 'stinging_insect_v2', name: 'Stinging Insect — wasp', price: 120 }]);
    expect(ai.aiBody).toBe(ONE_TIME_SERVICE_COPY.wasp.aiBodyV2);
    expect(ai.aiBody).not.toMatch(/aggressive|removal|how high/i);
    expect(ai.hero.sub).toBe(ONE_TIME_SERVICE_COPY.wasp.hero.subV2);
    expect(ai.hero.sub).not.toMatch(/removal|hard to reach/i);
    const legacyAi = oneTimeOnlyIntelligenceCopy([{ service: 'wasp', label: 'Wasp Nest Treatment', amount: 150 }]);
    expect(legacyAi.aiBody).toBe(ONE_TIME_SERVICE_COPY.wasp.aiBody);
    expect(legacyAi.hero.sub).toBe(ONE_TIME_SERVICE_COPY.wasp.hero.sub);
  });

  test('trap-only terms disclose the billing mode: monthly = 12-month agreement, annual = prepaid, unknown = generic', () => {
    const pack = ONE_TIME_SERVICE_COPY.trap_only;
    expect(resolveOneTimeServiceCopy({ service: 'trap_only_retainer', label: 'Trap-Only Monitoring Retainer', retainerBilling: 'monthly' }).terms).toBe(pack.termsMonthly);
    expect(pack.termsMonthly).toMatch(/12-month agreement/);
    expect(resolveOneTimeServiceCopy({ service: 'trap_only_retainer', label: 'Trap-Only Monitoring Retainer', retainerBilling: 'annual' }).terms).toBe(pack.termsAnnual);
    // Legacy rows carry the mode only in the pricer's own row text.
    expect(resolveOneTimeServiceCopy({ service: 'trap_only_retainer', name: 'Standard - Monthly, 12-month agreement', price: 49 }).terms).toBe(pack.termsMonthly);
    expect(resolveOneTimeServiceCopy({ service: 'trap_only_retainer', name: 'Standard - Annual prepaid', price: 499 }).terms).toBe(pack.termsAnnual);
    expect(resolveOneTimeServiceCopy({ service: 'trap_only_retainer', label: 'Trap-Only Monitoring Retainer' }).terms).toBe(pack.terms);
  });

  test('Bora-Care bullets and hero follow the measured area — a surface-only quote never promises attic framing', () => {
    const pack = ONE_TIME_SERVICE_COPY.bora_care;
    const surface = { service: 'bora_care', label: 'Bora-Care Wood Treatment', price: 450, atticSqFt: null, surfaceSqFt: 640 };
    const attic = { service: 'bora_care', label: 'Bora-Care Wood Treatment', price: 900, atticSqFt: 1800, surfaceSqFt: null };
    const both = { service: 'bora_care', label: 'Bora-Care Wood Treatment', price: 1200, atticSqFt: 1800, surfaceSqFt: 640 };
    const legacy = { service: 'bora_care', label: 'Bora-Care Wood Treatment', price: 700 };
    expect(resolveOneTimeServiceCopy(surface).includes[0]).toBe(pack.woodBulletSurface);
    expect(resolveOneTimeServiceCopy(surface).includes.join(' ')).not.toMatch(/attic/i);
    expect(resolveOneTimeServiceCopy(attic).includes[0]).toBe(pack.woodBulletAttic);
    expect(resolveOneTimeServiceCopy(both).includes[0]).toBe(pack.woodBullet);
    expect(resolveOneTimeServiceCopy(legacy).includes[0]).toBe(pack.woodBulletNeutral);
    expect(oneTimeOnlyIntelligenceCopy([surface]).hero.sub).toMatch(/measured wood surfaces/);
    expect(oneTimeOnlyIntelligenceCopy([surface]).hero.sub).not.toMatch(/attic|\{Areas\}/);
    expect(oneTimeOnlyIntelligenceCopy([attic]).hero.sub).toMatch(/measured attic framing/);
    expect(oneTimeOnlyIntelligenceCopy([both]).hero.sub).toMatch(/measured attic and surface areas/);
    expect(oneTimeOnlyIntelligenceCopy([legacy]).hero.sub).toMatch(/measured treatment area/);
  });

  test('standalone-safe wording: sanitation promises no companion service or season the engine cannot enforce', () => {
    const san = ONE_TIME_SERVICE_COPY.rodent_sanitation;
    expect(`${san.outcome} ${san.hero.sub}`).not.toMatch(/coordinated|timed with|exclusion/i);
    expect(san.includes.join(' ')).not.toMatch(/coordinated with exclusion/i);
  });

  test('one-time pest: a unit-band (interior-only) row swaps the exterior-perimeter bullet for the interior-unit bullet', () => {
    const whole = resolveOneTimeServiceCopy({ service: 'one_time_pest', label: 'One-Time Pest Control' });
    expect(whole.includes[0]).toMatch(/^Full exterior perimeter/);
    const unit = resolveOneTimeServiceCopy({ service: 'one_time_pest', label: 'One-Time Pest Control', includedScope: 'interior_unit_general_pest' });
    expect(unit.includes[0]).toMatch(/^Interior of your unit treated/);
    expect(unit.includes.join(' ')).not.toMatch(/exterior perimeter/i);
  });

  test('AI provenance copy describes only inputs the pricer actually uses (wasp: no species; trapping: the flat standard plan)', () => {
    expect(ONE_TIME_SERVICE_COPY.wasp.aiBody).not.toMatch(/species/i);
    expect(ONE_TIME_SERVICE_COPY.wasp.hero.sub).not.toMatch(/species/i);
    expect(ONE_TIME_SERVICE_COPY.rodent_trapping.aiBody).not.toMatch(/not a flat fee|sized to/i);
    expect(ONE_TIME_SERVICE_COPY.rodent_trapping.aiBody).toMatch(/standard plan/i);
    expect(ONE_TIME_SERVICE_COPY.one_time_pest.hero.sub).not.toMatch(/priced from your actual property/i);
  });

  test('trenching: the colony-transfer claim only rides non-repellent chemistry', () => {
    const fipronil = resolveOneTimeServiceCopy({ service: 'trenching', label: 'Termite Trenching', chemistryType: 'non_repellent' });
    expect(fipronil.outcome).toMatch(/carry it back to the colony/);
    const pyrethroid = resolveOneTimeServiceCopy({ service: 'trenching', label: 'Termite Trenching', chemistryType: 'repellent_pyrethroid' });
    expect(pyrethroid.outcome).toBe('A continuous liquid barrier around your foundation — a treated zone termites will not cross.');
    // Unknown chemistry fails closed to the barrier wording.
    expect(resolveOneTimeServiceCopy({ service: 'trenching', label: 'Termite Trenching' }).outcome).toBe(pyrethroid.outcome);
    // The warranty-period inspection bullet rides canonical sold-scope
    // metadata only: normalized tier plus the pricer's warranty slice.
    const purchased = { service: 'trenching', label: 'Termite Trenching', chemistryType: 'non_repellent', warrantyTier: 'one_year_retreat', warrantyAdder: 0 };
    expect(hasPurchasedTrenchingWarranty(purchased)).toBe(true);
    expect(resolveOneTimeServiceCopy(purchased).includes).toContain('Annual inspection during the warranty period');
    expect(resolveOneTimeServiceCopy(purchased, { noGuaranteeClaims: true }).includes).toContain('Annual inspection during the warranty period');
    expect(resolveOneTimeServiceCopy({ ...purchased, warrantyAdder: null }).includes).not.toContain('Annual inspection during the warranty period');
    expect(resolveOneTimeServiceCopy({ ...purchased, warrantyTier: 'none' }).includes).not.toContain('Annual inspection during the warranty period');
    expect(resolveOneTimeServiceCopy({ service: 'one_time_pest', label: 'Annual inspection during the warranty period', warrantyTier: 'one_year_retreat', warrantyAdder: 100 }, { noGuaranteeClaims: true }).includes).not.toContain('Annual inspection during the warranty period');
    expect(resolveOneTimeServiceCopy({ service: 'trenching', label: 'Termite Trenching' }).includes).not.toContain('Annual inspection during the warranty period');
  });

  test('rodent inspection: the fee-credit bullet carries the row\'s configured window, or is absent', () => {
    const with14 = resolveOneTimeServiceCopy({ service: 'rodent_inspection', label: 'Rodent Inspection', creditableWithinDays: 14 });
    expect(with14.includes).toContain('Inspection fee credited toward the recommended service when you book it within 14 days');
    const noWindow = resolveOneTimeServiceCopy({ service: 'rodent_inspection', label: 'Rodent Inspection' });
    expect(noWindow.includes.join(' ')).not.toMatch(/credited/);
  });

  test('exclusion: vent screening is promised only when priced (flag, or the legacy "+screening" detail via the normalizer)', () => {
    const screened = resolveOneTimeServiceCopy({ service: 'exclusion_v2', label: 'Full Rodent Exclusion', includesScreening: true });
    expect(screened.includes).toContain('Vent screening on attic, gable, and soffit vents');
    const bare = resolveOneTimeServiceCopy({ service: 'exclusion_v2', label: 'Full Rodent Exclusion', includesScreening: false });
    expect(bare.includes).not.toContain('Vent screening on attic, gable, and soffit vents');
    expect(resolveOneTimeServiceCopy({ service: 'rodent_exclusion', label: 'Rodent Exclusion' }).includes).not.toContain('Vent screening on attic, gable, and soffit vents');
  });

  test('no quote promises a screen on a dryer vent: mesh there catches lint (owner 2026-12-30)', () => {
    expect(JSON.stringify(require('../services/estimate-one-time-copy.json'))).not.toMatch(/dryer/i);
  });

  test('sanitation never promises insulation replacement; termite bait spacing is system-neutral', () => {
    expect(resolveOneTimeServiceCopy({ service: 'rodent_sanitation', label: 'Rodent Sanitation' }).includes.join(' ')).not.toMatch(/insulation/i);
    expect(resolveOneTimeServiceCopy({ service: 'termite_bait', label: 'Termite Bait Station Installation' }).includes.join(' ')).not.toMatch(/8–10 feet/);
  });

  test('resolveOneTimeRowCopies: exclusion component rows share one copy, included rows bare, two lawn treatments each keep theirs', () => {
    const rows = [
      { service: 'rodent_exclusion', label: 'Exclusion — wire mesh', amount: 400 },
      { service: 'rodent_exclusion', label: 'Exclusion — job minimum', amount: 150 },
      { service: 'rodent_exclusion', label: 'Inspection fee', amount: 0, serviceSpecificDiscountApplied: true },
      { service: 'wasp', label: 'Wasp Nest Treatment', amount: 150, nestRemovalSelected: true },
      // oneTimeLawn (weed) + lawnPestControl are two purchased jobs both stamped one_time_lawn (codex r9 P2).
      { service: 'one_time_lawn', label: 'One-Time Lawn Treatment', amount: 120, treatmentType: 'weed' },
      { service: 'one_time_lawn', label: 'Lawn Pest Control', amount: 140, treatmentType: 'pest' },
    ];
    const copies = resolveOneTimeRowCopies(rows);
    expect(copies.map((c) => (c ? c.key : null))).toEqual(['rodent_exclusion', null, null, 'wasp', 'one_time_lawn', 'one_time_lawn']);
  });

  test('one saved row never lends its sold scope to a sibling job (Codex #4982)', () => {
    // Front and rear wasp jobs; only the front one bought nest removal, and
    // the saved result holds just that row. It enriches its own job only.
    const contract = attachPublicPricingContract(
      { frequencies: [], oneTimeBreakdown: { total: 300, items: [
        { service: 'wasp', label: 'Front wasp nest treatment', amount: 150 },
        { service: 'wasp', label: 'Rear wasp nest treatment', amount: 150 },
      ] } },
      {},
      { result: { oneTime: { specItems: [
        { service: 'wasp', name: 'Front wasp nest treatment', price: 150, pricingBreakdown: { subtotal: 150, removal: 75 } },
      ] } } },
    );
    const [front, rear] = contract.oneTimeBreakdown.items;
    expect(front.copy.includes).toContain(ONE_TIME_SERVICE_COPY.wasp.removalBullet);
    expect(rear.copy.includes).toContain(ONE_TIME_SERVICE_COPY.wasp.noRemovalBullet);
    expect(rear.copy.includes).not.toContain(ONE_TIME_SERVICE_COPY.wasp.removalBullet);
  });

  // Owner ruling 2026-09-27: each service carries its own terms. The page
  // data stamps every row with termsScope, and its copy follows it.
  test('a residential bed bug job keeps its own guarantee beside a rodent job', () => {
    const contract = attachPublicPricingContract(
      { frequencies: [], oneTimeBreakdown: { total: 1550, items: [
        { service: 'bed_bug', label: 'Bed Bug Heat Treatment', amount: 650, warrantyEligible: true },
        { service: 'rodent_exclusion', label: 'Full Rodent Exclusion', amount: 900 },
      ] } },
      {},
      { result: { oneTime: { items: [
        { service: 'bed_bug', name: 'Bed Bug Heat Treatment', price: 650, warrantyEligible: true },
        { service: 'rodent_exclusion', name: 'Full Rodent Exclusion', price: 900 },
      ] } } },
    );
    const [bedBug, rodent] = contract.oneTimeBreakdown.items;
    expect(bedBug.termsScope).toBe('all');
    expect(bedBug.copy.assurance).toBe('Written 30-day guarantee on the treated areas');
    expect(rodent.termsScope).toBe('satisfaction');
    expect(rodent.copy.terms).toBe('Pay on service day.');
  });

  test('every one-time row of an estimate with commercial work keeps only its satisfaction clause', () => {
    const contract = attachPublicPricingContract(
      { frequencies: [], oneTimeBreakdown: { total: 650, items: [
        { service: 'bed_bug', label: 'Bed Bug Heat Treatment', amount: 650, warrantyEligible: true },
      ] } },
      {},
      { result: { oneTime: { items: [
        { service: 'bed_bug', name: 'Bed Bug Heat Treatment', price: 650, warrantyEligible: true, isCommercial: true },
      ] } } },
    );
    const [bedBug] = contract.oneTimeBreakdown.items;
    expect(bedBug.termsScope).toBe('satisfaction');
    expect(bedBug.copy.assurance).toBeNull();
    expect(`${bedBug.copy.includes.join(' ')} ${bedBug.copy.terms}`).not.toMatch(/guarantee|contract/i);
  });

  test('one-time lawn copy is neutral across turf basis and treatment type (fertilization is not described as a corrective treatment)', () => {
    const lawn = ONE_TIME_SERVICE_COPY.one_time_lawn;
    expect(`${lawn.outcome} ${lawn.includes.join(' ')}`).not.toMatch(/chinch|weed|fungus/i);
    expect(lawn.hero.sub).not.toMatch(/measured/i);
  });

  test('legacy mapper carries the sold-scope flags the pack reads (bed bug warranty, wasp removal, dethatching debris)', () => {
    const shaped = mapV1ToLegacyShape({
      lineItems: [
        { service: 'bed_bug', name: 'Bed Bug Heat Treatment — 2 room(s)', price: 1450, warrantyEligible: true },
        { service: 'wasp', name: 'Wasp Nest Treatment', price: 225, pricingBreakdown: { subtotal: 225, removal: 75 } },
        { service: 'dethatching', name: 'Lawn Dethatching', price: 300, debrisRemovalIncluded: false, cleanupLevel: 'none' },
        { service: 'rodent_inspection', name: 'Rodent Inspection', price: 149, creditableWithinDays: 14 },
        { service: 'exclusion_v2', name: 'Full Rodent Exclusion', price: 895, includesScreening: true },
        { service: 'one_time_pest', name: 'One-Time Pest Control', price: 189, includedScope: 'interior_unit_general_pest', scopeExclusions: ['interior only'], scopeNote: 'Interior of your unit only' },
        { service: 'trap_only_retainer', name: 'Standard', price: 49, trapOnlyRetainerBilling: 'monthly', retainerBilling: 'monthly' },
        { service: 'bora_care', name: 'Bora-Care Wood Treatment', price: 450, atticSqFt: null, surfaceSqFt: 640 },
      ],
      total: { oneTime: 2164, monthly: 0, annual: 0 },
    });
    // Specialty rows land in specItems, lawn one-time rows in items — both projections carry the flags.
    const items = [...(shaped?.oneTime?.specItems || []), ...(shaped?.oneTime?.items || [])];
    const byService = Object.fromEntries(items.map((it) => [it.service, it]));
    expect(byService.bed_bug.warrantyEligible).toBe(true);
    expect(byService.wasp.nestRemovalSelected).toBe(true);
    expect(byService.dethatching.debrisRemovalIncluded).toBe(false);
    expect(byService.rodent_inspection.creditableWithinDays).toBe(14);
    expect(byService.exclusion_v2.includesScreening).toBe(true);
    expect(byService.one_time_pest.includedScope).toBe('interior_unit_general_pest');
    expect(byService.trap_only_retainer.retainerBilling).toBe('monthly');
    expect(byService.bora_care.atticSqFt).toBeNull();
    expect(byService.bora_care.surfaceSqFt).toBe(640);
  });

  test('bed bug: the treatment-method bullet leads and follows the priced method', () => {
    const heat = resolveOneTimeServiceCopy({ service: 'bed_bug', label: 'Bed Bug Heat Treatment — 2 room(s) — trailer' });
    expect(heat.includes[0]).toMatch(/Whole-room heat to 120°F\+/);
    const chem = resolveOneTimeServiceCopy({ service: 'bed_bug', label: 'Bed Bug Chemical Treatment — 2 room(s), 2 visit(s)', warrantyEligible: true });
    expect(chem.includes[0]).toMatch(/Liquid and dust treatment/);
    // Owner ruling 2026-09-03: bed bug IS guaranteed — the pricer stamps
    // warrantyEligible:true on priced results and the copy reads it.
    expect(chem.assurance).toBe('Written 30-day guarantee on the treated areas');
    // A quote-required / legacy row without the flag fails closed.
    expect(resolveOneTimeServiceCopy({ service: 'bed_bug', label: 'Bed Bug Heat Treatment — 2 room(s)' }).assurance).toBeNull();
  });

  test('one-time pest keeps the 30-day callback; termite and rodent exclusion/trapping carry NO guarantee line', () => {
    expect(resolveOneTimeServiceCopy({ service: 'one_time_pest', label: 'One-Time Pest Control' }).assurance).toMatch(/^30-day callback/);
    for (const row of [
      { service: 'termite_bait', label: 'Termite Bait Station Installation' },
      { service: 'bora_care', label: 'Bora-Care Wood Treatment' },
      { service: 'termite_foam', label: 'Termite Foam Treatment' },
      { service: 'trenching', label: 'Termite Trenching' },
      { service: 'rodent_exclusion', label: 'Rodent Exclusion' },
      { service: 'rodent_trapping', label: 'Rodent Trapping' },
    ]) {
      const copy = resolveOneTimeServiceCopy(row);
      expect(copy.assurance).toBeNull();
      expect(copy.includes.join(' ')).not.toMatch(/guarantee/i);
    }
  });

  test('every pack entry ships an outcome, at least three bullets, terms, and a service-specific hero', () => {
    for (const entry of Object.values(ONE_TIME_SERVICE_COPY)) {
      expect(typeof entry.outcome).toBe('string');
      expect(entry.outcome.length).toBeGreaterThan(0);
      expect(entry.includes.length).toBeGreaterThanOrEqual(3);
      expect(typeof entry.terms).toBe('string');
      expect(typeof entry.hero.eyebrow).toBe('string');
      expect(entry.hero.h1).toMatch(/\{first\}/);
      expect(typeof entry.hero.sub).toBe('string');
    }
  });
});

describe('oneTimeOnlyIntelligenceCopy', () => {
  test('a single-service one-time quote gets that service\'s hero, Waves AI copy, and chips', () => {
    const ai = oneTimeOnlyIntelligenceCopy([roach2]);
    expect(ai.key).toBe('german_roach');
    expect(ai.hero.eyebrow).toBe('Your German roach cleanout');
    expect(ai.hero.h1).toBe('Hello {first}, your German roach cleanout quote is ready!');
    expect(ai.hero.sub).toMatch(/^Two targeted visits/);
    expect(ai.aiTitle).toBe('Waves AI built this cleanout for German roaches');
    expect(ai.askChips[0]).toBe('How do you get rid of German roaches?');
    expect(ai.askChips).toContain('What precautions should I follow for pets and children?');
  });

  test('discount rows do not break the single-key rule; mixed services return null; hero-only packs carry no AI copy', () => {
    expect(oneTimeOnlyIntelligenceCopy([roach2, { service: 'one_time_adjustment', kind: 'discount', amount: -50 }]).key).toBe('german_roach');
    expect(oneTimeOnlyIntelligenceCopy([roach2, { service: 'one_time_adjustment', label: 'WaveGuard Member Discount', price: -110 }]).key).toBe('german_roach');
    // A POSITIVE adjustment is the residual "Other one-time services" charge — a second, unknown service (codex r8 P0).
    expect(oneTimeOnlyIntelligenceCopy([roach2, { service: 'one_time_adjustment', label: 'Other one-time services', amount: 200 }])).toBeNull();
    expect(oneTimeOnlyIntelligenceCopy([roach2, { service: 'one_time_adjustment', label: 'Other one-time services', price: 200 }])).toBeNull();
    expect(oneTimeOnlyIntelligenceCopy([roach2, { service: 'wasp', label: 'Wasp Nest Treatment', amount: 150 }])).toBeNull();
    // Included (service-credit) and quote-required rows are services too — their presence makes the quote mixed.
    expect(oneTimeOnlyIntelligenceCopy([roach2, { service: 'wasp', label: 'Wasp Nest Treatment', amount: 0, kind: 'included', serviceSpecificDiscountApplied: true }])).toBeNull();
    expect(oneTimeOnlyIntelligenceCopy([roach2, { service: 'trenching', label: 'Termite Trenching', amount: null, kind: 'quote_required', quoteRequired: true }])).toBeNull();
    const foam = oneTimeOnlyIntelligenceCopy([{ service: 'termite_foam', label: 'Termite Foam', amount: 180 }]);
    expect(foam.hero.eyebrow).toBe('Your termite foam treatment');
    expect(foam.aiTitle).toBeUndefined();
    expect(foam.askChips).toEqual([]);
    expect(oneTimeOnlyIntelligenceCopy([])).toBeNull();
  });
});

describe('React /data contract', () => {
  const roachEstData = { result: { recurring: { services: [] }, oneTime: { items: [{ ...roach2, price: 350, name: roach2.label }] } } };

  test('one-time-only roach estimate: rows carry item.copy, the page carries oneTimeServiceCopy, chips are the roach set', () => {
    const contract = attachPublicPricingContract(
      { frequencies: [], oneTimeBreakdown: { total: 350, items: [roach2] } },
      { status: 'sent' },
      roachEstData,
    );
    expect(contract.oneTimeBreakdown.items[0].copy.key).toBe('german_roach');
    expect(contract.oneTimeBreakdown.items[0].copy.outcome).toMatch(/Two targeted visits/);
    expect(contract.oneTimeServiceCopy.aiTitle).toBe('Waves AI built this cleanout for German roaches');
    expect(contract.askChips[0]).toBe('How do you get rid of German roaches?');
    expect(contract.askChips.length).toBeLessThanOrEqual(6);
  });

  test('recurring pest plan with a roach cleanout add-on: the row keeps its copy, the page keeps the plan copy', () => {
    const contract = attachPublicPricingContract(
      {
        frequencies: [{ key: 'quarterly', label: 'Quarterly', price: 117, visitsPerYear: 4, billingKey: 'quarterly' }],
        oneTimeBreakdown: { total: 350, items: [roach2] },
      },
      { status: 'sent' },
      { result: { recurring: { services: [{ name: 'Pest Control', service: 'pest_control', mo: 39 }] }, oneTime: { items: [roach2] } } },
    );
    expect(contract.oneTimeBreakdown.items[0].copy.key).toBe('german_roach');
    expect(contract.oneTimeServiceCopy).toBeUndefined();
  });

  test('aligned one-time-choice rows resolve against their raw counterpart, so a unit-band pest choice stays interior-only and a wasp add-on keeps its removal', () => {
    const estData = { result: { recurring: { services: [] }, oneTime: { items: [
      { service: 'one_time_pest', name: 'One-Time Pest Control', price: 189, includedScope: 'interior_unit_general_pest' },
      { service: 'wasp', name: 'Wasp Nest Treatment', price: 225, nestRemovalSelected: true },
    ] } } };
    // The aligned choice breakdown keeps only service/label/amount/detail/kind.
    const contract = attachPublicPricingContract(
      { frequencies: [], oneTimeBreakdown: { total: 414, items: [
        { service: 'one_time_pest', label: 'One-Time Pest Control', amount: 189, detail: 'Single treatment', kind: 'charge' },
        { service: 'wasp', label: 'Wasp Nest Treatment', amount: 225, detail: 'Single treatment', kind: 'charge' },
      ] } },
      { status: 'sent', show_one_time_option: true },
      estData,
    );
    const [pest, wasp] = contract.oneTimeBreakdown.items;
    expect(pest.copy.includes).toContain(ONE_TIME_SERVICE_COPY.one_time_pest.interiorUnitBullet);
    expect(pest.copy.includes).not.toContain(ONE_TIME_SERVICE_COPY.one_time_pest.exteriorBullet);
    expect(wasp.copy.includes[0]).toBe(ONE_TIME_SERVICE_COPY.wasp.removalBullet);
    // The contract row itself is unchanged — only the resolver input was enriched.
    expect(pest.includedScope).toBeUndefined();
    expect(pest.amount).toBe(189);
  });

  test('a WDO quote (regulated certificate surface) gets no chips and no row copy', () => {
    const wdo = { service: 'wdo_inspection', label: 'WDO Inspection', amount: 125 };
    const contract = attachPublicPricingContract(
      { frequencies: [], oneTimeBreakdown: { total: 125, items: [wdo] } },
      { status: 'sent' },
      { result: { recurring: { services: [] }, oneTime: { items: [{ ...wdo, price: 125, name: wdo.label }] } } },
    );
    expect(contract.askChips).toEqual([]);
    expect(contract.oneTimeBreakdown.items[0].copy).toBeUndefined();
    expect(contract.oneTimeServiceCopy).toBeUndefined();
  });

  test('a mixed quote whose aligned breakdown dropped the second service still mints no page copy', () => {
    const contract = attachPublicPricingContract(
      { frequencies: [], oneTimeBreakdown: { total: 350, items: [roach2] } },
      { status: 'sent' },
      { result: { recurring: { services: [] }, oneTime: { items: [
        { ...roach2, price: 350, name: roach2.label },
        { service: 'wasp', label: 'Wasp Nest Treatment', name: 'Wasp Nest Treatment', price: 150 },
      ] } } },
    );
    expect(contract.oneTimeServiceCopy).toBeUndefined();
    expect(contract.oneTimeBreakdown.items[0].copy.key).toBe('german_roach');
  });

  test('a hero-only pack (termite foam) echoes the category chips it renders — oneTimeServiceCopy.askChips === askChips', () => {
    const foam = { service: 'termite_foam', label: 'Termite Foam Treatment', amount: 180 };
    const contract = attachPublicPricingContract(
      { frequencies: [], oneTimeBreakdown: { total: 180, items: [foam] } },
      { status: 'sent' },
      { result: { recurring: { services: [] }, oneTime: { items: [{ ...foam, price: 180, name: foam.label }] } } },
    );
    expect(contract.oneTimeServiceCopy.hero.eyebrow).toBe('Your termite foam treatment');
    expect(contract.oneTimeServiceCopy.aiTitle).toBeUndefined();
    expect(contract.askChips.length).toBeGreaterThan(0);
    expect(contract.oneTimeServiceCopy.askChips).toEqual(contract.askChips);
  });

  test('a regulated surface whose aligned breakdown dropped the WDO row still mints no page copy', () => {
    const contract = attachPublicPricingContract(
      { frequencies: [], oneTimeBreakdown: { total: 350, items: [roach2] } },
      { status: 'sent' },
      { result: { recurring: { services: [] }, oneTime: { items: [
        { ...roach2, price: 350, name: roach2.label },
        { service: 'wdo_inspection', label: 'WDO Inspection', name: 'WDO Inspection', price: 125 },
      ] } } },
    );
    expect(contract.askChips).toEqual([]);
    expect(contract.oneTimeServiceCopy).toBeUndefined();
    // …and the roach row carries no narrative copy either.
    expect(contract.oneTimeBreakdown.items[0].copy).toBeUndefined();
  });
});

describe('Waves AI intelligence payload', () => {
  test('one-time-only roach estimate describes the cleanout; a recurring plan keeps the generic title', () => {
    const solo = buildWaveGuardIntelligencePayload(
      { address: '1 Main St, Bradenton, FL 34203' },
      { result: { recurring: { services: [] }, oneTime: { items: [{ ...roach2, price: 350, name: roach2.label }] } } },
      { recurringServices: [] },
    );
    expect(solo.title).toBe('Waves AI built this cleanout for German roaches');
    expect(solo.body).toMatch(/One price covers every visit listed here/);

    const plan = buildWaveGuardIntelligencePayload(
      { address: '1 Main St, Bradenton, FL 34203' },
      { result: { recurring: { services: [{ name: 'Pest Control', service: 'pest_control', mo: 39 }] }, oneTime: { items: [{ ...roach2, price: 350, name: roach2.label }] } } },
      { recurringServices: [{ name: 'Pest Control', service: 'pest_control', mo: 39 }] },
    );
    expect(plan.title).toBe('Waves AI reviewed your property before pricing this estimate');

    // A plan estimate handed in with an EMPTY recurringServices option is
    // still a plan — the stored recurring rows decide, not the caller's list.
    const planEmptyOpt = buildWaveGuardIntelligencePayload(
      { address: '1 Main St, Bradenton, FL 34203' },
      { result: { recurring: { services: [{ name: 'Pest Control', service: 'pest_control', mo: 39 }] }, oneTime: { items: [{ ...roach2, price: 350, name: roach2.label }] } } },
      { recurringServices: [] },
    );
    expect(planEmptyOpt.title).toBe('Waves AI reviewed your property before pricing this estimate');
  });
});

describe('server-rendered page', () => {
  const noGuaranteeRows = [
    roach2,
    { service: 'one_time_pest', label: 'One-Time Pest Control', amount: 350 },
    { service: 'wasp', label: 'Wasp Nest Treatment', amount: 350 },
  ];
  const authoredTermiteData = (row) => ({
    result: { recurring: { services: [] }, oneTime: { items: [{ ...row, price: row.amount, name: row.label }] } },
    proposal: {
      enabled: true,
      buildings: [{ name: 'Building A', lineItems: [{ description: 'Termite Trenching', frequency: 'one_time', unitPrice: 180 }] }],
    },
  });

  test.each(noGuaranteeRows)('authored termite work neutralizes the legacy hero and expanded $service row copy', (row) => {
    const estData = authoredTermiteData(row);
    const noGuaranteeClaims = estimateMakesNoGuaranteeClaim(estData);
    expect(noGuaranteeClaims).toBe(true);
    const html = renderPage('mixed-termite-token', {
      id: 'estimate-termite-stale-copy', status: 'sent', customerName: 'Test Customer',
      address: '1 Main St, Bradenton, FL 34203', monthlyTotal: 0, annualTotal: 0,
      onetimeTotal: 350, quoteRequired: false, noGuaranteeClaims,
    }, estData);
    expect(html).toContain('Review the itemized service scope and terms below. Licensed &amp; insured.');
    expect(html).toContain('class="onetime-includes-wrap"');
    expect(html).toContain('Pay on service day.');
    expect(html).not.toMatch(/100% guaranteed|30-day callback|retreat guaranteed|backed by the Waves Guarantee|no contract/i);
    if (row.service === 'german_roach') {
      expect(html).toContain('Two targeted visits that treat the roaches');
      expect(html).toContain('Visit 2 about 10–14 days later');
    }
  });

  test.each(noGuaranteeRows)('the public contract neutralizes $service copy from the same authored-termite decision', (row) => {
    const estData = authoredTermiteData(row);
    const contract = attachPublicPricingContract(
      { frequencies: [], oneTimeBreakdown: { total: row.amount, items: [row] } },
      { status: 'sent' }, estData,
    );
    const copy = contract.oneTimeBreakdown.items[0].copy;
    expect(copy.assurance).toBeNull();
    expect(copy.includes.length).toBeGreaterThan(0);
    expect(copy.terms).toContain('Pay on service day.');
    expect(JSON.stringify(copy)).not.toMatch(/guarantee|callback|re[- ]?treat|risk[- ]?free|no contract/i);
    expect(contract.oneTimeServiceCopy.hero.sub).toBe('Review the itemized service scope and terms below. Licensed & insured.');
    // Resolving an estimate-wide exception must not mutate the shared pack.
    expect(resolveOneTimeServiceCopy(row).assurance).toMatch(/guarantee|callback/i);
  });

  test('a priced trenching warranty survives the termite policy on the public payload and legacy page', () => {
    const row = {
      service: 'trenching', label: 'Termite Trenching', amount: 900,
      chemistryType: 'non_repellent', warrantyTier: 'three_year_repair_retreat', warrantyAdder: 117,
      detail: 'Lifetime guarantee with free retreatments',
    };
    const estData = authoredTermiteData(row);
    expect(estimateMakesNoGuaranteeClaim(estData)).toBe(true);
    const contract = attachPublicPricingContract(
      { frequencies: [], oneTimeBreakdown: { total: row.amount, items: [row] } },
      { status: 'sent' }, estData,
    );
    const contractRow = contract.oneTimeBreakdown.items[0];
    expect(contractRow).toMatchObject({
      service: 'trenching', warrantyTier: 'three_year_repair_retreat', warrantyAdder: 117, detail: null,
    });
    expect(contractRow.copy.includes).toContain('Annual inspection during the warranty period');
    expect(JSON.stringify(contractRow.copy)).not.toMatch(/lifetime guarantee|callbacks?|free retreat|risk[- ]?free/i);

    const html = renderPage('purchased-warranty-token', {
      id: 'estimate-purchased-warranty', status: 'sent', customerName: 'Test Customer',
      address: '1 Main St, Bradenton, FL 34203', monthlyTotal: 0, annualTotal: 0,
      onetimeTotal: row.amount, quoteRequired: false, noGuaranteeClaims: true,
    }, estData);
    expect(html).toContain('Annual inspection during the warranty period');
    expect(html).not.toMatch(/Lifetime guarantee|free retreatments/i);
  });

  test.each([
    ['included tier', { warrantyTier: 'one_year_retreat', warrantyAdder: 0 }, {}, true],
    ['paid tier', { warrantyTier: 'three_year_repair_retreat', warrantyAdder: 117 }, {}, true],
    ['saved paid tier over a different frozen purchase',
      { warrantyTier: 'three_year_repair_retreat', warrantyAdder: 117 },
      { warrantyTier: 'one_year_retreat', warrantyAdder: 0 }, true],
    ['explicit pricing removal over saved purchase', { warrantyTier: 'three_year_repair_retreat', warrantyAdder: 117 }, { warrantyTier: 'none', warrantyAdder: 0 }, false],
    ['missing purchase evidence', { warrantyTier: 'three_year_repair_retreat' }, {}, false],
  ])('aligned trenching rows retain the same verified warranty evidence as their resolved copy: %s', (_label, rawScope, projectedScope, purchased) => {
    const row = { service: 'trenching', label: 'Termite Trenching', amount: 900, ...rawScope };
    const projected = { service: row.service, label: row.label, amount: row.amount, detail: 'Measured treatment path', ...projectedScope };
    const contract = attachPublicPricingContract(
      { frequencies: [], oneTimeBreakdown: { total: 900, items: [projected] } },
      { status: 'sent', show_one_time_option: true }, authoredTermiteData(row),
    );
    const returned = contract.oneTimeBreakdown.items[0];
    expect(returned.amount).toBe(900);
    expect(hasPurchasedTrenchingWarranty(returned)).toBe(purchased);
    expect(returned.copy.includes.includes('Annual inspection during the warranty period')).toBe(purchased);
    if (purchased) expect(returned).toMatchObject(rawScope);
  });

  test('projected rows union raw warranty proof from the saved engine container', () => {
    const projected = {
      service: 'trenching', label: 'Termite Trenching', amount: 900,
      warrantyTier: 'one_year_retreat',
    };
    const estData = {
      result: { recurring: { services: [] }, oneTime: { items: [projected] } },
      engineResult: { oneTime: { items: [{ ...projected, price: 900, warrantyAdder: 0 }] } },
    };
    const contract = attachPublicPricingContract(
      { frequencies: [], oneTimeBreakdown: { total: 900, items: [projected] } },
      { status: 'sent', show_one_time_option: true, noGuaranteeClaims: true },
      estData,
    );
    const returned = contract.oneTimeBreakdown.items[0];
    expect(returned).toMatchObject({ warrantyTier: 'one_year_retreat', warrantyAdder: 0 });
    expect(returned.copy.includes).toContain('Annual inspection during the warranty period');
  });

  test.each([
    ['none', 'three_year_repair_retreat', false],
    ['one_year_retreat', 'none', true],
  ])('fresh engine warranty %s survives public projection and assistant fallback over saved %s', async (
    warrantyTier, savedTier, purchased,
  ) => {
    const { generateEstimate } = require('../services/pricing-engine');
    const { buildEstimateAssistantContext, answerEstimateQuestionFallback } = require('../services/estimate-assistant');
    const engineInputs = { services: { trenching: {
      measurements: { perimeterLF: 240, concreteLF: 0 }, labelConfirmed: true, warrantyTier,
    } } };
    const generated = generateEstimate(engineInputs);
    const generatedRow = generated.lineItems.find((row) => row.service === 'trenching');
    expect(generatedRow.warrantyTier).toBe(warrantyTier);
    const estData = { engineInputs, result: { oneTime: { items: [{
      service: 'trenching', label: 'Termite Trenching', amount: 1200, price: 1200,
      warrantyTier: savedTier, warrantyAdder: savedTier === 'none' ? 0 : 117,
    }] } } };
    const estimate = { id: `live-trenching-warranty-${warrantyTier}`, status: 'draft', show_one_time_option: true,
      onetime_total: generatedRow.price, estimate_data: estData };
    for (const cached of [false, true]) {
      const bundle = await buildPricingBundle(estimate, { monthlyBilled: true });
      expect(bundle.source).toBe('engine_invocation');
      if (cached) expect(bundle.cacheHit).toBe(true);
      const item = bundle.oneTimeBreakdown.items.find((row) => row.service === 'trenching');
      expect(item.warrantyTier).toBe(warrantyTier);
      expect(hasPurchasedTrenchingWarranty(item)).toBe(purchased);
      expect(item.copy.includes.includes('Annual inspection during the warranty period')).toBe(purchased);
      const context = buildEstimateAssistantContext({ estimate, estData, pricingBundle: bundle,
        noGuaranteeClaims: true, serviceMode: 'one_time' });
      expect(context.oneTime.items[0].purchasedTerms)
        .toEqual(purchased ? ['Annual inspection during the warranty period'] : []);
      expect(answerEstimateQuestionFallback('What warranty did I buy?', context)
        .includes('Annual inspection during the warranty period')).toBe(purchased);
    }
    expect(require('../models/db')).not.toHaveBeenCalled();
  });

  test.each([
    ['none', { warrantyTier: 'none', warrantyAdder: 0 }],
    ['null', { warrantyTier: null, warrantyAdder: null }],
  ])('an explicit live %s warranty decision suppresses raw engine purchase proof', (_name, liveDecision) => {
    const row = { service: 'trenching', label: 'Termite Trenching', amount: 900 };
    const estData = {
      result: { recurring: { services: [] }, oneTime: { items: [{ ...row, ...liveDecision }] } },
      engineResult: { oneTime: { items: [{ ...row, price: 900, warrantyTier: 'one_year_retreat', warrantyAdder: 0 }] } },
    };
    const contract = attachPublicPricingContract(
      { frequencies: [], oneTimeBreakdown: { total: 900, items: [{ ...row, ...liveDecision }] } },
      { status: 'sent', show_one_time_option: true, noGuaranteeClaims: true },
      estData,
    );
    const returned = contract.oneTimeBreakdown.items[0];
    expect(hasPurchasedTrenchingWarranty(returned)).toBe(false);
    expect(returned.copy.includes).not.toContain('Annual inspection during the warranty period');
  });

  test.each([
    ['key alias removal', { key: 'trenching', label: 'Termite Trenching', price: 900,
      warrantyTier: 'none', warrantyAdder: 0 }],
    ['tier conflict', { service: 'trenching', label: 'Termite Trenching', price: 900,
      warrantyTier: 'three_year_repair_retreat' }],
    ['renamed removal', { service: 'trenching', label: 'Updated Trenching Scope', price: 900,
      warrantyTier: 'none', warrantyAdder: 0 }],
    ['zero-price removal', { service: 'trenching', label: 'Updated Trenching Scope', price: 0,
      warrantyTier: 'none', warrantyAdder: 0 }],
  ])('fully populated frozen projection honors current %s over older raw warranty proof', (_name, current) => {
    const projected = { service: 'trenching', label: 'Termite Trenching', amount: 900,
      warrantyTier: 'one_year_retreat', warrantyAdder: 0 };
    const raw = { service: 'trenching', label: 'Termite Trenching', price: 900,
      warrantyTier: 'one_year_retreat', warrantyAdder: 0 };
    const contract = attachPublicPricingContract(
      { frequencies: [], oneTimeBreakdown: { total: 900, items: [projected] } },
      { status: 'sent', show_one_time_option: true, noGuaranteeClaims: true },
      {
        result: { recurring: { services: [] }, oneTime: { items: [current] } },
        engineResult: { oneTime: { items: [raw] } },
      },
    );
    const returned = contract.oneTimeBreakdown.items[0];
    expect(hasPurchasedTrenchingWarranty(returned)).toBe(false);
    expect(returned.copy.includes).not.toContain('Annual inspection during the warranty period');
  });

  test.each([
    ['oneTime with empty root', (row) => ({ specItems: [], oneTime: { specItems: [row] } })],
    ['oneTime with unrelated root', (row) => ({ specItems: [{ service: 'one_time_pest', price: 250 }], oneTime: { specItems: [row] } })],
    ['nested oneTime with empty root', (row) => ({ specItems: [], results: { oneTime: { specItems: [row] } } })],
  ])('projected copy retains current nested warranty removal with %s specItems', (_name, currentShape) => {
    const row = { service: 'trenching', label: 'Termite Trenching', amount: 900, price: 900 };
    const contract = attachPublicPricingContract(
      { frequencies: [], oneTimeBreakdown: { total: 900, items: [row] } },
      { status: 'sent', show_one_time_option: true, noGuaranteeClaims: true },
      {
        result: currentShape({ ...row, warrantyTier: 'none', warrantyAdder: 0 }),
        engineResult: { oneTime: { items: [{ ...row, warrantyTier: 'one_year_retreat', warrantyAdder: 0 }] } },
      },
    );
    const returned = contract.oneTimeBreakdown.items[0];
    expect(hasPurchasedTrenchingWarranty(returned)).toBe(false);
    expect(returned.copy.includes).not.toContain('Annual inspection during the warranty period');
  });

  test('ambiguous duplicate raw rows cannot lend projected warranty proof', () => {
    const projected = {
      service: 'trenching', label: 'Termite Trenching', amount: 900,
      warrantyTier: 'one_year_retreat',
    };
    const estData = {
      result: { recurring: { services: [] }, oneTime: { items: [projected] } },
      engineResult: { oneTime: { items: [
        { ...projected, price: 900, warrantyAdder: 0 },
        { ...projected, price: 900, warrantyTier: 'three_year_repair_retreat', warrantyAdder: 117 },
      ] } },
    };
    const contract = attachPublicPricingContract(
      { frequencies: [], oneTimeBreakdown: { total: 900, items: [projected] } },
      { status: 'sent', show_one_time_option: true, noGuaranteeClaims: true },
      estData,
    );
    const returned = contract.oneTimeBreakdown.items[0];
    expect(hasPurchasedTrenchingWarranty(returned)).toBe(false);
    expect(returned.copy.includes).not.toContain('Annual inspection during the warranty period');
  });

  test.each([
    ['top-level specItems', (rows) => ({ specItems: rows })],
    ['oneTime specItems', (rows) => ({ oneTime: { specItems: rows } })],
    ['nested oneTime specItems', (rows) => ({ results: { oneTime: { specItems: rows } } })],
    ['lineItems', (rows) => ({ lineItems: rows })],
  ])('conflicting duplicate warranty rows in %s fail closed before normalization', (_name, engineShape) => {
    const projected = { service: 'trenching', label: 'Termite Trenching', amount: 900 };
    const conflicts = [
      { ...projected, price: 900, warrantyTier: 'one_year_retreat', warrantyAdder: 0 },
      { ...projected, price: 900, warrantyTier: 'three_year_repair_retreat', warrantyAdder: 117 },
    ];
    const contract = attachPublicPricingContract(
      { frequencies: [], oneTimeBreakdown: { total: 900, items: [projected] } },
      { status: 'sent', show_one_time_option: true, noGuaranteeClaims: true },
      {
        result: { recurring: { services: [] }, oneTime: { items: [projected] } },
        engineResult: engineShape(conflicts),
      },
    );
    const returned = contract.oneTimeBreakdown.items[0];
    expect(hasPurchasedTrenchingWarranty(returned)).toBe(false);
    expect(returned.copy.includes).not.toContain('Annual inspection during the warranty period');
  });

  test('a projected row with no saved counterpart stays warranty-neutral', () => {
    const projected = { service: 'trenching', label: 'Unmatched Trenching', amount: 900 };
    const contract = attachPublicPricingContract(
      { frequencies: [], oneTimeBreakdown: { total: 900, items: [projected] } },
      { status: 'sent', show_one_time_option: true, noGuaranteeClaims: true },
      { result: { recurring: { services: [] }, oneTime: { items: [
        { service: 'one_time_pest', label: 'General Pest Treatment', amount: 250 },
      ] } } },
    );
    const returned = contract.oneTimeBreakdown.items[0];
    expect(hasPurchasedTrenchingWarranty(returned)).toBe(false);
    expect(returned.copy.includes).not.toContain('Annual inspection during the warranty period');
  });

  test.each([
    ['unmatched label', 'Front foundation', 'Rear foundation', 900, false],
    ['same label and price', 'Other foundation', 'Other foundation', 900, false],
    ['same label with distinct prices', 'Other foundation', 'Other foundation', 600, true],
  ])('a projected row borrows warranty scope only from an unambiguous raw row: %s', (_case, firstLabel, secondLabel, secondAmount, purchased) => {
    const rows = [
      { service: 'trenching', label: firstLabel, amount: 900, detail: 'Front treatment area', warrantyTier: 'three_year_repair_retreat', warrantyAdder: 117 },
      { service: 'trenching', label: secondLabel, amount: secondAmount, detail: 'Rear treatment area', warrantyTier: 'none', warrantyAdder: 0 },
    ];
    const contract = attachPublicPricingContract(
      { frequencies: [], oneTimeBreakdown: { total: 900, items: [{ service: 'trenching', label: 'Other foundation', amount: 900 }] } },
      { status: 'sent', show_one_time_option: true, noGuaranteeClaims: true },
      { result: { recurring: { services: [] }, oneTime: { items: rows } } },
    );
    const returned = contract.oneTimeBreakdown.items[0];
    expect(hasPurchasedTrenchingWarranty(returned)).toBe(purchased);
    expect(returned.copy.includes.includes('Annual inspection during the warranty period')).toBe(purchased);
  });

  test.each([
    ['same-price singleton purchase',
      [
        { service: 'trenching', label: 'Front Trenching', amount: 900 },
        { service: 'trenching', label: 'Rear Trenching', amount: 900 },
      ],
      [{ service: 'trenching', label: 'Front Trenching', amount: 900,
        warrantyTier: 'three_year_repair_retreat', warrantyAdder: 117 }],
      ['Front Trenching']],
    ['renamed distinct-price jobs',
      [
        { service: 'trenching', label: 'Current north scope', amount: 900 },
        { service: 'trenching', label: 'Current south scope', amount: 700 },
      ],
      [
        { service: 'trenching', label: 'Legacy front scope', amount: 900,
          warrantyTier: 'three_year_repair_retreat', warrantyAdder: 117 },
        { service: 'trenching', label: 'Legacy rear scope', amount: 700,
          warrantyTier: 'none', warrantyAdder: 0 },
      ],
      ['Current north scope']],
    ['same-price paid and unpaid jobs',
      [
        { service: 'trenching', label: 'Front Trenching', amount: 900 },
        { service: 'trenching', label: 'Rear Trenching', amount: 900 },
      ],
      [
        { service: 'trenching', label: 'Front Trenching', amount: 900,
          warrantyTier: 'one_year_retreat', warrantyAdder: 0 },
        { service: 'trenching', label: 'Rear Trenching', amount: 900,
          warrantyTier: 'none', warrantyAdder: 0 },
      ],
      ['Front Trenching']],
    ['changed-price label reservation',
      [
        { service: 'trenching', label: 'Front Trenching', amount: 700 },
        { service: 'trenching', label: 'Rear Trenching', amount: 900 },
      ],
      [{ service: 'trenching', label: 'Front Trenching', amount: 900,
        warrantyTier: 'three_year_repair_retreat', warrantyAdder: 117 }],
      ['Front Trenching']],
    ['equal-price exact-label reservation before renamed fallback',
      [
        { service: 'trenching', label: 'Front Trenching', amount: 900 },
        { service: 'trenching', label: 'Current rear scope', amount: 900 },
      ],
      [
        { service: 'trenching', label: 'Front Trenching', amount: 900,
          warrantyTier: 'none', warrantyAdder: 0 },
        { service: 'trenching', label: 'Legacy rear scope', amount: 900,
          warrantyTier: 'one_year_retreat', warrantyAdder: 0 },
      ],
      ['Current rear scope']],
    ['reversed equal-price exact-label reservation before renamed fallback',
      [
        { service: 'trenching', label: 'Current rear scope', amount: 900 },
        { service: 'trenching', label: 'Front Trenching', amount: 900 },
      ],
      [
        { service: 'trenching', label: 'Legacy rear scope', amount: 900,
          warrantyTier: 'one_year_retreat', warrantyAdder: 0 },
        { service: 'trenching', label: 'Front Trenching', amount: 900,
          warrantyTier: 'none', warrantyAdder: 0 },
      ],
      ['Current rear scope']],
  ])('public projection assigns warranty evidence to one distinct trenching job: %s', (
    _name, projectedRows, savedRows, purchasedLabels,
  ) => {
    const contract = attachPublicPricingContract(
      { frequencies: [], oneTimeBreakdown: { total: projectedRows.reduce((sum, row) => sum + row.amount, 0), items: projectedRows } },
      { status: 'sent', show_one_time_option: true, noGuaranteeClaims: true },
      { result: { recurring: { services: [] }, oneTime: { items: savedRows } } },
    );
    expect(contract.oneTimeBreakdown.items
      .filter((row) => row.copy.includes.includes('Annual inspection during the warranty period'))
      .map((row) => row.label)).toEqual(purchasedLabels);
  });

  test('live engine rows keep their own warranty decision when display identities are identical', () => {
    const rows = [
      { service: 'trenching', label: 'Termite Trenching', amount: 900,
        warrantyTier: 'one_year_retreat', warrantyAdder: 0 },
      { service: 'trenching', label: 'Termite Trenching', amount: 900,
        warrantyTier: 'none', warrantyAdder: 0 },
    ];
    const contract = attachPublicPricingContract(
      { source: 'engine_invocation', snapshotHit: false, frequencies: [],
        oneTimeBreakdown: { total: 1800, items: rows } },
      { status: 'sent', show_one_time_option: true, noGuaranteeClaims: true },
      {},
    );
    expect(contract.oneTimeBreakdown.items.map((row) => (
      row.copy.includes.includes('Annual inspection during the warranty period')
    ))).toEqual([true, false]);
  });

  test.each([
    ['purchased', { warrantyTier: 'one_year_retreat', warrantyAdder: 0 }, true],
    ['removed', { warrantyTier: 'none', warrantyAdder: 0 }, false],
    ['unknown', { warrantyTier: 'one_year_retreat' }, false],
  ])('engine-only SSR trenching keeps exact warranty evidence: %s', (_name, warranty, purchased) => {
    const html = renderPage('engine-only-warranty-token', {
      id: 'estimate-engine-only-warranty', status: 'sent', customerName: 'Test Customer',
      address: '1 Main St, Bradenton, FL 34203', monthlyTotal: 0, annualTotal: 0,
      onetimeTotal: 900, quoteRequired: false, noGuaranteeClaims: true,
    }, {
      engineResult: {
        lineItems: [{ service: 'trenching', label: 'Termite Trenching', price: 900, ...warranty }],
        oneTime: { total: 900 },
      },
    });
    expect(html.includes('Annual inspection during the warranty period')).toBe(purchased);
  });

  test.each([
    ['Rain re-spray guarantee', false],
    ['Rain re-spray within 48 hours', false],
    ['Free re-service between visits', false],
    ['One-year warranty', false],
    ['Exterior landscaping treatment', true],
  ])('the public contract and legacy renderer apply the estimate policy to raw detail: %s', (detail, retained) => {
    const row = { service: 'one_time_mosquito', label: 'One-Time Mosquito Treatment', amount: 275, detail };
    for (const noGuaranteeClaims of [true, false]) {
      const estData = authoredTermiteData(row);
      estData.proposal.enabled = noGuaranteeClaims;
      const estimate = {
        id: 'estimate-raw-detail', status: 'sent', customerName: 'Test Customer',
        address: '1 Main St, Bradenton, FL 34203', monthlyTotal: 0, annualTotal: 0,
        onetimeTotal: 275, quoteRequired: false, noGuaranteeClaims,
      };
      const contract = attachPublicPricingContract(
        { frequencies: [], oneTimeBreakdown: { total: 275, items: [row] } },
        estimate, estData,
      );
      const html = renderPage('raw-detail-token', estimate, estData);
      const shouldRetain = !noGuaranteeClaims || retained;
      expect(contract.oneTimeBreakdown.items[0].detail).toBe(shouldRetain ? detail : null);
      expect(html.includes(`<div class="sub">${detail}</div>`)).toBe(shouldRetain);
      expect(html).toContain('$275');
      expect(row.detail).toBe(detail);
    }
  });

  test.each([true, false])('the legacy one-time toggle honors the estimate guarantee decision (%s)', (noGuaranteeClaims) => {
    const html = renderPage('termite-toggle-token', {
      status: 'sent', customerName: 'Test Customer', address: '1 Main St, Bradenton, FL 34203',
      monthlyTotal: 50, annualTotal: 600, onetimeTotal: 0, tier: 'Bronze',
      showOneTimeOption: true, oneTimeChoicePrice: 350, noGuaranteeClaims,
    }, { result: {
      recurring: { services: [{ service: 'pest_control', name: 'Pest Control', mo: 50 }] },
      oneTime: { items: [], specItems: [] }, results: { pest: { apps: 4 } },
    } });
    expect(html).toContain('data-mode-only="one_time"');
    const callback = 'Includes a 30-day callback period if pests return after this visit.';
    if (noGuaranteeClaims) expect(html).not.toContain(callback);
    else expect(html).toContain(callback);
  });

  test.each([
    ['pest_control', 'Pest Control', 'Re-service between visits at no charge'],
    ['lawn_care', 'Lawn Care', 'Between-visit service calls at no charge'],
  ])('legacy %s perks keep ordinary benefits without a free-service promise on mixed termite work', (service, name, freeServiceClaim) => {
    for (const noGuaranteeClaims of [true, false]) {
      const html = renderPage('mixed-termite-perks', {
        status: 'sent', customerName: 'Test Customer', address: '1 Main St, Bradenton, FL 34203',
        monthlyTotal: 50, annualTotal: 600, onetimeTotal: 0, tier: 'Bronze', noGuaranteeClaims,
      }, { result: {
        recurring: { services: [{ service, name, mo: 50 }] },
        oneTime: { items: [], specItems: [] }, results: { pest: { apps: 4 } },
      } });
      const perks = html.match(/<ul class="perks-list">([\s\S]*?)<\/ul>/)[1];
      expect(perks.includes(freeServiceClaim)).toBe(!noGuaranteeClaims);
      expect(perks).toContain('Locked-in pricing for 12 months');
      if (noGuaranteeClaims) expect(html).not.toContain('protection between treatments');
    }
  });

  test('one-time-only roach estimate renders the outcome, the visit bullets, the terms, and the roach chips', () => {
    const est = {
      id: 'estimate-roach-ssr',
      status: 'sent',
      customerName: 'Test Customer',
      address: '1 Main St, Bradenton, FL 34203',
      monthlyTotal: 0,
      annualTotal: 0,
      onetimeTotal: 350,
      quoteRequired: false,
    };
    const html = renderPage('roach-token', est, {
      result: { recurring: { services: [] }, oneTime: { items: [{ ...roach2, price: 350, name: roach2.label }] } },
    });
    expect(html).toContain('class="onetime-outcome"');
    expect(html).toContain('Two targeted visits');
    // Bullets ride a native <details> dropdown, collapsed by default.
    expect(html).toContain('<details class="onetime-includes-wrap"><summary>See everything included (7)</summary>');
    // A closed <details> prints nothing — the page opens every inclusion list on beforeprint (codex r6).
    expect(html).toContain("window.addEventListener('beforeprint', () => { document.querySelectorAll('details.onetime-includes-wrap')");
    expect(html).toContain('Gel bait placed where German roaches actually live');
    expect(html).toContain('Non-repellent crack-and-crevice spray plus a one-time insect growth regulator (IGR)');
    expect(html).toContain('Visit 2 about 10–14 days later');
    // Hero names the service, with the first name and the visit count filled.
    expect(html).toContain('<div class="eyebrow">Your German roach cleanout</div>');
    expect(html).toContain('<h1>Hello Test, your German roach cleanout quote is ready!</h1>');
    expect(html).toContain('<p class="hero-sub">Two targeted visits at one price');
    expect(html).toContain('100% guaranteed with the Waves Guarantee');
    expect(html).toContain('Pay on service day. No recurring schedule, no contract.');
    expect(html).toContain('Waves AI built this cleanout for German roaches');
    expect(html).toContain('data-estimate-ask-prompt="How do you get rid of German roaches?"');
    expect(html).toContain('data-estimate-ask-prompt="What should I do before the first visit?"');
  });

  test('a mixed one-time quote keeps the generic hero and per-row copy only', () => {
    const est = {
      id: 'estimate-mixed-ssr',
      status: 'sent',
      customerName: 'Test Customer',
      address: '1 Main St, Bradenton, FL 34203',
      monthlyTotal: 0,
      annualTotal: 0,
      onetimeTotal: 500,
      quoteRequired: false,
    };
    const html = renderPage('mixed-token', est, {
      result: { recurring: { services: [] }, oneTime: { items: [
        { ...roach2, price: 350, name: roach2.label },
        { service: 'wasp', label: 'Wasp Nest Treatment', name: 'Wasp Nest Treatment', price: 150 },
      ] } },
    });
    expect(html).toContain('<h1>Hello Test, your estimate is ready!</h1>');
    expect(html).not.toContain('class="hero-sub"');
    expect(html).toContain('Gel bait placed where German roaches actually live');
    expect(html).toContain('Nest treatment — physical nest removal is available as an add-on');
    expect(html).not.toContain('Waves AI built this cleanout for German roaches');
  });

  test('an engine-backed estimate (no result.oneTime rows) keeps its sold-scope flags on the SSR page', () => {
    const est = {
      id: 'estimate-engine-ssr',
      status: 'sent',
      customerName: 'Test Customer',
      address: '1 Main St, Bradenton, FL 34203',
      monthlyTotal: 0,
      annualTotal: 0,
      onetimeTotal: 300,
      quoteRequired: false,
    };
    const html = renderPage('engine-token', est, {
      engineResult: { lineItems: [
        { service: 'wasp', name: 'Wasp Nest Treatment', price: 300, pricingBreakdown: { subtotal: 300, removal: 75 } },
      ] },
    });
    expect(html).toContain('Nest treatment and physical removal');
    expect(html).not.toContain('physical nest removal is available as an add-on');
  });

  test('a regulated WDO surface renders no row copy at all, even for a roach row beside it', () => {
    const est = {
      id: 'estimate-wdo-ssr',
      status: 'sent',
      customerName: 'Test Customer',
      address: '1 Main St, Bradenton, FL 34203',
      monthlyTotal: 0,
      annualTotal: 0,
      onetimeTotal: 475,
      quoteRequired: false,
    };
    const html = renderPage('wdo-token', est, {
      result: { recurring: { services: [] }, oneTime: { items: [
        { ...roach2, price: 350, name: roach2.label },
        { service: 'wdo_inspection', label: 'WDO Inspection', name: 'WDO Inspection', price: 125 },
      ] } },
    });
    expect(html).not.toContain('class="onetime-outcome"');
    expect(html).not.toContain('<details class="onetime-includes-wrap"');
    expect(html).not.toContain('class="hero-sub"');
  });

  test('one-time copy packs stay aligned with live field protocols and wording standards (2026-11-29 audit)', () => {
    const serialized = JSON.stringify(ONE_TIME_SERVICE_COPY);
    expect(serialized).not.toMatch(/ULV fogging|\bre-fog\b/i);
    expect(serialized).not.toMatch(/electronic traps/i);
    expect(serialized).not.toMatch(/nest is dead/i);
    expect(serialized).not.toMatch(/\bsafe once dry\b/i);
    expect(ONE_TIME_SERVICE_COPY.bed_bug.includes.join(' ')).toContain('fitted when purchased');
    expect(ONE_TIME_SERVICE_COPY.rodent_trapping.includes.join(' ')).toContain('Up to 8 attic snap traps');
  });
});
