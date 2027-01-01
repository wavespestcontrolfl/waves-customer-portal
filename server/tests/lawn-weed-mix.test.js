// The lawn Fast Complete "Weed spots" entry (GATE_LAWN_SPOT_RULES): the group is read from the
// protocol rows' own gates, the cap comes from the plan's limit reader, and the surfactant follows
// the air temperature. Synthetic data; the plan engine, the weather reader and the coordinates
// reader are faked.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/waveguard-plan-engine', () => ({ v13VisitLimits: jest.fn(), v13ProtocolRows: jest.fn(() => new Map()) }));
jest.mock('../services/property-coordinates', () => ({ resolvePropertyCoordinates: jest.fn() }));
jest.mock('../services/fawn-weather', () => ({ getCurrent: jest.fn() }));

const engine = require('../services/waveguard-plan-engine');
const { resolvePropertyCoordinates } = require('../services/property-coordinates');
const { getCurrent } = require('../services/fawn-weather');
const { SURFACTANT_MAX_TEMP_F, weedMixGroup, buildWeedMix, reserviceWeedMix, sprayEntriesFreeze, withoutEstimatedAreas, sprayedGallonsFreeze, sprayedGallonsOf, recordedStrength } = require('../services/lawn-weed-mix');

const LEAD = 'p-lead';
const CERT = 'p-member';
const SURF = 'p-surfactant';
const REPL = 'p-replacement';
const OTHER = 'p-other';

const item = (id, name, gates = null) => ({ product: { id, name }, gates });
const addOns = () => [
  item(LEAD, 'Alpha WG', { annualCounter: 'alpha_oz_per_1000' }),
  item(CERT, 'Bravo Turf Herbicide', { tankMixWith: 'Alpha WG' }),
  item(SURF, 'Charlie Nonionic Surfactant', { concentration: '0.25% v/v', tankMixWith: 'Alpha WG' }),
  item(REPL, 'Delta Herbicide', { trigger: 'celsius_annual_cap_reached', annualMaxApps: 2 }),
  item(OTHER, 'Echo Fungicide', { trigger: 'gray_leaf_spot' }),
];
const svc = { id: 'visit-1', customer_id: 'cust-1', property_id: 'prop-1', scheduled_date: '2026-10-05' };
const run = (items = addOns()) => buildWeedMix({ addOns: items, svc, structured: { products: [] }, knex: {} });
const capped = (...ids) => engine.v13VisitLimits.mockResolvedValue({ capped: new Map(ids.map((id) => [id, [{ type: 'annual_max_apps', message: 'limit' }]])), warnings: [], blocks: [] });
const weather = (temp, extra = {}) => getCurrent.mockResolvedValue({ temp_f: temp, station: 'Test Station', timestamp: new Date().toISOString(), observation_time: new Date().toISOString(), ...extra });

beforeEach(() => {
  jest.clearAllMocks();
  capped();
  resolvePropertyCoordinates.mockResolvedValue({ latitude: 27.4, longitude: -82.5 });
  weather(80);
});

describe('weedMixGroup reads the group from the rows\' gates, never from product names', () => {
  test('lead, members and replacement', () => {
    const group = weedMixGroup(addOns());
    expect(group.lead.product.id).toBe(LEAD);
    expect(group.members.map((m) => m.product.id)).toEqual([CERT, SURF]);
    expect(group.replacement.product.id).toBe(REPL);
  });
  test('no add-on names a lead: no group', () => {
    expect(weedMixGroup([item(OTHER, 'Echo Fungicide', { trigger: 'x' }), item(REPL, 'Delta', { trigger: 'celsius_annual_cap_reached' })])).toBeNull();
    expect(weedMixGroup(undefined)).toBeNull();
  });
  test('members whose lead is not an add-on this month are not grouped', () => {
    expect(weedMixGroup([item(CERT, 'Bravo', { tankMixWith: 'Alpha WG' })])).toBeNull();
  });
  test('the lead matches a substituted product by its original name', () => {
    const lead = { ...item(LEAD, 'Alpha Equivalent'), substitution: { originalProductName: 'Alpha WG' } };
    expect(weedMixGroup([lead, item(CERT, 'Bravo', { tankMixWith: 'alpha wg' })]).lead).toBe(lead);
  });
  test('a lead without a replacement row still groups', () => {
    expect(weedMixGroup(addOns().filter((i) => i.product.id !== REPL)).replacement).toBeNull();
  });
});

