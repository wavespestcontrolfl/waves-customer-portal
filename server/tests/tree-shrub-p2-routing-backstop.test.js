/**
 * T&S audit 2026-07-18 P2 wave — routing, retired-cadence backstop, and
 * catalog-key linkage pins.
 *
 * 1. Service-line routing: "Tree & Shrub Fertilization" completed as a LAWN
 *    record (fertil/weed tokens outranked tree tokens) and "Ornamental …"
 *    routed to PEST — both skipped the typed T&S flow entirely. Tree/shrub
 *    tokens now win unless a real lawn-surface token is present. Palm
 *    precedence is untouched (owner ruling: palm stays its own line).
 * 2. Accept backstop: the retired 9-visit Enhanced / 12-visit Premium tiers
 *    must not be bookable from a stale estimate (lawn got this backstop;
 *    T&S had none).
 * 3. remainingUnitCatalogKey: restamped T&S rows pass their catalog key
 *    through so converted rows link service_id.
 */

const { detectServiceLine } = require('../services/service-report/service-line-configs');
const { detectServiceCategory } = require('../utils/service-normalizer');
const {
  recurringTreeShrubRowAtRetiredCadence,
  retiredTreeShrubRequoteNeeded,
  rewriteTreeShrubRecurringServices,
  treeShrubTierCatalogStamp,
} = require('../routes/estimate-public');
const { remainingUnitCatalogKey } = require('../services/estimate-converter');

describe('service-line routing — tree/shrub tokens beat fertil/weed', () => {
  test.each([
    ['Tree & Shrub Fertilization', 'tree_shrub'],
    ['Tree & Shrub Weed & Feed', 'tree_shrub'],
    ['Ornamental Care Program', 'tree_shrub'],
    ['Bi-Monthly Tree & Shrub Care Service', 'tree_shrub'],
    ['Quarterly Tree & Shrub Care Service', 'tree_shrub'],
  ])('%s routes tree_shrub', (name, expected) => {
    expect(detectServiceLine(name)).toBe(expected);
    expect(detectServiceCategory(name)).toBe(expected);
  });

  test.each([
    ['Lawn Fertilization', 'lawn'],
    ['Weed Control Service', 'lawn'],
    ['Lawn + Tree & Shrub', 'lawn'], // combined stays lawn-primary (combo profile owns the T&S companion)
    ['Sod Replacement', 'lawn'],
    ['Lawn Care Visit', 'lawn'],
  ])('%s stays lawn', (name, expected) => {
    expect(detectServiceLine(name)).toBe(expected);
    expect(detectServiceCategory(name)).toBe(expected);
  });

  test('palm precedence untouched (owner ruling: palm_treatment stays its own line)', () => {
    expect(detectServiceLine('Palm Injection Service')).toBe('palm');
    expect(detectServiceLine('Palm Tree Nutritional Treatment Service')).toBe('palm');
    expect(detectServiceLine('Palmetto Bug Treatment')).toBe('pest');
  });

  test('mosquito/termite names carrying tree tokens keep their own lines', () => {
    expect(detectServiceLine('Mosquito Barrier')).toBe('mosquito');
    expect(detectServiceCategory('Tree Line Mosquito Treatment')).toBe('mosquito');
    expect(detectServiceCategory('Termite Bait Station Check')).toBe('termite');
  });
});

