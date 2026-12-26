/**
 * Guard tests for splitting the shared `one_time_lawn` engine key into durable
 * catalog identities (one per treatment, the general `lawn_care_one_time` when none was picked) at booking
 * without changing any pricing or breaking legacy pre-deploy estimates.
 */

const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const {
  bookingServiceFor,
  recoveredCatalogKey,
  serviceCategoryForOneTimeChoice,
  oneTimeChoiceAmountForEstimate,
  resolveAcceptOneTimeTotal,
} = require('../routes/estimate-public');
const { resolveEstimateSlotProfile } = require('../services/estimate-slot-availability');
const { catalogLinkForProfile } = require('../services/slot-reservation');

const LAWN_ONE_TIME_ROW = {
  id: '105a3761-f5d7-41d6-a1e6-1965b1e869a3',
  service_key: 'lawn_care_one_time',
  name: 'One-Time Lawn Care Service',
  default_duration_minutes: 60,
  min_duration_minutes: 30,
  max_duration_minutes: 90,
  is_active: true,
};

const LAWN_WEED_ROW = { ...LAWN_ONE_TIME_ROW, id: '33333333-3333-3333-3333-333333333333', service_key: 'lawn_weed_one_time', name: 'One-Time Lawn Weed Control Service' };
const LAWN_FERT_ROW = { ...LAWN_ONE_TIME_ROW, id: '44444444-4444-4444-4444-444444444444', service_key: 'lawn_fertilization_one_time', name: 'One-Time Lawn Fertilization Service' };
const LAWN_FUNGUS_ROW = { ...LAWN_ONE_TIME_ROW, id: '55555555-5555-5555-5555-555555555555', service_key: 'lawn_fungus_one_time', name: 'One-Time Lawn Fungus Control Service' };

const LAWN_KNOCKDOWN_ROW = {
  id: '070d4939-7d78-4d24-bee1-2bd91e08dad9',
  service_key: 'lawn_pest_knockdown',
  name: 'Lawn Pest Knockdown Service',
  default_duration_minutes: 30,
  min_duration_minutes: 25,
  max_duration_minutes: 60,
  is_active: true,
};

const TERMITE_BAIT_ROW = {
  id: '22222222-2222-2222-2222-222222222222',
  service_key: 'termite_bait',
  name: 'Termite Bait Station Service',
  default_duration_minutes: 60,
  is_active: true,
};

function makeCatalogDb(rows = [LAWN_ONE_TIME_ROW, LAWN_WEED_ROW, LAWN_FERT_ROW, LAWN_FUNGUS_ROW, LAWN_KNOCKDOWN_ROW, TERMITE_BAIT_ROW]) {
  const conn = {
    isTransaction: false,
    transaction: async (cb) => {
      const sp = (table) => {
        if (table !== 'services') throw new Error(`Unexpected table ${table}`);
        const filters = {};
        const q = {
          where(cond) {
            if (cond && typeof cond === 'object') Object.assign(filters, cond);
            return q;
          },
          whereRaw() { return q; },
          andWhere(cond) {
            if (cond && typeof cond === 'object') Object.assign(filters, cond);
            return q;
          },
          limit() { return q; },
          select() {
            const matched = rows.filter((r) => Object.entries(filters).every(([k, v]) => r[k] === v));
            return Promise.resolve(matched);
          },
        };
        return q;
      };
      return cb(sp);
    },
  };
  return conn;
}

const RESIDENTIAL_HOME = {
  homeSqFt: 2200,
  stories: 1,
  lotSqFt: 10000,
  lawnSqFt: 5500,
};