describe('buildWeedMix', () => {
  test('no group: null, and nothing is read', async () => {
    expect(await run([item(OTHER, 'Echo Fungicide')])).toBeNull();
    expect(engine.v13VisitLimits).not.toHaveBeenCalled();
  });

  test('lead under its cap: one tap adds the lead and its members; the replacement is not offered', async () => {
    const mix = await run();
    expect(mix).toMatchObject({
      mode: 'lead', productIds: [LEAD, CERT, SURF], groupProductIds: [LEAD, CERT, SURF, REPL], replacementProductId: REPL,
      noAreaProductIds: [SURF], tempF: 80, note: null, surfactant: { productId: SURF, included: true, note: null },
    });
    // The plan's own reader judges every product of the group, as a selected line.
    const asked = engine.v13VisitLimits.mock.calls[0][2];
    expect(asked.map((i) => [i.product.id, i.selected])).toEqual([[LEAD, true], [CERT, true], [SURF, true], [REPL, true]]);
  });

  test('lead at its cap: the replacement alone, with the why line; lead and members are not offered', async () => {
    capped(LEAD);
    const mix = await run();
    expect(mix).toMatchObject({
      mode: 'replacement', productIds: [REPL], surfactant: null, tempF: null,
      note: 'Alpha yearly limit reached; Delta is used in its place.',
    });
    expect(getCurrent).not.toHaveBeenCalled();
  });

  test('lead and replacement at the cap: nothing to add, one line', async () => {
    capped(LEAD, REPL);
    expect(await run()).toMatchObject({ mode: 'none', productIds: [], note: 'The yearly weed-spray limit is reached for this lawn.' });
  });

  test('lead at the cap and no replacement row: the same line', async () => {
    capped(LEAD);
    expect(await run(addOns().filter((i) => i.product.id !== REPL))).toMatchObject({ mode: 'none', productIds: [], replacementProductId: null });
  });

  test('a member at its own cap stays off the tap', async () => {
    capped(CERT);
    const mix = await run();
    expect(mix.productIds).toEqual([LEAD, SURF]);
    expect(mix.note).toBe('Bravo yearly limit reached; left out.');
    // The decision names it as forbidden by a read limit: the sheet's search leaves it out.
    expect(mix.blockedIds).toEqual([CERT]);
    // Its limit's own words ride along for the sheet's warning (a limit is a warning, never a block).
    expect(mix.limitMessages).toEqual({ [CERT]: 'limit' });
  });

  test('every decision names what a read limit forbids: nothing when nothing is capped, the lead at its cap', async () => {
    expect((await run()).blockedIds).toEqual([]);
    capped(LEAD);
    expect((await run()).blockedIds).toEqual([LEAD]);
  });

  test('a limit read that fails offers nothing', async () => {
    engine.v13VisitLimits.mockRejectedValue(new Error('boom'));
    expect(await run()).toMatchObject({ mode: 'unavailable', productIds: [], groupProductIds: [LEAD, CERT, SURF, REPL] });
  });

  // The real reader fails closed per product: a failed read is a block with no limit type.
  test('a per-product limit read that failed is not a reached cap: nothing is offered, not the replacement', async () => {
    engine.v13VisitLimits.mockResolvedValue({ capped: new Map([[LEAD, [{ message: 'Alpha Weed: application limits could not be read.' }]]]), warnings: [], blocks: [] });
    expect(await run()).toMatchObject({ mode: 'unavailable', productIds: [], note: 'The weed-spray limits could not be checked. Use Other product for what you sprayed.' });
  });

  test('a failed read on the replacement alone also offers nothing', async () => {
    engine.v13VisitLimits.mockResolvedValue({ capped: new Map([[REPL, [{ message: 'unread' }]]]), warnings: [], blocks: [] });
    expect(await run()).toMatchObject({ mode: 'unavailable', productIds: [] });
  });

  // Additive, for the treatment guide: the members whose limit WAS read as forbidding stay named, so a
  // sibling's failed read never releases them. The mix is 'unavailable' either way.
  test('an unavailable mix names the members read as forbidding (blockedIds); a thrown read names none', async () => {
    engine.v13VisitLimits.mockResolvedValue({ capped: new Map([[LEAD, [{ type: 'annual_max_apps', message: 'limit' }]], [CERT, [{ message: 'unread' }]]]), warnings: [], blocks: [] });
    expect(await run()).toMatchObject({ mode: 'unavailable', blockedIds: [LEAD] });
    engine.v13VisitLimits.mockRejectedValue(new Error('boom'));
    expect(await run()).toMatchObject({ mode: 'unavailable', blockedIds: [] });
  });

  test('a lead held by another limit (a minimum interval) is not handed to the replacement', async () => {
    engine.v13VisitLimits.mockResolvedValue({ capped: new Map([[LEAD, [{ type: 'min_interval_days', message: 'Alpha Weed: only 5 days from another application (min 14).' }]]]), warnings: [], blocks: [] });
    expect(await run()).toMatchObject({ mode: 'none', productIds: [], note: 'Alpha Weed: only 5 days from another application (min 14).' });
  });

  describe('surfactant by air temperature', () => {
    test('the limit is 90', () => expect(SURFACTANT_MAX_TEMP_F).toBe(90));
    test.each([[90], [96.4]])('at %s F or hotter it is left out, with its note', async (temp) => {
      weather(temp);
      const mix = await run();
      expect(mix.productIds).toEqual([LEAD, CERT]);
      expect(mix.surfactant).toEqual({ productId: SURF, included: false, note: 'Surfactant left out: it is 90°F or hotter.' });
      expect(mix.note).toBe('Surfactant left out: it is 90°F or hotter.');
      expect(mix.tempF).toBe(temp);
    });
    test('below 90 it is added with no note', async () => {
      weather(89.9);
      const mix = await run();
      expect(mix.productIds).toContain(SURF);
      expect(mix.surfactant).toEqual({ productId: SURF, included: true, note: null });
    });
    const unknown = { productIds: [LEAD, CERT, SURF], tempF: null, surfactant: { productId: SURF, included: true, note: 'Leave the surfactant out if it is 90°F or hotter.' } };
    test('an unknown temperature adds it with the reminder: no station answer', async () => {
      getCurrent.mockResolvedValue({ temp_f: null, station: 'unavailable', timestamp: new Date().toISOString() });
      expect(await run()).toMatchObject(unknown);
    });
    test('an unknown temperature: no coordinates', async () => {
      resolvePropertyCoordinates.mockResolvedValue(null);
      expect(await run()).toMatchObject(unknown);
      expect(getCurrent).not.toHaveBeenCalled();
    });
    test('an unknown temperature: the weather reader throws', async () => {
      getCurrent.mockRejectedValue(new Error('network'));
      expect(await run()).toMatchObject(unknown);
    });
    test('an unknown temperature: an old cached reading', async () => {
      weather(70, { observation_time: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString() });
      expect(await run()).toMatchObject(unknown);
    });
    test('an unknown temperature: a fresh fetch that carries an old observation', async () => {
      weather(70, { timestamp: new Date().toISOString(), observation_time: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString() });
      expect(await run()).toMatchObject(unknown);
    });
    test('an unknown temperature: no observation time on the reading', async () => {
      weather(70, { observation_time: undefined });
      expect(await run()).toMatchObject(unknown);
    });
    test('an unknown temperature: no answer within the bound', async () => {
      jest.useFakeTimers();
      try {
        getCurrent.mockReturnValue(new Promise(() => {}));
        const pending = run();
        await jest.advanceTimersByTimeAsync(2600);
        expect(await pending).toMatchObject(unknown);
      } finally {
        jest.useRealTimers();
      }
    });
    test('no surfactant in the group: the temperature is not read', async () => {
      const mix = await run(addOns().filter((i) => i.product.id !== SURF));
      expect(mix).toMatchObject({ mode: 'lead', productIds: [LEAD, CERT], surfactant: null, noAreaProductIds: [] });
      expect(getCurrent).not.toHaveBeenCalled();
    });
  });
});