describe('recurringTreeShrubRowAtRetiredCadence — premium, enhanced and light backstop (light retired 2026-09-24, 9x 2026-12-24)', () => {
  const estData = (svc) => ({ recurring: { services: [svc] } });

  test('restamped Enhanced selection (tree_shrub_6week key) is retired', () => {
    expect(recurringTreeShrubRowAtRetiredCadence(estData({
      name: 'Every 6 Weeks Tree & Shrub Care Service', serviceKey: 'tree_shrub_6week', visitsPerYear: 9,
    }))).toBe(true);
  });

  test('9-visit and 12-visit rows are retired', () => {
    expect(recurringTreeShrubRowAtRetiredCadence(estData({ name: 'Tree & Shrub Enhanced', visitsPerYear: 9 }))).toBe(true);
    expect(recurringTreeShrubRowAtRetiredCadence(estData({ name: 'Tree & Shrub Premium', visitsPerYear: 12 }))).toBe(true);
  });

  test('6-week and 12-visit wording without a visit count is retired', () => {
    expect(recurringTreeShrubRowAtRetiredCadence(estData({ name: 'Every 6 Weeks Tree & Shrub Care Service' }))).toBe(true);
    expect(recurringTreeShrubRowAtRetiredCadence(estData({ name: 'Tree & Shrub Premium (12 visits)' }))).toBe(true);
  });

  test('current 6x Standard rows pass; 4x Light rows are retired (owner directive 2026-09-24)', () => {
    expect(recurringTreeShrubRowAtRetiredCadence(estData({
      name: 'Bi-Monthly Tree & Shrub Care Service', serviceKey: 'tree_shrub_program', visitsPerYear: 6,
    }))).toBe(false);
    expect(recurringTreeShrubRowAtRetiredCadence(estData({
      name: 'Quarterly Tree & Shrub Care Service', serviceKey: 'tree_shrub_quarterly', visitsPerYear: 4,
    }))).toBe(true);
  });

  test('legacy cadence-less T&S rows and non-T&S rows pass (converter defaults them to the current program)', () => {
    expect(recurringTreeShrubRowAtRetiredCadence(estData({ name: 'Tree & Shrub Care' }))).toBe(false);
    expect(recurringTreeShrubRowAtRetiredCadence(estData({ name: 'Quarterly Pest Control', visitsPerYear: 4 }))).toBe(false);
    expect(recurringTreeShrubRowAtRetiredCadence(estData({ name: 'Palm Injection Service', visitsPerYear: 2 }))).toBe(false);
    expect(recurringTreeShrubRowAtRetiredCadence(null)).toBe(false);
  });

  test('explicit cadence FIELDS are checked — a crafted monthly/custom row cannot slip through (codex P2 r1)', () => {
    // frequency/frequencyKey/recurringPattern are the FIRST fields the
    // converter reads; a count-less, text-less row could encode the retired
    // 12x Premium cadence there.
    expect(recurringTreeShrubRowAtRetiredCadence(estData({ name: 'Tree & Shrub Care', frequency: 'monthly' }))).toBe(true);
    expect(recurringTreeShrubRowAtRetiredCadence(estData({ name: 'Tree & Shrub Care', recurringPattern: 'custom' }))).toBe(true);
    expect(recurringTreeShrubRowAtRetiredCadence(estData({ name: 'Tree & Shrub Care', frequencyKey: 'semiannual' }))).toBe(true);
    // The live 6x tier's field cadence still passes; 'quarterly' (4x Light,
    // retired 2026-09-24) no longer does.
    expect(recurringTreeShrubRowAtRetiredCadence(estData({ name: 'Bi-Monthly Tree & Shrub Care Service', frequency: 'bi_monthly', visitsPerYear: 6 }))).toBe(false);
    expect(recurringTreeShrubRowAtRetiredCadence(estData({ name: 'Quarterly Tree & Shrub Care Service', frequency: 'quarterly', visitsPerYear: 4 }))).toBe(true);
  });

  test('every converter visit-count alias is checked (codex P2 r2); 4-visit aliases are retired 2026-09-24, 9-visit 2026-12-24', () => {
    expect(recurringTreeShrubRowAtRetiredCadence(estData({ name: 'Tree & Shrub Care', appsPerYear: 9 }))).toBe(true);
    expect(recurringTreeShrubRowAtRetiredCadence(estData({ name: 'Tree & Shrub Care', apps: 12 }))).toBe(true);
    expect(recurringTreeShrubRowAtRetiredCadence(estData({ name: 'Tree & Shrub Care', treatmentsPerYear: 9 }))).toBe(true);
    expect(recurringTreeShrubRowAtRetiredCadence(estData({ name: 'Tree & Shrub Care', appsPerYear: 4 }))).toBe(true);
    expect(recurringTreeShrubRowAtRetiredCadence(estData({ name: 'Tree & Shrub Care', apps: 6 }))).toBe(false);
  });

  test('off-count visit-count aliases (7/8/10/11) are retired even though the converter\'s generic bucketing would call them "bimonthly" (codex P1 r3 regression)', () => {
    // explicitServiceCadence's own visits fallback
    // (RecurringAppointmentSeeder.patternFromVisitsPerYear) buckets ANY
    // count in [6,11] as 'bimonthly' — only 6 is a sold T&S program,
    // so 7 to 11 must stay retired across every alias spelling, not just
    // `visitsPerYear`.
    expect(recurringTreeShrubRowAtRetiredCadence(estData({ name: 'Tree & Shrub Care', visitsPerYear: 7 }))).toBe(true);
    expect(recurringTreeShrubRowAtRetiredCadence(estData({ name: 'Tree & Shrub Care', visitsPerYear: 8 }))).toBe(true);
    expect(recurringTreeShrubRowAtRetiredCadence(estData({ name: 'Tree & Shrub Care', visitsPerYear: 10 }))).toBe(true);
    expect(recurringTreeShrubRowAtRetiredCadence(estData({ name: 'Tree & Shrub Care', visitsPerYear: 11 }))).toBe(true);
    expect(recurringTreeShrubRowAtRetiredCadence(estData({ name: 'Tree & Shrub Care', appsPerYear: 8 }))).toBe(true);
    expect(recurringTreeShrubRowAtRetiredCadence(estData({ name: 'Tree & Shrub Care', apps: 10 }))).toBe(true);
    expect(recurringTreeShrubRowAtRetiredCadence(estData({ name: 'Tree & Shrub Care', treatmentsPerYear: 11 }))).toBe(true);
    expect(recurringTreeShrubRowAtRetiredCadence(estData({ name: 'Tree & Shrub Care', v: 7 }))).toBe(true);
    // Only the exact live count (6) passes; 9 is retired in every alias spelling.
    expect(recurringTreeShrubRowAtRetiredCadence(estData({ name: 'Tree & Shrub Care', visitsPerYear: 6 }))).toBe(false);
    expect(recurringTreeShrubRowAtRetiredCadence(estData({ name: 'Tree & Shrub Care', visitsPerYear: 9 }))).toBe(true);
    expect(recurringTreeShrubRowAtRetiredCadence(estData({ name: 'Tree & Shrub Care', v: 9 }))).toBe(true);
  });

  test('a legacy abbreviated label with NO numeric alias still resolves through the converter\'s text reader (codex P0 r2, reconfirmed r3)', () => {
    // "4x applications/yr" has no whitespace directly before "applications"
    // (the "x" sits in the way), so the manual regex here used to miss it;
    // normalizeRecurringPattern matches the bare "4x" substring anywhere in
    // the text and maps it to 'quarterly'. No visit-count alias is present
    // on this row, so the r3 exact-count guard must not intercept it —
    // it has to fall through to the converter's cadence reader.
    expect(recurringTreeShrubRowAtRetiredCadence(estData({ name: 'Tree & Shrub Care — 4x applications/yr' }))).toBe(true);
    expect(recurringTreeShrubRowAtRetiredCadence(estData({ name: 'Tree & Shrub Care — 6x applications/yr' }))).toBe(false);
    expect(recurringTreeShrubRowAtRetiredCadence(estData({ name: 'Tree & Shrub Care — 9x applications/yr' }))).toBe(true);
  });

  test('the retired catalog key alone proves the retired cadence, even with a generic name and no cadence/count fields (codex P0 pre-push)', () => {
    // A row shaped { serviceKey: 'tree_shrub_quarterly', name: 'Tree & Shrub
    // Care' } used to pass this backstop: the final check only searched
    // name/label/displayName text, never service/serviceKey/service_key —
    // so a row whose ONLY retired-identity signal is its catalog key slipped
    // through. The converter's remainingUnitCatalogKey preserves that exact
    // key verbatim, so the accepted row could still link to the retired
    // quarterly catalog service. Mirrors the lawn backstop's keyText check
    // (lawn_care_recurring) exactly.
    expect(recurringTreeShrubRowAtRetiredCadence(estData({
      serviceKey: 'tree_shrub_quarterly', name: 'Tree & Shrub Care',
    }))).toBe(true);
    expect(recurringTreeShrubRowAtRetiredCadence(estData({
      service_key: 'tree_shrub_quarterly', name: 'Tree & Shrub Care',
    }))).toBe(true);
    expect(recurringTreeShrubRowAtRetiredCadence(estData({
      service: 'tree_shrub_quarterly', name: 'Tree & Shrub Care',
    }))).toBe(true);
    // The live catalog key stays unaffected; the 9-visit key is retired too.
    expect(recurringTreeShrubRowAtRetiredCadence(estData({
      serviceKey: 'tree_shrub_program', name: 'Tree & Shrub Care',
    }))).toBe(false);
    expect(recurringTreeShrubRowAtRetiredCadence(estData({
      serviceKey: 'tree_shrub_6week', name: 'Tree & Shrub Care',
    }))).toBe(true);
  });
});

