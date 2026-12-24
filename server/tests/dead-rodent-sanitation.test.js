/**
 * Dead Rodent Removal & Sanitation (owner 2026-12-24): $594 easy reach, $694 attic, custom quote in a wall. One line, one
 * charge, light sanitation only. Synthetic data only.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { RODENT } = require('../services/pricing-engine/constants');
const { generateEstimate, priceDeadAnimalRemoval, priceSanitation } = require('../services/pricing-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { translateV2CallToV1Input } = require('../routes/property-lookup-v2');
const estimatePublic = require('../routes/estimate-public');
const availability = require('../services/estimate-slot-availability');
const { evaluateBookingSlotPolicy } = require('../services/scheduling/service-booking-policy');
const { estimateVisitDurationSummary, evaluateMultiHourOfficeSchedule } = require('../services/pricing-engine/service-duration');
const { oneTimeCopyKeyFor, resolveOneTimeServiceCopy } = require('../services/estimate-one-time-copy');
const { classifyCatalogRow } = require('../config/completion-lane-registry');
const { matchServiceProtocol } = require('../services/protocol-matcher');
const protocols = require('../config/protocols.json');
const TaxCalculator = require('../services/tax-calculator');
const migration = require('../models/migrations/20261224230000_dead_rodent_sanitation_catalog');

const KEY = 'rodent_dead_animal_sanitation';
const NAME = 'Dead Rodent Removal & Sanitation';
const HOME = { homeSqFt: 2000, lotSqFt: 7500, footprint: 1800, stories: 1 };
const estimate = (deadAnimalRemoval, extra = {}) => generateEstimate({ ...HOME, ...extra, services: { deadAnimalRemoval, ...extra.services } });
const deadLines = (result) => result.lineItems.filter((l) => /dead_animal/.test(l.service));

let saved;
beforeAll(() => { saved = process.env.GATE_DEAD_ANIMAL_REMOVAL; });
beforeEach(() => { process.env.GATE_DEAD_ANIMAL_REMOVAL = 'true'; });
afterAll(() => { if (saved === undefined) delete process.env.GATE_DEAD_ANIMAL_REMOVAL; else process.env.GATE_DEAD_ANIMAL_REMOVAL = saved; });

describe('price', () => {
  test.each([['reachable', 594, 165], ['attic', 694, 210]])('%s: $%i, %i minutes, one line', (tier, price, minutes) => {
    const lines = deadLines(estimate({ tier, sanitation: 'light' }));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ service: KEY, name: NAME, tier, price, durationMin: minutes });
    expect(lines[0].quoteRequired).toBeUndefined();
  });

  test('the total follows the two prices staff edit', () => {
    const removal = RODENT.deadAnimalRemoval.reachable.alone; const light = { ...RODENT.sanitation.light };
    try {
      RODENT.deadAnimalRemoval.reachable.alone = 209;
      Object.assign(RODENT.sanitation.light, { base: 405, floor: 405 });
      expect(priceDeadAnimalRemoval({ tier: 'reachable', sanitation: 'light' }).price).toBe(614);
    } finally {
      RODENT.deadAnimalRemoval.reachable.alone = removal;
      Object.assign(RODENT.sanitation.light, light);
    }
  });

  test('the price covers the 300 sq ft the copy promises, even if the light tier is set to include less', () => {
    const saved = RODENT.sanitation.light.includedSqFt;
    try {
      RODENT.sanitation.light.includedSqFt = 200;
      expect(priceDeadAnimalRemoval({ tier: 'reachable', sanitation: 'light' }).price).toBe(199 + priceSanitation({ tier: 'light', affectedSqFt: 300 }).price);
      expect(priceSanitation({ tier: 'light', affectedSqFt: 300 }).price).toBeGreaterThan(395);
    } finally {
      RODENT.sanitation.light.includedSqFt = saved;
    }
  });

  test('a draft without saved form inputs reopens with the cleanup still ticked, and only then', () => {
    const { draftRequestedServicesFromEstimate } = require('../services/estimate-draft-requested-services');
    const reopened = (input) => draftRequestedServicesFromEstimate({}, input);
    const both = { svcRodentDeadAnimal: true, deadAnimalSanitation: true };
    expect(reopened({ engineInputs: { services: { deadAnimalRemoval: { tier: 'attic', sanitation: 'light' } } } })).toEqual(both);
    expect(reopened({ engineResult: { lineItems: [{ service: KEY }] } })).toEqual(both);
    expect(reopened({ engineInputs: { services: { deadAnimalRemoval: { tier: 'attic' } } } })).toEqual({ svcRodentDeadAnimal: true });
  });

  test.each(['in_wall', undefined])('access %p is a custom quote under the combined name', (tier) => {
    expect(priceDeadAnimalRemoval({ tier, sanitation: 'light' })).toMatchObject({ service: KEY, name: NAME, price: null, quoteRequired: true });
  });

  test('no bundle discount: the estimate total is the full price', () => {
    const plain = estimate({ tier: 'reachable', sanitation: 'light' });
    expect(plain.lineItems.some((l) => l.service === 'rodent_bundle_discount')).toBe(false);
    expect(mapV1ToLegacyShape(plain).oneTime.total).toBe(594);
  });

  test('the plain removal is priced as before', () => {
    for (const input of [{ tier: 'reachable' }, { tier: 'reachable', sanitation: undefined }]) {
      expect(deadLines(estimate(input))).toEqual([expect.objectContaining({ service: 'rodent_dead_animal_removal', price: 199, durationMin: 45 })]);
    }
  });

  test.each([true, 'standard', 'heavy', '', 1, false])('sanitation %p is refused: light is the only scope sold this way', (sanitation) => {
    expect(() => estimate({ tier: 'attic', sanitation })).toThrow(expect.objectContaining({ statusCode: 400 }));
  });

  test('never beside a separate sanitation line: the customer would pay for it twice', () => {
    const services = { sanitation: { tier: 'light', affectedSqFt: 200 } };
    expect(() => estimate({ tier: 'attic', sanitation: 'light' }, { services })).toThrow(/already includes light sanitation/);
    expect(estimate({ tier: 'attic' }, { services }).lineItems.map((l) => l.service)).toEqual(expect.arrayContaining(['rodent_dead_animal_removal', 'rodent_sanitation']));
  });

  test.each([['v2', { pricingVersion: 'v2', standardWireMeshPoints: 2 }], ['by point', { simple: 2 }]])('exclusion beside it (%s) costs what it does beside a separate sanitation: no inspection fee', (_name, exclusion) => {
    const total = (services) => mapV1ToLegacyShape(generateEstimate({ ...HOME, services: { exclusion, ...services } })).oneTime.total;
    const together = total({ deadAnimalRemoval: { tier: 'attic', sanitation: 'light' } });
    expect(together).toBe(total({ deadAnimalRemoval: { tier: 'attic' }, sanitation: { tier: 'light', affectedSqFt: 300 } }));
    expect(total({ deadAnimalRemoval: { tier: 'attic' } })).toBe(together - 395 + RODENT.inspection.fee);
  });

  test('only the light cleanup waives the inspection fee, also on a business property where the removal is a custom quote', () => {
    const saved = process.env.GATE_COMMERCIAL_ONETIME_SCOPED; process.env.GATE_COMMERCIAL_ONETIME_SCOPED = 'true';
    try {
      const fee = (sanitation) => JSON.stringify(generateEstimate({ ...HOME, propertyType: 'commercial', isCommercial: true, services: { exclusion: { pricingVersion: 'v2', standardWireMeshPoints: 2 }, deadAnimalRemoval: { tier: 'attic', ...(sanitation ? { sanitation } : {}) } } }).lineItems.filter((l) => /exclusion/.test(l.service)));
      expect(fee('heavy')).toBe(fee());
      expect(fee('light')).not.toBe(fee());
    } finally { if (saved === undefined) delete process.env.GATE_COMMERCIAL_ONETIME_SCOPED; else process.env.GATE_COMMERCIAL_ONETIME_SCOPED = saved; }
  });

  test('a business quote refuses a second cleanup and an unknown one too, before it becomes a manual quote', () => {
    const quote = (deadAnimalRemoval, extra) => () => generateEstimate({ ...HOME, propertyType: 'commercial', isCommercial: true, services: { deadAnimalRemoval, ...extra } });
    expect(quote({ tier: 'attic', sanitation: 'light' }, { sanitation: { tier: 'light', affectedSqFt: 300 } })).toThrow(/already includes light sanitation/);
    expect(quote({ tier: 'attic', sanitation: 'heavy' })).toThrow(/must be 'light'/);
    expect(quote({ tier: 'attic', sanitation: 'light' })).not.toThrow();
  });

  test('the gate covers it', () => {
    process.env.GATE_DEAD_ANIMAL_REMOVAL = 'false';
    expect(() => estimate({ tier: 'attic', sanitation: 'light' })).toThrow(expect.objectContaining({ code: 'DEAD_ANIMAL_REMOVAL_GATED' }));
  });

  test('the staff estimator request carries the choice, and nothing when it is off', () => {
    const translate = (options) => translateV2CallToV1Input({ homeSqFt: 2000, lotSqFt: 7500 }, ['RODENT_DEAD_ANIMAL'], options).services.deadAnimalRemoval;
    expect(translate({ deadAnimalAccess: 'attic', deadAnimalSanitation: 'light' })).toEqual({ tier: 'attic', sanitation: 'light' });
    expect(translate({ deadAnimalAccess: 'attic' })).toEqual({ tier: 'attic' });
  });
});

describe('the sold line stays this service', () => {
  const mapped = () => mapV1ToLegacyShape(estimate({ tier: 'attic', sanitation: 'light' }));

  test('estimate rows keep the name, the price and the minutes that size the visit', () => {
    const { items } = estimatePublic.normalizeOneTimeBreakdown({ result: mapped() });
    expect(items).toEqual([expect.objectContaining({ service: KEY, onSiteMinutes: 210, deadAnimalTier: 'attic' })]);
    expect(availability._internals.oneTimeProfileServices({ id: 'est-1', pricing_authority: null }, { result: mapped() })).toEqual([expect.objectContaining({ engineKey: KEY, durationMinutes: 210 })]);
    const [shown] = estimatePublic.sanitizePublicOneTimeBreakdown({ items }).items;
    expect(shown).toMatchObject({ amount: 694 });
    expect(shown).not.toHaveProperty('onSiteMinutes');
  });

  test('the office books it even when shorter minutes would fit online; the plain removal still books online', () => {
    const held = (service, onSiteMinutes) => evaluateMultiHourOfficeSchedule({ estimate_data: { result: { oneTime: { total: 594, items: [{ service, price: 594, onSiteMinutes }] } } } }, null, { serviceMode: 'one_time' }).multiHourOfficeSchedule;
    expect([held(KEY, 100), held(KEY, 165), held('rodent_dead_animal_removal', 45)]).toEqual([true, true, false]);
  });

  test('a line with only its name is timed as this job, not as plain sanitation or removal', () => {
    const { onSiteMinutes } = estimateVisitDurationSummary({ lineItems: [{ name: NAME, price: 594 }] }, { serviceMode: 'one_time' });
    expect(onSiteMinutes).toBe(165);
  });

  test.each([['reachable', 165, 180], ['attic', 210, 240]])('%s: the office slot fits the %i minutes sold (%i held)', (tier, minutes, held) => {
    const engine = estimate({ tier, sanitation: 'light' });
    for (const lines of [engine.lineItems, estimatePublic.normalizeOneTimeBreakdown({ result: mapV1ToLegacyShape(engine) }).items]) {
      expect(estimateVisitDurationSummary({ lineItems: lines }, { serviceMode: 'one_time' })).toMatchObject({ onSiteMinutes: minutes, slotMinutes: held });
    }
  });

  test.each(['attic', 'in_wall'])('%s: no copy of the row in the public price data shows the access tier or the minutes', (tier) => {
    for (const service of ['sanitation', 'plain']) {
      const items = estimatePublic.normalizeOneTimeBreakdown({ result: mapV1ToLegacyShape(estimate({ tier, ...(service === 'sanitation' ? { sanitation: 'light' } : {}) })) });
      expect(JSON.stringify(items)).toMatch(/deadAnimalTier/);
      const bundle = estimatePublic.stripInternalMarginFieldsDeep({
        oneTimeBreakdown: items, quoteRequiredItems: items.quoteRequiredItems, services: [{ oneTimeContribution: { items: items.items } }],
      });
      expect(JSON.stringify(bundle)).not.toMatch(/deadAnimalTier|onSiteMinutes/);
      if (service === 'sanitation' && tier === 'attic') expect(JSON.stringify(bundle)).not.toMatch(/attic search|min on site/i);
    }
  });

  test('a booking link never offers the shorter plain removal for it', () => {
    expect(estimatePublic.bookingServiceFor(NAME).id).toBe('rodent');
    expect(estimatePublic.bookingServiceFor('Dead Rodent Removal').id).toBe('rodent_dead_animal_removal');
  });

  test('summer attic heat rule applies, as for sanitation', () => {
    const at = (startTime) => evaluateBookingSlotPolicy({ serviceKeys: [KEY], date: '2027-07-06', startTime }).ok;
    expect([at('08:00'), at('13:00')]).toEqual([true, false]);
  });

  test('its service guide names the light scope and no registered product; a separate sanitation keeps its own words', () => {
    const { customizeSpecialtyContent, SPECIALTY_DETAILS_COPY } = require('../services/estimate-service-details-specialty');
    const guide = (...pricedRows) => { const c = customizeSpecialtyContent('rodent', SPECIALTY_DETAILS_COPY.rodent, {}, { pricedRows }); return [...c.included, ...c.process].join(' '); };
    const row = (service, label) => ({ service, label, price: 594 });
    expect(guide(row(KEY, NAME))).toMatch(/up to 300 square feet/);
    expect(guide(row(KEY, NAME))).toMatch(/dead rodents/);
    expect(guide(row(KEY, NAME))).not.toMatch(/\bEPA\b|antimicrobial/);
    expect(guide(row('rodent_sanitation', 'Rodent Sanitation'))).toMatch(/antimicrobial/);
    expect(guide(row('rodent_dead_animal_removal', 'Dead Rodent Removal'))).not.toMatch(/300 square feet|antimicrobial/);
  });

  test('it has its own customer copy, with no price or scope beyond what is sold', () => {
    expect(oneTimeCopyKeyFor({ service: KEY, name: NAME })).toBe(KEY);
    const copy = JSON.stringify(resolveOneTimeServiceCopy({ service: KEY, name: NAME }));
    expect(copy).toMatch(/up to 300 square feet/);
    expect(copy).not.toMatch(/\$\d/);
    // The job card uses diluted bleach, so the estimate names no registered product.
    expect(copy).not.toMatch(/\bEPA\b|registered|antimicrobial|professional-grade/i);
    const { copyAllowedInScope } = require('../../shared/estimate-copy-claims.cjs');
    const pack = require('../services/estimate-one-time-copy.json')[KEY];
    for (const line of [pack.outcome, ...pack.includes, pack.assurance, pack.hero.sub]) expect([line, copyAllowedInScope(line, 'satisfaction')]).toEqual([line, true]);
  });
});

describe('catalog', () => {
  function fakeKnex(db) {
    const knex = (table) => {
      let where = () => true;
      const q = {
        where(cond) { where = (r) => Object.entries(cond).every(([k, v]) => r[k] === v); return q; },
        first: async () => db[table].find(where),
        columnInfo: async () => Object.fromEntries(Object.keys(migration.ROWS[table]).map((c) => [c, {}])),
        insert: async (row) => { db[table].push({ ...row }); },
        update: async (patch) => { db[table].filter(where).forEach((r) => Object.assign(r, patch)); },
      };
      return q;
    };
    knex.schema = { hasTable: async (t) => t in db };
    knex.fn = { now: () => 'now' };
    return knex;
  }
  const empty = () => ({ services: [], service_completion_profiles: [], service_taxability: [] });

  test('adds the service, its report form and its tax rule once; a rollback only switches it off', async () => {
    const db = empty(); const knex = fakeKnex(db);
    await migration.up(knex); await migration.up(knex);
    expect(Object.values(db).map((rows) => rows.length)).toEqual([1, 1, 1]);
    await migration.down(knex);
    expect(db.services[0].is_active).toBe(false);
    await migration.up(knex);
    expect(db.services[0].is_active).toBe(true);
    expect([db.service_completion_profiles.length, db.service_taxability.length]).toEqual([1, 1]);
  });

  test.each([[true], [false]])('a service staff already had (active: %p) is never switched by it', async (isActive) => {
    const db = { ...empty(), services: [{ service_key: KEY, is_active: isActive, internal_notes: 'Added by staff' }] }; const knex = fakeKnex(db);
    await migration.up(knex); await migration.down(knex); await migration.up(knex);
    expect(db.services).toEqual([{ service_key: KEY, is_active: isActive, internal_notes: 'Added by staff' }]);
  });

  test('the technician gets one card with both jobs, not the removal card alone', () => {
    for (const serviceKey of [KEY, null]) {
      const visit = matchServiceProtocol(protocols, NAME, { serviceKey }).matchedVisit;
      expect(visit.visit_type).toBe(NAME);
      expect(visit.secondary).toMatch(/not found after the search: apply the Biokleen Bac-Out odor treatment where the smell is strongest/);
      expect(visit.primary).toMatch(/pinpoint the odor source[\s\S]*Remove carcass, wetted droppings and nesting[\s\S]*Photograph accessible cleaned zones/);
    }
    expect(matchServiceProtocol(protocols, 'Dead Rodent Removal', { serviceKey: 'rodent_dead_animal_removal' }).matchedVisit.visit_type).toBe('Dead Rodent Removal');
  });

  test('catalog prices equal the engine, and customers cannot book or quote it themselves', () => {
    const { services } = migration.ROWS;
    expect([services.price_range_min, services.price_range_max]).toEqual(['reachable', 'attic'].map((tier) => priceDeadAnimalRemoval({ tier, sanitation: 'light' }).price));
    expect([services.booking_enabled, services.public_quote_selectable]).toEqual([false, false]);
    expect(classifyCatalogRow({ ...services, project_type: 'rodent_sanitation' })).toBeTruthy();
  });

  test('tax: a home is not taxed, and a business falls through to the county rate', async () => {
    const looked = [];
    const conn = () => {
      const q = { where(fn) { fn.call(q.any); return q; }, first: async () => migration.ROWS.service_taxability };
      q.any = { where: (...a) => { looked.push(a); return q.any; }, orWhere: (...a) => { looked.push(a); return q.any; } };
      return q;
    };
    expect(await TaxCalculator.serviceNotTaxable(conn, NAME, false)).toMatchObject({ taxable: false, amount: 0 });
    expect(await TaxCalculator.serviceNotTaxable(conn, NAME, true)).toBeNull();
    expect(looked).toContainEqual(['service_label', 'ilike', `%${NAME}%`]);
    expect(migration.ROWS.service_taxability.service_label).toBe(NAME);
  });
});