describe('One-Time Lawn vs Lawn Pest Knockdown catalog identity split', () => {
  test('priceOneTimeLawn stamps the services-list key of each treatment with identical pricing', () => {
    const byType = {};
    for (const treatmentType of ['fert', 'weed', 'fungicide', 'pest']) {
      const eng = generateEstimate({
        ...RESIDENTIAL_HOME,
        services: { oneTimeLawn: { treatmentType, track: 'st_augustine' } },
      });
      const line = eng.lineItems.find((l) => l.service === 'one_time_lawn');
      expect(line).toBeDefined();
      expect(line.price).toBeGreaterThan(0);
      byType[treatmentType] = line;

      const mapped = mapV1ToLegacyShape(eng);
      const otItem = mapped.oneTime.items.find((i) => i.service === 'one_time_lawn');
      expect(otItem.catalogServiceKey).toBe(line.catalogServiceKey);
      expect(otItem.treatmentType).toBe(treatmentType);
      expect(otItem.price).toBe(line.price);
    }

    expect(byType.fert.catalogServiceKey).toBe('lawn_fertilization_one_time');
    expect(byType.weed.catalogServiceKey).toBe('lawn_weed_one_time');
    expect(byType.fungicide.catalogServiceKey).toBe('lawn_fungus_one_time');
    expect(byType.pest.catalogServiceKey).toBe('lawn_pest_knockdown');
    expect(byType.fert.price).toBe(byType.weed.price);
    expect(byType.pest.price).toBeGreaterThan(byType.weed.price);

    const knockdownEng = generateEstimate({
      ...RESIDENTIAL_HOME,
      services: { lawnPestControl: { track: 'st_augustine' } },
    });
    const knockdownLine = knockdownEng.lineItems.find((l) => l.service === 'one_time_lawn');
    expect(knockdownLine.name).toBe('One-Time Lawn Pest Control Service');
    expect(knockdownLine.catalogServiceKey).toBe('lawn_pest_knockdown');
    expect(knockdownLine.price).toBe(byType.pest.price);

    const knockdownMapped = mapV1ToLegacyShape(knockdownEng);
    expect(knockdownMapped.oneTime.items[0].catalogServiceKey).toBe('lawn_pest_knockdown');
  });

  test('new One-Time Lawn (weed) and Lawn Pest Knockdown estimates resolve their distinct catalog rows end-to-end under lawn_care category', async () => {
    const conn = makeCatalogDb();

    const weedEng = generateEstimate({
      ...RESIDENTIAL_HOME,
      services: { oneTimeLawn: { treatmentType: 'weed', track: 'st_augustine' } },
    });
    const weedEstimate = {
      id: 'est-weed-new',
      service_interest: 'One-Time Lawn',
      estimate_data: { engineResult: weedEng, result: mapV1ToLegacyShape(weedEng) },
    };
    const weedProfile = resolveEstimateSlotProfile(weedEstimate, { serviceMode: 'one_time' });
    expect(weedProfile.services[0].service).toBe('lawn_care');
    const weedLink = await catalogLinkForProfile(conn, weedProfile);
    expect(weedLink?.service_key).toBe('lawn_weed_one_time');
    expect(weedLink?.id).toBe(LAWN_WEED_ROW.id);

    const pestEng = generateEstimate({
      ...RESIDENTIAL_HOME,
      services: { oneTimeLawn: { treatmentType: 'pest', track: 'st_augustine' } },
    });
    const pestEstimate = {
      id: 'est-pest-new',
      service_interest: 'One-Time Lawn',
      estimate_data: { engineResult: pestEng, result: mapV1ToLegacyShape(pestEng) },
    };
    const pestProfile = resolveEstimateSlotProfile(pestEstimate, { serviceMode: 'one_time' });
    expect(pestProfile.services[0].service).toBe('lawn_care');
    const pestLink = await catalogLinkForProfile(conn, pestProfile);
    expect(pestLink?.service_key).toBe('lawn_pest_knockdown');
    expect(pestLink?.id).toBe(LAWN_KNOCKDOWN_ROW.id);

    const kdEng = generateEstimate({
      ...RESIDENTIAL_HOME,
      services: { lawnPestControl: { track: 'st_augustine' } },
    });
    const kdEstimate = {
      id: 'est-kd-new',
      service_interest: 'Lawn Pest',
      estimate_data: { engineResult: kdEng, result: mapV1ToLegacyShape(kdEng) },
    };
    const kdProfile = resolveEstimateSlotProfile(kdEstimate, { serviceMode: 'one_time' });
    expect(kdProfile.services[0].catalogServiceKey).toBe('lawn_pest_knockdown');
    const kdLink = await catalogLinkForProfile(conn, kdProfile);
    expect(kdLink?.service_key).toBe('lawn_pest_knockdown');
    expect(kdLink?.id).toBe(LAWN_KNOCKDOWN_ROW.id);
  });

  test('legacy pre-deploy One-Time Lawn weed and pest estimates (without catalogServiceKey) still resolve the right catalog row', async () => {
    const conn = makeCatalogDb();

    // Synthetic copy of an already-sent pre-deploy One-Time Lawn WEED estimate (no catalogServiceKey).
    const legacyWeedEstimate = {
      id: 'est-legacy-weed',
      service_interest: 'One-Time Lawn',
      pricing_authority: 'LOCKED',
      estimate_data: {
        inputs: { svcOnetimeLawn: true, otLawnType: 'WEED' },
        engineResult: { lineItems: [{ service: 'one_time_lawn', treatmentType: 'weed', price: 310, estimatedOnSiteMinutes: 63 }] },
        result: { oneTime: { items: [{ service: 'one_time_lawn', name: 'One-Time Lawn', price: 310 }], total: 310 } },
      },
    };
    const legacyWeedProfile = resolveEstimateSlotProfile(legacyWeedEstimate, { serviceMode: 'one_time' });
    const legacyWeedLink = await catalogLinkForProfile(conn, legacyWeedProfile);
    expect(legacyWeedLink?.service_key).toBe('lawn_weed_one_time');

    // Legacy pre-deploy admin estimate with otLawnType='PEST' (result lacks treatmentType; engineResult has it).
    const legacyAdminPestEstimate = {
      id: 'est-legacy-admin-pest',
      service_interest: 'One-Time Lawn',
      pricing_authority: 'LOCKED',
      estimate_data: {
        inputs: { svcOnetimeLawn: true, otLawnType: 'PEST' },
        engineResult: { lineItems: [{ service: 'one_time_lawn', treatmentType: 'pest', price: 372 }] },
        result: { oneTime: { items: [{ service: 'one_time_lawn', name: 'One-Time Lawn', price: 372 }], total: 372 } },
      },
    };
    const legacyPestProfile = resolveEstimateSlotProfile(legacyAdminPestEstimate, { serviceMode: 'one_time' });
    const legacyPestLink = await catalogLinkForProfile(conn, legacyPestProfile);
    expect(legacyPestLink?.service_key).toBe('lawn_pest_knockdown');

    // Legacy pre-deploy Lawn Pest Knockdown estimate with no treatmentType, matched by exact phrase.
    const legacyKnockdownEstimate = {
      id: 'est-legacy-kd',
      service_interest: 'Lawn Pest',
      estimate_data: {
        result: { oneTime: { items: [{ service: 'one_time_lawn', name: 'Lawn Pest Knockdown Service', price: 245 }], total: 245 } },
      },
    };
    const legacyKdProfile = resolveEstimateSlotProfile(legacyKnockdownEstimate, { serviceMode: 'one_time' });
    const legacyKdLink = await catalogLinkForProfile(conn, legacyKdProfile);
    expect(legacyKdLink?.service_key).toBe('lawn_pest_knockdown');
  });

  test('tight knockdown regex does not misclassify unrelated knockdown labels as lawn_pest_knockdown', async () => {
    const conn = makeCatalogDb();
    const mixedLabelProfile = {
      serviceMode: 'one_time',
      services: [{ service: 'lawn_care', label: 'One-Time Lawn Care Service + Mosquito Knockdown', engineKey: 'one_time_lawn' }],
    };
    const link = await catalogLinkForProfile(conn, mixedLabelProfile);
    expect(link?.service_key).toBe('lawn_care_one_time');
  });

  test('allowlist rejects untrusted catalogServiceKey values on one_time_lawn rows (fails closed to null)', async () => {
    const conn = makeCatalogDb();
    const spoofedProfile = {
      serviceMode: 'one_time',
      services: [{
        service: 'lawn_care',
        label: 'One-Time Lawn Care Service',
        engineKey: 'one_time_lawn',
        catalogServiceKey: 'termite_bait',
      }],
    };
    const link = await catalogLinkForProfile(conn, spoofedProfile);
    expect(link).toBeNull();
  });

  test('commercial one_time_lawn with generic label propagates isCommercial and never stamps a residential catalog row', async () => {
    const conn = makeCatalogDb();
    const commercialEstimate = {
      id: 'est-commercial-ot-lawn',
      service_interest: 'One-Time Lawn',
      estimate_data: {
        result: {
          oneTime: {
            items: [{
              service: 'one_time_lawn',
              name: 'One-Time Lawn',
              price: 450,
              catalogServiceKey: 'lawn_care_one_time',
              isCommercial: true,
            }],
            total: 450,
          },
        },
      },
    };
    const commercialProfile = resolveEstimateSlotProfile(commercialEstimate, { serviceMode: 'one_time' });
    expect(commercialProfile.services[0].commercial).toBe(true);
    const link = await catalogLinkForProfile(conn, commercialProfile);
    expect(link).toBeNull();
  });

  test('mixed oneTimeLawn (weed) + lawnPestControl keeps both distinct rows through mapping, slot profile, and booking-link recovery', async () => {
    const conn = makeCatalogDb();
    const mixedEng = generateEstimate({
      ...RESIDENTIAL_HOME,
      services: {
        oneTimeLawn: { treatmentType: 'weed', track: 'st_augustine', tier: 'enhanced' },
        lawnPestControl: { track: 'st_augustine' },
      },
    });
    const mapped = mapV1ToLegacyShape(mixedEng);
    expect(mapped.oneTime.items.map((i) => i.catalogServiceKey)).toEqual(['lawn_weed_one_time', 'lawn_pest_knockdown']);
    expect(mapped.oneTime.items.map((i) => i.treatmentType)).toEqual(['weed', 'pest']);

    const estData = { engineResult: mixedEng, result: mapped };
    const profile = resolveEstimateSlotProfile({
      id: 'est-mixed-weed-kd',
      service_interest: 'One-Time Lawn',
      estimate_data: estData,
    }, { serviceMode: 'one_time' });
    expect(profile.services).toHaveLength(2);
    expect(profile.services.map((s) => s.label)).toEqual(['One-Time Lawn Weed Control Service', 'One-Time Lawn Pest Control Service']);
    expect(profile.services.map((s) => s.catalogServiceKey)).toEqual(['lawn_weed_one_time', 'lawn_pest_knockdown']);

    const link = await catalogLinkForProfile(conn, profile);
    expect(link?.service_key).toBe('lawn_weed_one_time');

    const primaryRecovered = recoveredCatalogKey(estData, mapped.oneTime.items[0]);
    expect(primaryRecovered).toBe('lawn_weed_one_time');
    expect(bookingServiceFor(mapped.oneTime.items[0].name, primaryRecovered)).toEqual({
      id: 'lawn_weed_one_time',
      label: 'One-Time Lawn Weed Control Service',
    });

    const kdOnlySvc = bookingServiceFor('Lawn Pest Knockdown Service', recoveredCatalogKey(estData, mapped.oneTime.items[1]));
    expect(kdOnlySvc).toEqual({
      id: 'lawn_pest_knockdown',
      label: 'One-Time Lawn Pest Control Service',
    });
  });

  test('stale engineResult with old pest treatmentType does not poison a newer repriced result weed row', async () => {
    const conn = makeCatalogDb();
    const repricedWithInputs = {
      id: 'est-repriced-weed-inputs',
      service_interest: 'One-Time Lawn',
      pricing_authority: 'SERVER',
      estimate_data: {
        pricingAuthorityAtLock: 'SERVER',
        inputs: { svcOnetimeLawn: true, otLawnType: 'WEED' },
        engineResult: { lineItems: [{ service: 'one_time_lawn', treatmentType: 'pest', price: 372 }] },
        result: { oneTime: { items: [{ service: 'one_time_lawn', name: 'One-Time Lawn', price: 310 }], total: 310 } },
      },
    };
    const p1 = resolveEstimateSlotProfile(repricedWithInputs, { serviceMode: 'one_time' });
    expect((await catalogLinkForProfile(conn, p1))?.service_key).toBe('lawn_weed_one_time');

    const repricedWithoutInputs = {
      id: 'est-repriced-weed-no-inputs',
      service_interest: 'One-Time Lawn',
      pricing_authority: 'SERVER',
      estimate_data: {
        pricingAuthorityAtLock: 'SERVER',
        engineResult: { lineItems: [{ service: 'one_time_lawn', treatmentType: 'pest', price: 372 }] },
        result: { oneTime: { items: [{ service: 'one_time_lawn', name: 'One-Time Lawn', price: 310 }], total: 310 } },
      },
    };
    const p2 = resolveEstimateSlotProfile(repricedWithoutInputs, { serviceMode: 'one_time' });
    expect((await catalogLinkForProfile(conn, p2))?.service_key).toBe('lawn_care_one_time');
  });

  test('legacy public-quote compact rows (no treatmentType on lineItems) recover pest treatmentType from frozen engineInput', async () => {
    const conn = makeCatalogDb();
    const legacyCompactPest = {
      id: 'est-public-quote-legacy-pest',
      service_interest: 'One-Time Lawn',
      estimate_data: {
        engineInput: { services: { oneTimeLawn: { treatmentType: 'pest', track: 'st_augustine' } } },
        engineResult: {
          lineItems: [{ service: 'one_time_lawn', name: 'One-Time Lawn', price: 245, catalogServiceKey: null }],
        },
      },
    };
    const p1 = resolveEstimateSlotProfile(legacyCompactPest, { serviceMode: 'one_time' });
    expect(p1.services[0].treatmentType).toBe('pest');
    expect((await catalogLinkForProfile(conn, p1))?.service_key).toBe('lawn_pest_knockdown');

    const legacyCompactKnockdown = {
      id: 'est-public-quote-legacy-kd',
      service_interest: 'Lawn Pest',
      estimate_data: {
        engineInput: { services: { lawnPestControl: { track: 'st_augustine' } } },
        engineResult: {
          lineItems: [{ service: 'one_time_lawn', name: 'One-Time Lawn', price: 245, catalogServiceKey: null }],
        },
      },
    };
    const p2 = resolveEstimateSlotProfile(legacyCompactKnockdown, { serviceMode: 'one_time' });
    expect(p2.services[0].treatmentType).toBe('pest');
    expect((await catalogLinkForProfile(conn, p2))?.service_key).toBe('lawn_pest_knockdown');
  });

  test('show_one_time_option recurring lawn toggle resolves lawn_care_one_time without setting engineKey and keeps a coexisting knockdown line', async () => {
    const conn = makeCatalogDb();
    const recurringLawnEng = generateEstimate({
      ...RESIDENTIAL_HOME,
      services: { lawn: { track: 'st_augustine', tier: 'enhanced' } },
    });
    const recurringLawnResult = mapV1ToLegacyShape(recurringLawnEng);
    // Pure recurring lawn toggle (no oneTime breakdown rows) -> synthetic lawn_care_one_time primary.
    const pureToggle = {
      id: 'est-recurring-lawn-ot-pure',
      show_one_time_option: true,
      service_interest: 'Lawn Care',
      estimate_data: { engineResult: recurringLawnEng, result: recurringLawnResult },
    };
    const pureProfile = resolveEstimateSlotProfile(pureToggle, { serviceMode: 'one_time' });
    expect(pureProfile.services).toHaveLength(1);
    expect(pureProfile.services[0].service).toBe('lawn_care');
    expect(pureProfile.services[0].engineKey).toBeNull();
    expect(pureProfile.services[0].catalogServiceKey).toBe('lawn_care_one_time');
    expect((await catalogLinkForProfile(conn, pureProfile))?.service_key).toBe('lawn_care_one_time');

    // Recurring lawn toggle with both a non-knockdown one_time_lawn choice row and a coexisting
    // pest treatment row keeps synthetic lawn_care_one_time + the knockdown row (skips duplicate choice).
    const estimate = {
      id: 'est-recurring-lawn-ot-toggle',
      show_one_time_option: true,
      service_interest: 'Lawn Care',
      estimate_data: {
        engineResult: recurringLawnEng,
        result: {
          ...recurringLawnResult,
          oneTime: {
            items: [
              { service: 'one_time_lawn', name: 'One-Time Lawn Care', price: 215, catalogServiceKey: 'lawn_care_one_time' },
              { service: 'one_time_lawn', name: 'One-Time Lawn (Turf Insect)', price: 258, treatmentType: 'pest', catalogServiceKey: 'lawn_pest_knockdown' },
            ],
            total: 473,
          },
        },
      },
    };
    const profile = resolveEstimateSlotProfile(estimate, { serviceMode: 'one_time' });
    expect(profile.services[0].service).toBe('lawn_care');
    expect(profile.services[0].engineKey).toBeNull();
    expect(profile.services[0].catalogServiceKey).toBe('lawn_care_one_time');
    expect(profile.services.map((s) => s.catalogServiceKey)).toEqual(['lawn_care_one_time', 'lawn_pest_knockdown']);

    const link = await catalogLinkForProfile(conn, profile);
    expect(link?.service_key).toBe('lawn_care_one_time');
  });

  test('legacy pest estimates recover lawn_pest_knockdown in recoveredCatalogKey / bookingServiceFor too (accept & retry links)', () => {
    const legacyAdminPestData = {
      inputs: { svcOnetimeLawn: true, otLawnType: 'PEST' },
      result: { oneTime: { items: [{ service: 'one_time_lawn', name: 'One-Time Lawn', price: 372 }], total: 372 } },
    };
    const adminKey = recoveredCatalogKey(legacyAdminPestData, legacyAdminPestData.result.oneTime.items[0]);
    expect(adminKey).toBe('lawn_pest_knockdown');
    expect(bookingServiceFor('One-Time Lawn', adminKey)).toEqual({
      id: 'lawn_pest_knockdown',
      label: 'One-Time Lawn Pest Control Service',
    });

    const legacyPublicPestData = {
      engineInput: { services: { oneTimeLawn: { treatmentType: 'pest', track: 'st_augustine' } } },
      engineResult: { lineItems: [{ service: 'one_time_lawn', name: 'One-Time Lawn', price: 245, catalogServiceKey: null }] },
    };
    const publicKey = recoveredCatalogKey(legacyPublicPestData, legacyPublicPestData.engineResult.lineItems[0]);
    expect(publicKey).toBe('lawn_pest_knockdown');
    expect(bookingServiceFor('One-Time Lawn', publicKey)).toEqual({
      id: 'lawn_pest_knockdown',
      label: 'One-Time Lawn Pest Control Service',
    });

    const repricedWeedWithStaleEngine = {
      pricingAuthorityAtLock: 'SERVER',
      inputs: { svcOnetimeLawn: true, otLawnType: 'WEED' },
      engineResult: { lineItems: [{ service: 'one_time_lawn', catalogServiceKey: 'lawn_pest_knockdown', treatmentType: 'pest', price: 372 }] },
      result: { oneTime: { items: [{ service: 'one_time_lawn', name: 'One-Time Lawn', price: 310 }], total: 310 } },
    };
    const repricedKey = recoveredCatalogKey(repricedWeedWithStaleEngine, repricedWeedWithStaleEngine.result.oneTime.items[0]);
    expect(repricedKey).toBe('lawn_weed_one_time');
    expect(bookingServiceFor('One-Time Lawn', repricedKey)).toEqual({
      id: 'lawn_weed_one_time',
      label: 'One-Time Lawn Weed Control Service',
    });
  });

  test('show_one_time_option with knockdown as the ONLY priced lawn service keeps a single lawn_pest_knockdown primary (no phantom lawn_care_one_time)', async () => {
    const conn = makeCatalogDb();
    const knockdownOnlyWithToggle = {
      id: 'est-kd-only-toggle',
      show_one_time_option: true,
      service_interest: 'Lawn Pest',
      estimate_data: {
        result: {
          oneTime: {
            items: [{
              service: 'one_time_lawn',
              name: 'Lawn Pest Knockdown Service',
              price: 258,
              catalogServiceKey: 'lawn_pest_knockdown',
              treatmentType: 'pest',
            }],
            total: 258,
          },
        },
      },
    };
    const profile = resolveEstimateSlotProfile(knockdownOnlyWithToggle, { serviceMode: 'one_time' });
    expect(profile.services).toHaveLength(1);
    expect(profile.services[0].label).toBe('One-Time Lawn Pest Control Service');
    expect(profile.services[0].catalogServiceKey).toBe('lawn_pest_knockdown');

    const link = await catalogLinkForProfile(conn, profile);
    expect(link?.service_key).toBe('lawn_pest_knockdown');
  });

  test('recurring pest + lawnPestControl matches recurring pest + oneTimeLawn(pest) accepted one-time total (zero pricing drift vs main)', () => {
    const pestPlusKdEng = generateEstimate({
      ...RESIDENTIAL_HOME,
      services: {
        pest: {},
        lawnPestControl: { track: 'st_augustine' },
      },
    });
    const pestPlusOtPestEng = generateEstimate({
      ...RESIDENTIAL_HOME,
      services: {
        pest: {},
        oneTimeLawn: { treatmentType: 'pest', track: 'st_augustine', tier: 'enhanced' },
      },
    });
    const kdData = { engineResult: pestPlusKdEng, result: mapV1ToLegacyShape(pestPlusKdEng) };
    const otPestData = { engineResult: pestPlusOtPestEng, result: mapV1ToLegacyShape(pestPlusOtPestEng) };
    expect(serviceCategoryForOneTimeChoice(kdData)).toBe(serviceCategoryForOneTimeChoice(otPestData));

    const kdTotal = resolveAcceptOneTimeTotal({
      show_one_time_option: true,
      onetime_total: kdData.result.oneTime.total,
      estimate_data: kdData,
    });
    const otPestTotal = resolveAcceptOneTimeTotal({
      show_one_time_option: true,
      onetime_total: otPestData.result.oneTime.total,
      estimate_data: otPestData,
    });
    expect(kdTotal).toBe(otPestTotal);
    expect(kdTotal).toBeGreaterThan(0);

    // When a raw knockdown row classifies under pest_control beside a recurring pest choice,
    // the slot profile must match the accepted pest-only choice (do NOT schedule excluded knockdown).
    const rawPestPlusKdData = {
      engineResult: pestPlusKdEng,
      result: {
        ...mapV1ToLegacyShape(pestPlusKdEng),
        oneTime: {
          items: [{ service: 'one_time_lawn', name: 'Lawn Pest Knockdown Service', price: 143, catalogServiceKey: 'lawn_pest_knockdown' }],
          total: 143,
        },
      },
    };
    const toggleProfile = resolveEstimateSlotProfile(
      { id: 'est-pest-plus-kd-toggle', show_one_time_option: true, service_interest: 'Pest Control', estimate_data: rawPestPlusKdData },
      { serviceMode: 'one_time' },
    );
    expect(toggleProfile.services).toHaveLength(1);
    expect(toggleProfile.services[0].service).toBe('pest_control');
    expect(toggleProfile.services[0].engineKey).toBe('one_time_pest');
  });

  test('legacy server-repriced mapped knockdown draft with engineInputs (no admin inputs) recovers lawn_pest_knockdown', async () => {
    const conn = makeCatalogDb();
    const mappedReplayDraft = {
      id: 'est-mapped-replay-kd',
      service_interest: 'One-Time Lawn',
      pricing_authority: 'SERVER',
      estimate_data: {
        pricingAuthorityAtLock: 'SERVER',
        engineInputs: { services: { lawnPestControl: { track: 'st_augustine' } } },
        result: { oneTime: { items: [{ service: 'one_time_lawn', name: 'One-Time Lawn', price: 245 }], total: 245 } },
      },
    };
    const profile = resolveEstimateSlotProfile(mappedReplayDraft, { serviceMode: 'one_time' });
    expect(profile.services[0].treatmentType).toBe('pest');
    expect((await catalogLinkForProfile(conn, profile))?.service_key).toBe('lawn_pest_knockdown');
    expect(recoveredCatalogKey(mappedReplayDraft.estimate_data, mappedReplayDraft.estimate_data.result.oneTime.items[0]))
      .toBe('lawn_pest_knockdown');
  });

  test('legacy discounted knockdown with show_one_time_option preserves net quoted total ($170, not $200)', () => {
    const discountedKdData = {
      result: {
        oneTime: {
          items: [
            { service: 'one_time_lawn', name: 'Lawn Pest Knockdown Service', price: 200 },
            { service: 'manual_discount', name: 'Discount', price: -30 },
          ],
          total: 170,
        },
      },
    };
    const est = { show_one_time_option: true, onetime_total: 170, estimate_data: discountedKdData };
    expect(oneTimeChoiceAmountForEstimate(est, discountedKdData)).toBeNull();
    expect(resolveAcceptOneTimeTotal(est)).toBe(170);
  });

  test('recurring lawn plan + lawnPestControl (actual mapped engine output) with show_one_time_option links lawn_pest_knockdown cleanly', async () => {
    const conn = makeCatalogDb();
    const recurringLawnPlusKdEng = generateEstimate({
      ...RESIDENTIAL_HOME,
      services: {
        lawn: { track: 'st_augustine', tier: 'enhanced' },
        lawnPestControl: { track: 'st_augustine' },
      },
    });
    const est = {
      id: 'est-recurring-lawn-kd-only-toggle',
      show_one_time_option: true,
      service_interest: 'Lawn Care',
      estimate_data: {
        engineResult: recurringLawnPlusKdEng,
        result: mapV1ToLegacyShape(recurringLawnPlusKdEng),
      },
    };
    const profile = resolveEstimateSlotProfile(est, { serviceMode: 'one_time' });
    expect(profile.services).toHaveLength(1);
    expect(profile.services[0].catalogServiceKey).toBe('lawn_pest_knockdown');
    expect((await catalogLinkForProfile(conn, profile))?.service_key).toBe('lawn_pest_knockdown');

    // Same contract when a raw public-quote shape carries "Lawn Pest Knockdown Service" (bundle primary).
    const rawEst = {
      id: 'est-recurring-lawn-raw-kd-toggle',
      show_one_time_option: true,
      service_interest: 'Lawn Care',
      estimate_data: { engineResult: recurringLawnPlusKdEng },
    };
    const rawProfile = resolveEstimateSlotProfile(rawEst, { serviceMode: 'one_time' });
    expect(rawProfile.services).toHaveLength(1);
    expect(rawProfile.services[0].catalogServiceKey).toBe('lawn_pest_knockdown');
    expect((await catalogLinkForProfile(conn, rawProfile))?.service_key).toBe('lawn_pest_knockdown');
  });

  test('commercial one_time_lawn with show_one_time_option keeps commercial guard on synthetic primary and never stamps residential catalog row', async () => {
    const conn = makeCatalogDb();
    const commercialToggle = {
      id: 'est-commercial-lawn-toggle',
      show_one_time_option: true,
      service_interest: 'One-Time Lawn',
      estimate_data: {
        result: {
          oneTime: {
            items: [{
              service: 'one_time_lawn',
              name: 'One-Time Lawn',
              price: 450,
              catalogServiceKey: 'lawn_care_one_time',
              isCommercial: true,
            }],
            total: 450,
          },
        },
      },
    };
    const profile = resolveEstimateSlotProfile(commercialToggle, { serviceMode: 'one_time' });
    expect(profile.services[0].commercial).toBe(true);
    expect(profile.services[0].catalogServiceKey).toBeNull();
    expect(await catalogLinkForProfile(conn, profile)).toBeNull();
  });

  test('keyed one-time row and unkeyed results.oneTime mirror deduplicate without doubling the accepted one-time total', () => {
    const mirroredRoachData = {
      result: {
        oneTime: {
          items: [{ service: 'pest_initial_roach', name: 'Cockroach Treatment Service', price: 200, catalogServiceKey: 'cockroach_control' }],
          total: 200,
        },
        results: {
          oneTime: {
            items: [{ service: 'pest_initial_roach', name: 'Cockroach Treatment Service', price: 200 }],
            total: 200,
          },
        },
      },
    };
    const { normalizeOneTimeBreakdown } = require('../routes/estimate-public');
    const breakdown = normalizeOneTimeBreakdown(mirroredRoachData);
    expect(breakdown.items.filter((i) => i.service === 'pest_initial_roach')).toHaveLength(1);
    expect(breakdown.total).toBe(200);
  });

  test('legacy pre-change mapped weed + knockdown estimate preserves both paid rows and recovers identities from engineInputs', async () => {
    const conn = makeCatalogDb();
    const legacyMixedMapped = {
      id: 'est-legacy-mixed-mapped',
      service_interest: 'One-Time Lawn',
      estimate_data: {
        engineInputs: {
          services: {
            oneTimeLawn: { treatmentType: 'weed', track: 'st_augustine' },
            lawnPestControl: { track: 'st_augustine' },
          },
        },
        result: {
          oneTime: {
            items: [
              { service: 'one_time_lawn', name: 'One-Time Lawn', price: 215 },
              { service: 'one_time_lawn', name: 'One-Time Lawn', price: 258 },
            ],
            total: 473,
          },
        },
      },
    };
    const profile = resolveEstimateSlotProfile(legacyMixedMapped, { serviceMode: 'one_time' });
    expect(profile.services).toHaveLength(2);
    expect(profile.services[0].treatmentType).toBe('weed');
    expect(profile.services[1].treatmentType).toBe('pest');
    expect(profile.services[1].label).toBe('One-Time Lawn Pest Control Service');
    expect((await catalogLinkForProfile(conn, profile))?.service_key).toBe('lawn_weed_one_time');

    // Even without engineInputs, two distinct unkeyed one_time_lawn rows are never collapsed into one.
    const legacyMixedNoInputs = {
      id: 'est-legacy-mixed-no-inputs',
      service_interest: 'One-Time Lawn',
      estimate_data: {
        result: {
          oneTime: {
            items: [
              { service: 'one_time_lawn', name: 'One-Time Lawn', price: 215 },
              { service: 'one_time_lawn', name: 'One-Time Lawn', price: 258 },
            ],
            total: 473,
          },
        },
      },
    };
    const noInputsProfile = resolveEstimateSlotProfile(legacyMixedNoInputs, { serviceMode: 'one_time' });
    expect(noInputsProfile.services).toHaveLength(2);
  });

  test('mapped recurring pest + lawnPestControl with WaveGuard setup fee skips unkeyed bundle primary and links lawn_pest_knockdown', async () => {
    const conn = makeCatalogDb();
    const pestPlusKdEng = generateEstimate({
      ...RESIDENTIAL_HOME,
      services: {
        pest: {},
        lawnPestControl: { track: 'st_augustine' },
      },
    });
    const est = {
      id: 'est-pest-kd-waveguard-setup',
      show_one_time_option: true,
      service_interest: 'Pest + Lawn Pest',
      estimate_data: {
        engineResult: pestPlusKdEng,
        result: mapV1ToLegacyShape(pestPlusKdEng),
      },
    };
    const profile = resolveEstimateSlotProfile(est, { serviceMode: 'one_time' });
    expect(profile.services).toHaveLength(1);
    expect(profile.services[0].catalogServiceKey).toBe('lawn_pest_knockdown');
    expect((await catalogLinkForProfile(conn, profile))?.service_key).toBe('lawn_pest_knockdown');
  });

  test('authored commercial proposal with generic one_time_lawn row (no row-level isCommercial) never stamps a residential catalog row', async () => {
    const conn = makeCatalogDb();
    const commercialProposal = {
      id: 'est-commercial-proposal-lawn',
      service_interest: 'One-Time Lawn',
      estimate_data: {
        proposal: { enabled: true },
        result: {
          oneTime: {
            items: [{
              service: 'one_time_lawn',
              name: 'One-Time Lawn',
              price: 450,
              catalogServiceKey: 'lawn_care_one_time',
            }],
            total: 450,
          },
        },
      },
    };
    const profile = resolveEstimateSlotProfile(commercialProposal, { serviceMode: 'one_time' });
    expect(profile.services[0].commercial).toBe(true);
    expect(await catalogLinkForProfile(conn, profile)).toBeNull();
  });
});