describe('retiredTreeShrubRequoteNeeded — shared quote gate (deposit mirror contract, codex P1 r4)', () => {
  // /data (canAccept), /deposit-intent, and /recurring-card-intent read the
  // shared quote requirement — the retired condition must live there, not
  // only in the accept-time 409, or a stale estimate collects a deposit the
  // accept then rejects.
  test('an enhanced-only ladder needs a new quote (9x retired 2026-12-24)', () => {
    expect(retiredTreeShrubRequoteNeeded({
      results: { ts: [{ key: 'enhanced', ann: 900 }] },
      recurring: { services: [{ name: 'Every 6 Weeks Tree & Shrub Care Service' }] },
    })).toBe(true);
  });

  test('a selectable current tier keeps self-serve accept, unless 9 visits was the plan sold', () => {
    const ts = [{ key: 'light' }, { key: 'standard' }, { key: 'enhanced' }];
    const gate = (name) => retiredTreeShrubRequoteNeeded({ results: { ts }, recurring: { services: [{ name }] } });
    expect(gate('Bi-Monthly Tree & Shrub Care Service')).toBe(false);
    expect(gate('Every 6 Weeks Tree & Shrub Care Service')).toBe(true);
  });

  test('a Premium-only (12x) ladder requotes too (codex P1 r5)', () => {
    expect(retiredTreeShrubRequoteNeeded({
      results: { ts: [{ key: 'premium', ann: 1100 }] },
      recurring: { services: [{ name: 'Tree & Shrub Care' }] },
    })).toBe(true);
    expect(retiredTreeShrubRequoteNeeded({
      results: { ts: [{ name: '12x Premium Tree & Shrub' }] },
      recurring: { services: [{ name: 'Tree & Shrub Care' }] },
    })).toBe(true);
  });

  test('a Light-only (4x/quarterly) ladder requotes too (owner directive 2026-09-24)', () => {
    expect(retiredTreeShrubRequoteNeeded({
      results: { ts: [{ key: 'light', ann: 300 }] },
      recurring: { services: [{ name: 'Quarterly Tree & Shrub Care Service' }] },
    })).toBe(true);
  });

  test('no tier rows: explicit retired-cadence row requotes; cadence-less and non-T&S stay self-serve', () => {
    expect(retiredTreeShrubRequoteNeeded({
      recurring: { services: [{ name: 'Tree & Shrub Care', frequency: 'monthly' }] },
    })).toBe(true);
    expect(retiredTreeShrubRequoteNeeded({
      recurring: { services: [{ name: 'Tree & Shrub Care' }] },
    })).toBe(false);
    expect(retiredTreeShrubRequoteNeeded({
      recurring: { services: [{ name: 'Quarterly Pest Control' }] },
    })).toBe(false);
    expect(retiredTreeShrubRequoteNeeded(null)).toBe(false);
  });
});