// GATE_LAWN_TROUBLE_AREAS: the same decision at each place of the lawn. The plan's limit reader is asked once for the
// lawn, then again for each place only when something is capped lawn-wide (a place can only be more open than the lawn).
describe('buildWeedMix with places: one decision per place', () => {
  const PLACES = ['front', 'back', 'left_side', 'right_side'];
  const CAP = [{ type: 'annual_max_apps', message: 'limit' }];
  const runPlaces = (items = addOns()) => buildWeedMix({ addOns: items, svc, structured: { products: [] }, knex: {}, places: PLACES });
  // Capped lawn-wide, and at the places named.
  const cappedAt = (...places) => engine.v13VisitLimits.mockImplementation(async (knex, service, items, rows, targets, options) => ({
    capped: new Map(!options?.place || places.includes(options.place) ? [[LEAD, CAP]] : []), warnings: [], blocks: [],
  }));

  test('no places asked: the answer has no byPlace and the limit reader gets the five arguments it always did', async () => {
    const mix = await run();
    expect('byPlace' in mix).toBe(false);
    expect(engine.v13VisitLimits.mock.calls.every((call) => call.length === 5)).toBe(true);
  });

  test('nothing capped: every place takes the lawn-wide mix and the reader is asked once', async () => {
    const mix = await runPlaces();
    expect(Object.keys(mix.byPlace)).toEqual(PLACES);
    for (const place of PLACES) expect(mix.byPlace[place]).toMatchObject({ mode: 'lead', productIds: [LEAD, CERT, SURF] });
    expect(mix).toMatchObject({ mode: 'lead', productIds: [LEAD, CERT, SURF] });
    expect(engine.v13VisitLimits).toHaveBeenCalledTimes(1);
  });

  test('the lead capped at the front only: the front takes the replacement, the others the lead; the top level is the first place that can lead', async () => {
    cappedAt('front');
    const mix = await runPlaces();
    expect(mix.byPlace.front).toMatchObject({ mode: 'replacement', productIds: [REPL] });
    expect(mix.byPlace.back).toMatchObject({ mode: 'lead', productIds: [LEAD, CERT, SURF] });
    expect(mix).toMatchObject({ mode: 'lead', productIds: [LEAD, CERT, SURF] });
    // The lawn once, then each place once with the place as the sixth argument.
    expect(engine.v13VisitLimits.mock.calls.map((call) => call[5]?.place)).toEqual([undefined, 'front', 'back', 'left_side', 'right_side']);
  });

  test('a yearly AMOUNT limit at a place marks that place\'s decision amountBlocked (the sheet drops it when the dose changes); a count or an interval limit does not', async () => {
    const at = (type) => engine.v13VisitLimits.mockImplementation(async (knex, service, items, rows, targets, options) => ({
      capped: new Map(options?.place === 'front' || !options?.place ? [[LEAD, [{ type, matchType: type === 'annual_max_rate' ? 'v13_amount' : 'product', message: 'x' }]]] : []), warnings: [], blocks: [],
    }));
    at('annual_max_rate');
    const amount = await runPlaces();
    expect(amount.byPlace.front.amountBlocked).toBe(true);
    expect('amountBlocked' in amount.byPlace.back).toBe(false);
    at('annual_max_apps');
    expect('amountBlocked' in (await runPlaces()).byPlace.front).toBe(false);
    at('min_interval_days');
    expect('amountBlocked' in (await runPlaces()).byPlace.front).toBe(false);
  });

  test('capped at every place: every place is none and so is the top level', async () => {
    cappedAt(...PLACES);
    const mix = await runPlaces();
    for (const place of PLACES) expect(mix.byPlace[place]).toMatchObject({ mode: 'replacement' });
    engine.v13VisitLimits.mockImplementation(async () => ({ capped: new Map([[LEAD, CAP], [REPL, CAP]]), warnings: [], blocks: [] }));
    const none = await runPlaces();
    for (const place of PLACES) expect(none.byPlace[place]).toMatchObject({ mode: 'none', productIds: [] });
    expect(none).toMatchObject({ mode: 'none', productIds: [] });
  });

  test('the replacement leads when no place can take the lead', async () => {
    cappedAt(...PLACES);
    expect(await runPlaces()).toMatchObject({ mode: 'replacement', productIds: [REPL] });
  });

  test('a place whose limit read throws is unavailable for that place only (fail closed, never "open")', async () => {
    engine.v13VisitLimits.mockImplementation(async (knex, service, items, rows, targets, options) => {
      if (options?.place === 'back') throw new Error('db down');
      return { capped: new Map([[LEAD, CAP]]), warnings: [], blocks: [] };
    });
    const mix = await runPlaces();
    expect(mix.byPlace.back).toMatchObject({ mode: 'unavailable' });
    expect(mix.byPlace.front).toMatchObject({ mode: 'replacement' });
    expect(mix).toMatchObject({ mode: 'replacement' });
  });

  test('mixed reads: Front takes the replacement, Back\'s read fails: the group stays unreadable at the top level, each place keeps its own answer', async () => {
    const TYPELESS = [{ message: 'application limits could not be read.' }];
    engine.v13VisitLimits.mockImplementation(async (knex, service, items, rows, targets, options) => ({
      capped: new Map(options?.place === 'back' ? [[LEAD, TYPELESS]] : [[LEAD, CAP]]), warnings: [], blocks: [],
    }));
    const mix = await runPlaces();
    expect(mix.byPlace.front).toMatchObject({ mode: 'replacement', productIds: [REPL] });
    expect(mix.byPlace.back).toMatchObject({ mode: 'unavailable' });
    expect(mix).toMatchObject({ mode: 'replacement', productIds: [REPL] });
    expect(mix.unreadableIds.sort()).toEqual([LEAD, CERT, SURF, REPL].sort());
  });

  test('mixed reads: a member read as forbidding at the failed place stays blocked there (not unreadable); a read that throws is the same unknown', async () => {
    engine.v13VisitLimits.mockImplementation(async (knex, service, items, rows, targets, options) => {
      if (options?.place === 'back') throw new Error('db down');
      if (options?.place === 'left_side') return { capped: new Map([[LEAD, [{ message: 'unreadable' }]], [CERT, CAP]]), warnings: [], blocks: [] };
      return { capped: new Map([[LEAD, CAP], [REPL, CAP]]), warnings: [], blocks: [] };
    });
    const mix = await runPlaces();
    expect(mix.byPlace.back.mode).toBe('unavailable');
    expect(mix.byPlace.left_side).toMatchObject({ mode: 'unavailable', blockedIds: [CERT] });
    expect(mix.unreadableIds).toEqual(expect.arrayContaining([LEAD, CERT, SURF, REPL]));
    expect(mix.mode).toBe('none');
  });

  test('mixed reads at one place: the member read as capped stays blocked there, only the member whose read failed is unreadable', async () => {
    const TYPELESS = [{ message: 'application limits could not be read.' }];
    engine.v13VisitLimits.mockImplementation(async (knex, service, items, rows, targets, options) => ({
      capped: new Map(!options?.place || options.place === 'front' ? [[LEAD, CAP], [CERT, TYPELESS]] : []), warnings: [], blocks: [],
    }));
    const mix = await runPlaces();
    expect(mix.byPlace.front).toMatchObject({ mode: 'unavailable', blockedIds: [LEAD] });
    // Only Certainty (and the members no read forbade) is the unknown at the front; the lead is not.
    expect(mix.unreadableIds).toEqual(expect.arrayContaining([CERT, SURF, REPL]));
    expect(mix.unreadableIds).not.toContain(LEAD);
    // Another place is judged on its own.
    expect(mix.byPlace.back).toMatchObject({ mode: 'lead' });
  });

  test('every read succeeded: no unreadableIds key', async () => {
    cappedAt('front');
    expect(await runPlaces()).not.toHaveProperty('unreadableIds');
  });

  test('the lawn-wide read throwing is unavailable, with no places', async () => {
    engine.v13VisitLimits.mockRejectedValue(new Error('db down'));
    expect(await runPlaces()).toMatchObject({ mode: 'unavailable', productIds: [] });
  });

  test('the air temperature is read once for all the places', async () => {
    cappedAt('front');
    await runPlaces();
    expect(getCurrent).toHaveBeenCalledTimes(1);
  });
});