describe('treeShrubTierCatalogStamp — adopted reservation rows get the tier catalog identity', () => {
  const CATALOG_ID = 'cat-uuid-1';
  const fakeTrx = (table) => ({
    where: () => ({
      first: async () => (table === 'services' ? { id: CATALOG_ID, name: 'Quarterly Tree & Shrub Care Service' } : null),
    }),
  });
  const lightTierCard = { serviceCategory: 'tree_shrub', key: 'light', visitsPerYear: 4, billingFrequencyKey: 'monthly' };

  test('non-T&S rows are never stamped (split bundle: the adopted slot can be the pest visit)', async () => {
    expect(await treeShrubTierCatalogStamp(fakeTrx, {
      selectedFrequency: lightTierCard,
      rowServiceType: 'Quarterly Pest Control',
    })).toBeNull();
  });

  test('directly-selected T&S tier card stamps name + service_id', async () => {
    const stamp = await treeShrubTierCatalogStamp(fakeTrx, {
      selectedFrequency: lightTierCard,
      rowServiceType: 'Tree & Shrub',
    });
    expect(stamp.service_type).toBe('Quarterly Tree & Shrub Care Service');
    expect(stamp.service_id).toBe(CATALOG_ID);
  });

  test('split bundle: tier chosen via serviceCadences rides the accepted estimate data (codex P2 r5)', async () => {
    // selectedFrequency is the pest card; the restamped T&S recurring row
    // carries the tier's catalog key + name.
    const stamp = await treeShrubTierCatalogStamp(fakeTrx, {
      selectedFrequency: { serviceCategory: 'pest_control', key: 'quarterly' },
      estData: {
        recurring: {
          services: [
            { name: 'Quarterly Pest Control', serviceKey: 'pest_control' },
            { name: 'Quarterly Tree & Shrub Care Service', serviceKey: 'tree_shrub_quarterly' },
          ],
        },
      },
      rowServiceType: 'Tree & Shrub',
    });
    expect(stamp.service_type).toBe('Quarterly Tree & Shrub Care Service');
    expect(stamp.service_id).toBe(CATALOG_ID);
  });

  test('a newly available tier cannot exceed a preserved member allowance after gate shutdown', async () => {
    const priorGate = process.env.GATE_SCHEDULING_CAPACITY;
    delete process.env.GATE_SCHEDULING_CAPACITY;
    const forShare = jest.fn().mockReturnThis();
    const query = { forShare, first: jest.fn(async () => ({ id: CATALOG_ID,
      default_duration_minutes: 30,
      scheduling_duration_policy: { version: 1, default_duration_minutes: 90 },
    })) };
    const trx = () => ({ where: () => query });
    const reservation = { reservation_policy_version: 2, estimated_duration_minutes: 120,
      reservation_service_mix: { version: 2, services: ['pest_control', 'tree_shrub'],
        durations: [60, 60], durationMinutes: 120 } };
    try {
      await expect(treeShrubTierCatalogStamp(trx, { selectedFrequency: lightTierCard,
        rowServiceType: 'Tree & Shrub', reservation,
      })).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE', reason: 'service_duration_changed', status: 409 });
      expect(forShare).toHaveBeenCalledTimes(1);
      // A longer deliberate scalar allowance is valid and is not resized.
      expect(await treeShrubTierCatalogStamp(trx, { selectedFrequency: lightTierCard,
        rowServiceType: 'Tree & Shrub', reservation: { reservation_policy_version: 2, estimated_duration_minutes: 120 },
      })).toMatchObject({ service_id: CATALOG_ID });
      expect(reservation.estimated_duration_minutes).toBe(120);
    } finally {
      if (priorGate === undefined) delete process.env.GATE_SCHEDULING_CAPACITY;
      else process.env.GATE_SCHEDULING_CAPACITY = priorGate;
    }
  });

  test('a preserved tier lookup error aborts instead of silently stamping only its name', async () => {
    const query = { forShare: jest.fn().mockReturnThis(), first: jest.fn().mockRejectedValue(new Error('catalog read failed')) };
    const trx = () => ({ where: () => query });
    await expect(treeShrubTierCatalogStamp(trx, { selectedFrequency: lightTierCard,
      rowServiceType: 'Tree & Shrub', reservation: { reservation_policy_version: 2, estimated_duration_minutes: 60 },
    })).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE', reason: 'catalog_unavailable', status: 409 });
  });

  test('no tier selection anywhere returns null (legacy accepts unchanged)', async () => {
    expect(await treeShrubTierCatalogStamp(fakeTrx, {
      selectedFrequency: null,
      estData: { recurring: { services: [{ name: 'Tree & Shrub Care' }] } },
      rowServiceType: 'Tree & Shrub',
    })).toBeNull();
  });
});