// Any one of the amount, the gallons and the square feet; the others are worked out (owner 2026-12-30).
describe('what was entered for each product, on the visit record', () => {
  const entry = { entered: 'gallons', typed: ['gallons'], gallons: 4, estimatedSqft: 2000 };
  const row = (id) => ({ product_id: id, area_value: '2000', area_unit: 'sqft', total_amount: '2' });

  test('kept per product; a kind or a number that cannot be is dropped, never refused', () => {
    const notes = sprayEntriesFreeze([
      { productId: 'P-Lead', sprayEntry: entry }, { productId: CERT, sprayEntry: { entered: 'mix', typed: ['amount', 'nonsense'], gallons: 'x', estimatedSqft: 9e9 } },
      { productId: SURF, sprayEntry: { entered: 'nonsense' } }, { productId: OTHER, areaValue: 500 },
    ]);
    expect(notes.lawnSprayEntries.rows).toEqual([{ productId: 'p-lead', ...entry }, { productId: CERT, entered: 'mix', typed: ['amount'], gallons: null, estimatedSqft: null }]);
    for (const none of [undefined, [], [{ productId: OTHER }]]) expect(sprayEntriesFreeze(none)).toEqual({});
  });

  test('a customer reads no square feet that were worked out, and still reads the measured ones', () => {
    const notes = sprayEntriesFreeze([{ productId: LEAD, sprayEntry: entry }, { productId: CERT, sprayEntry: { entered: 'sqft', typed: ['sqft'] } }]);
    for (const saved of [notes, JSON.stringify(notes)]) {
      expect(withoutEstimatedAreas([row(LEAD), row(CERT)], saved).map((r) => [r.area_value, r.area_unit, r.total_amount])).toEqual([[null, null, '2'], ['2000', 'sqft', '2']]);
    }
    // Its product deleted from the catalog, a row has no id left: nothing says its area was measured.
    expect(withoutEstimatedAreas([{ ...row(LEAD), product_id: null }], notes)[0].area_value).toBeNull();
    for (const none of [null, '', 'not json', {}]) expect(withoutEstimatedAreas([row(LEAD)], none)).toEqual([row(LEAD)]);
  });
});