describe('rewriteTreeShrubRecurringServices — palm rows are never tier-rewritten', () => {
  const frequency = { key: 'standard', monthly: 51.75, annual: 621, perTreatment: 103.5, visitsPerYear: 6, billingFrequencyKey: 'monthly' };

  test('key-only palm_injection rows survive (underscore defeats \\bpalm\\b — codex P2 r1)', () => {
    const palmRow = { serviceKey: 'palm_injection', mo: 45 };
    const { services, changed } = rewriteTreeShrubRecurringServices([palmRow], frequency);
    expect(services[0]).toBe(palmRow);
    expect(changed).toBe(false);
  });

  test('named palm rows survive; real T&S rows are restamped', () => {
    const palmRow = { name: 'Palm Injection Service', mo: 45 };
    const tsRow = { name: 'Tree & Shrub Care', mo: 40 };
    const { services, changed } = rewriteTreeShrubRecurringServices([palmRow, tsRow], frequency);
    expect(services[0]).toBe(palmRow);
    expect(services[1].serviceKey).toBe('tree_shrub_program');
    expect(services[1].name).toBe('Bi-Monthly Tree & Shrub Care Service');
    expect(changed).toBe(true);
  });

  // codex P0 round 4: a customer re-selecting the current Standard tier on
  // an in-flight estimate whose stored T&S row still carries a stale
  // snake_case visits_per_year: 4 (from some earlier, now-superseded state)
  // must have the restamp clear that alias too — otherwise the retired-
  // cadence gate's own all-alias scan still sees a retired 4x row on data
  // the customer just fixed, and a valid accept 409s.
  test('restamping onto Standard clears a stale snake_case visits_per_year alias (codex P0 r4)', () => {
    const frequency = { key: 'standard', monthly: 51.75, annual: 621, perTreatment: 103.5, visitsPerYear: 6, billingFrequencyKey: 'monthly' };
    const staleRow = { name: 'Tree & Shrub Care', visits_per_year: 4, mo: 40 };

    const { services } = rewriteTreeShrubRecurringServices([staleRow], frequency);
    const restamped = services[0];

    // Every alias the gate reads now agrees with the newly selected tier —
    // the stale snake_case value did not survive the restamp.
    expect(restamped.visits_per_year).toBe(6);
    expect(restamped.visitsPerYear).toBe(6);
    expect(restamped.v).toBe(6);

    expect(recurringTreeShrubRowAtRetiredCadence({
      recurring: { services: [restamped] },
    })).toBe(false);

    // The SAME stale row, left un-restamped (no tier re-selection), must
    // still be caught as retired — this isn't a case where the gate went
    // blind, only one where a genuine restamp now actually clears it.
    expect(recurringTreeShrubRowAtRetiredCadence({
      recurring: { services: [staleRow] },
    })).toBe(true);
  });

  // codex P0 round 5: a valid count must not short-circuit the other
  // retired signals, and the restamp must clear every stale one.
  test('a valid count does not excuse a retired cadence field or catalog key (codex P0 r5)', () => {
    const gate = (svc) => recurringTreeShrubRowAtRetiredCadence({ recurring: { services: [svc] } });
    expect(gate({ name: 'Tree & Shrub Care', serviceKey: 'tree_shrub_quarterly', visitsPerYear: 6 })).toBe(true);
    expect(gate({ name: 'Tree & Shrub Care', frequency: 'quarterly', visitsPerYear: 6 })).toBe(true);
    expect(gate({ name: 'Tree & Shrub Care', recurring_pattern: 'quarterly', visitsPerYear: 9 })).toBe(true);
    // The live 6x row still passes; the 9x row does not.
    expect(gate({ name: 'Bi-Monthly Tree & Shrub Care Service', serviceKey: 'tree_shrub_program', frequency: 'bi_monthly', visitsPerYear: 6 })).toBe(false);
    expect(gate({ name: 'Every 6 Weeks Tree & Shrub Care Service', serviceKey: 'tree_shrub_6week', frequency: 'every_6_weeks', visitsPerYear: 9 })).toBe(true);
  });

  test('an explicit retired tier field is retired even with no cadence wording (codex P0 r10)', () => {
    const gate = (svc) => recurringTreeShrubRowAtRetiredCadence({ recurring: { services: [svc] } });
    expect(gate({ service: 'tree_shrub', name: 'Tree & Shrub Care', tier: 'light' })).toBe(true);
    expect(gate({ service: 'tree_shrub', name: 'Tree & Shrub Care', tierKey: 'Light' })).toBe(true);
    expect(gate({ service: 'tree_shrub', name: 'Tree & Shrub Care', serviceTier: '4x' })).toBe(true);
    expect(gate({ service: 'tree_shrub', name: 'Tree & Shrub Care', selected_tier: 'premium' })).toBe(true);
    // The current tier passes; 9x (enhanced) is retired.
    expect(gate({ service: 'tree_shrub', name: 'Tree & Shrub Care', tier: 'standard', visitsPerYear: 6 })).toBe(false);
    expect(gate({ service: 'tree_shrub', name: 'Tree & Shrub Care', selectedTier: 'enhanced' })).toBe(true);
  });

  test('restamping a fully-stale Light row onto standard clears every retired signal (codex P0 r5)', () => {
    const staleLight = {
      name: 'Quarterly Tree & Shrub Care Service', serviceKey: 'tree_shrub_quarterly', service_key: 'tree_shrub_quarterly',
      frequency: 'quarterly', frequency_key: 'quarterly', recurringPattern: 'quarterly', recurring_pattern: 'quarterly',
      planFrequency: 'quarterly', visitsPerYear: 4, visits: 4, v: 4, mo: 30,
      tier: 'light', tier_key: 'light', selectedTier: 'light', service_tier: 'light',
    };
    expect(recurringTreeShrubRowAtRetiredCadence({ recurring: { services: [staleLight] } })).toBe(true);
    // No visitsPerYear on the selection: the tier's own count must win over the stale 4.
    const { services } = rewriteTreeShrubRecurringServices([staleLight], { key: 'standard' });
    expect(recurringTreeShrubRowAtRetiredCadence({ recurring: { services } })).toBe(false);
    expect(services[0].visitsPerYear).toBe(6);
  });
});

describe('remainingUnitCatalogKey — converted T&S rows link their catalog row', () => {
  test('restamped tier keys pass through', () => {
    expect(remainingUnitCatalogKey({ serviceKey: 'tree_shrub_program' })).toBe('tree_shrub_program');
    expect(remainingUnitCatalogKey({ service_key: 'tree_shrub_quarterly' })).toBe('tree_shrub_quarterly');
    expect(remainingUnitCatalogKey({ serviceKey: 'tree_shrub_6week' })).toBe('tree_shrub_6week');
  });

  test('non-T&S and unknown keys stay name-resolved (no lookup-warn noise)', () => {
    expect(remainingUnitCatalogKey({ serviceKey: 'pest_control' })).toBeNull();
    expect(remainingUnitCatalogKey({ serviceKey: 'lawn_care_bimonthly' })).toBeNull();
    expect(remainingUnitCatalogKey({ serviceKey: 'tree_shrub' })).toBeNull();
    expect(remainingUnitCatalogKey({})).toBeNull();
  });
});