// Weed spots are measured in gallons sprayed (owner 2026-12-21).
describe('the gallons sprayed on the visit record', () => {
  test('kept per product; an unusable number is dropped, never refused; no gallons leaves the record as it was', () => {
    const notes = sprayedGallonsFreeze([
      { productId: 'P-Lead', sprayedGallons: '1.5' }, { productId: CERT, sprayedGallons: 0 }, { productId: SURF, sprayedGallons: 41 },
      { productId: REPL, sprayedGallons: 'x' }, { productId: OTHER, areaValue: 500 },
    ]);
    expect(notes).toEqual({ lawnSprayedGallons: { v: 1, rows: [{ productId: LEAD, gallons: 1.5 }] } });
    expect(sprayedGallonsFreeze([{ productId: LEAD, areaValue: 500 }])).toEqual({});
    expect(sprayedGallonsFreeze(undefined)).toEqual({});
    expect(sprayedGallonsOf(JSON.stringify(notes), 'P-LEAD')).toBe(1.5);
    expect([sprayedGallonsOf(notes, CERT), sprayedGallonsOf('not json', LEAD), sprayedGallonsOf(null, LEAD)]).toEqual([null, null, null]);
  });
});

describe('reserviceWeedMix: the month\'s mix for a sheet with no plan', () => {
  const gates = require('../config/feature-gates');
  const grass = require('../services/lawn-product-grass-warnings');
  const protocols = require('../services/lawn-protocol-operating-layer');
  const lead = { productId: LEAD, ratePer1000: 0.085, rateUnit: 'oz', carrierGalPer1000: 2 };
  const read = () => reserviceWeedMix(svc, {});
  beforeEach(() => {
    jest.spyOn(gates, 'lawnSpotRulesLive').mockReturnValue(true);
    jest.spyOn(gates, 'lawnV13Live').mockReturnValue(true);
    jest.spyOn(grass, 'loadVisitGrassProfile').mockResolvedValue({ grassType: 'st_augustine' });
    jest.spyOn(protocols, 'getProtocolWindowContext').mockResolvedValue({});
    jest.spyOn(protocols, 'summarizeProtocolContext').mockReturnValue({ products: addOns().map(({ product, gates: rowGates }) => ({ productId: product.id, productName: product.name, applicationMode: 'spot', gates: rowGates })) });
    engine.v13ProtocolRows.mockReturnValue(new Map([
      [LEAD, { ratePer1000: 0.085, rateUnit: 'oz', carrierGalPer1000: 2, gates: {} }],
      [REPL, { ratePer1000: 0.149, rateUnit: 'oz', carrierGalPer1000: 1, gates: {} }],
    ]));
  });
  afterEach(() => jest.restoreAllMocks());

  test('the lead mix with the program\'s rates and water, read for the visit\'s own month', async () => {
    const { mixes } = await read();
    expect(mixes).toHaveLength(1);
    expect(mixes[0].items.map((i) => i.productId)).toEqual([LEAD, CERT, SURF]);
    expect(mixes[0].items[0]).toMatchObject(lead);
    expect(protocols.getProtocolWindowContext.mock.calls[0][1]).toMatchObject({ grassTrack: 'st_augustine', serviceDate: new Date('2026-10-05T16:00:00.000Z') });
  });
  test('at a yearly limit nothing is taken away: the replacement first, then the lead with the limit\'s own words', async () => {
    capped(LEAD);
    const { mixes } = await read();
    expect(mixes.map((mix) => mix.items.map((i) => i.productId))).toEqual([[REPL], [LEAD, CERT, SURF]]);
    expect(mixes[1].note).toBe('limit');
    capped(LEAD, REPL);
    expect((await read()).mixes.map((mix) => mix.items[0].productId)).toEqual([LEAD]);
  });
  // Owner 2026-12-26: the sheet enters every spot spray in gallons, so it needs each one's rate and water.
  test('the month\'s other spot sprays ride along with their rate and water; one with no water on file does not', async () => {
    const other = (id, name) => ({ productId: id, productName: name, applicationMode: 'spot', gates: {} });
    protocols.summarizeProtocolContext.mockReturnValue({ products: [other('p-vel', 'Velista'), other('p-lab', 'Label Rate'), other('p-dry', 'No Water')] });
    engine.v13ProtocolRows.mockReturnValue(new Map([
      ['p-vel', { ratePer1000: 0.5, rateUnit: 'oz', carrierGalPer1000: 2, gates: {} }],
      ['p-lab', { ratePer1000: null, rateUnit: 'label_rate', carrierGalPer1000: 4, gates: {} }],
      ['p-dry', { ratePer1000: 0.5, rateUnit: 'oz', carrierGalPer1000: null, gates: {} }],
    ]));
    expect(await read()).toEqual({ mixes: [], sprays: [{ productId: 'p-vel', name: 'Velista', ratePer1000: 0.5, rateUnit: 'oz', carrierGalPer1000: 2 }, { productId: 'p-lab', name: 'Label Rate', carrierGalPer1000: 4 }] });
  });
  test('no mix (the sheet keeps its product boxes): a gate off, no grass on file, no staged weed rows, a failed read', async () => {
    gates.lawnSpotRulesLive.mockReturnValueOnce(false);
    expect(await read()).toBeNull();
    grass.loadVisitGrassProfile.mockResolvedValueOnce({ grassType: null });
    expect(await read()).toBeNull();
    protocols.summarizeProtocolContext.mockReturnValueOnce({ products: [] });
    expect(await read()).toBeNull();
    protocols.getProtocolWindowContext.mockRejectedValueOnce(new Error('down'));
    expect(await read()).toBeNull();
  });
});

// Owner 2027-01-01: Certainty goes in the tank only where sedge, kyllinga or crowfootgrass is seen, on every visit.
describe('a member with a trigger of its own is not part of the one tap', () => {
  const seenOnly = () => addOns().map((row) => (row.product.id === CERT ? item(CERT, 'Bravo Turf Herbicide', { tankMixWith: 'Alpha WG', trigger: 'sedge' }) : row));
  test('the tap adds the lead and the surfactant, and its limit is not the mix\'s to read', async () => {
    expect(await run(seenOnly())).toMatchObject({ mode: 'lead', productIds: [LEAD, SURF], groupProductIds: [LEAD, SURF, REPL] });
    expect(engine.v13VisitLimits.mock.calls[0][2].map((i) => i.product.id)).toEqual([LEAD, SURF, REPL]);
  });
  test('with no surfactant in the month the lead is still the mix, alone', async () => {
    expect(await run(seenOnly().filter((row) => row.product.id !== SURF))).toMatchObject({ mode: 'lead', productIds: [LEAD], surfactant: null });
  });
});

// Dec 30 2026: spot sprays were saved with their amount and gallons but no rate, so the application record had no strength.
describe('recordedStrength: the rate a product line goes on the record with', () => {
  const line = (over) => ({ productId: 'p-1', totalAmount: 0.602, sprayedGallons: 0.5, ...over });
  test('an amount and the gallons it went in give the strength', () => {
    expect(recordedStrength(line(), { amount: 0.602, unit: 'g' })).toEqual({ application_rate: 1.204, rate_unit: 'g/gal' });
    expect(recordedStrength(line({ sprayedGallons: '4' }), { amount: 1.6, unit: 'fl_oz' })).toEqual({ application_rate: 0.4, rate_unit: 'fl_oz/gal' });
  });
  test('a rate that was sent stands', () => {
    expect(recordedStrength(line({ rate: '10', rateUnit: 'g/gal' }), { amount: 0.602, unit: 'g' })).toEqual({ application_rate: 10, rate_unit: 'g/gal' });
  });
  test('a rate larger than its column holds is left off, so the visit still completes', () => {
    expect(recordedStrength(line({ rate: '100010', rateUnit: 'fl_oz', areaValue: 100, areaUnit: 'sqft' }), { amount: 10001, unit: 'fl_oz' })).toEqual({ application_rate: null, rate_unit: null });
  });
  test('nothing is guessed: no gallons, no amount, a measured area, an unusable unit or an amount over the limit', () => {
    const none = { application_rate: null, rate_unit: null };
    expect(recordedStrength(line({ sprayedGallons: undefined }), { amount: 1, unit: 'g' })).toEqual(none);
    expect(recordedStrength(line({ sprayedGallons: 41 }), { amount: 1, unit: 'g' })).toEqual(none);
    expect(recordedStrength(line(), { amount: null, unit: 'g' })).toEqual(none);
    expect(recordedStrength(line({ areaValue: 500, areaUnit: 'sqft' }), { amount: 1, unit: 'g' })).toEqual(none);
    expect(recordedStrength(line(), { amount: 1, unit: 'each' })).toEqual(none);
    expect(recordedStrength(line(), { amount: 9000, unit: 'g', overCeiling: true })).toEqual(none);
    for (const sprayedGallons of [true, [1], {}, '', null]) expect(recordedStrength(line({ sprayedGallons }), { amount: 1, unit: 'g' })).toEqual(none);
    // More than the application record's column holds.
    expect(recordedStrength(line({ sprayedGallons: 0.001 }), { amount: 10, unit: 'g' })).toEqual(none);
    expect(recordedStrength(line({ rateUnit: 'oz' }), { amount: null, unit: 'oz' })).toEqual({ application_rate: null, rate_unit: 'oz' });
  });
  test('the completion writes it', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '../services/complete-scheduled-service.js'), 'utf8');
    expect(src).toMatch(/recordedStrength\(p, \{ amount, unit, overCeiling \}\)/);
  });
});
