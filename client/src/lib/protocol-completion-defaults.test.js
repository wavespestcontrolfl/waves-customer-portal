import { describe, expect, it } from 'vitest';
import { cardRateRow, labelUseItemFor, protocolCompletionDefaultSelections, shouldApplyProtocolCompletionDefaults, withLabelUseRates } from './protocol-completion-defaults';
import { resolveRatePrefill } from './product-rate-prefill';
import { applyPropertySizedPestRows } from './fast-complete-dosage';
import { gallonsPatch, mixRateFor, perGallonOf, pestBandNote } from './spray-gallons';

// The home cockroach card mixes Tekko Pro at its label's cockroach rate, 2 fl oz per gallon, while the catalog row keeps the
// label's flea rate, 1 (server/utils/protocol-label-rate.js). The server marks the card's rate with labelUseRate; the seeded row
// must prefill and review at 2, never at the catalog's 1.
const tekkoRow = { id: 't', name: 'Tekko Pro IGR', category: 'IGR', default_rate: '1', default_unit: 'fl_oz/gal' };
const response = (item) => ({ programKey: 'cockroach', source: 'protocol_visit', products: [{ id: 't', name: 'Tekko Pro IGR', ...item }] });
const build = (product, { applicationMethodOverride } = {}) => {
  const prefill = resolveRatePrefill(product, { applicationMethod: applicationMethodOverride, serviceLine: 'pest' });
  return { productId: product.id, rate: prefill.rate, labelMaxRate: prefill.labelMaxRate, applicationMethod: applicationMethodOverride };
};

describe('protocol completion defaults: a card line with its own label rate', () => {
  it('prefills and reviews at the card rate when the server marks it', () => {
    const [row] = protocolCompletionDefaultSelections(
      response({ defaultRate: '2', defaultUnit: 'fl_oz/gal', labelUseRate: true, completionApplicationMethod: 'spot_treatment' }),
      [tekkoRow],
      build,
    );
    expect(row).toMatchObject({ productId: 't', rate: 2, labelMaxRate: 2, applicationMethod: 'spot_treatment' });
  });

  it('keeps the catalog rate when the server does not mark a card rate', () => {
    const [row] = protocolCompletionDefaultSelections(
      response({ defaultRate: '1', defaultUnit: 'fl_oz/gal', completionApplicationMethod: 'spot_treatment' }),
      [tekkoRow],
      build,
    );
    expect(row).toMatchObject({ rate: 1, labelMaxRate: 1 });
  });

  it('a product another booked card shares (blank card rate) starts with no rate and no single ceiling', () => {
    const [row] = protocolCompletionDefaultSelections(
      response({ defaultRate: '', defaultUnit: 'fl_oz/gal', labelUseRate: true, completionApplicationMethod: 'spot_treatment' }),
      [tekkoRow],
      build,
    );
    expect(row).toMatchObject({ rate: '', labelMaxRate: null });
  });

  // The flea card's Tekko Pro rate is held when the row's registration or catalog rate does not match the card (server
  // labelRateHeld): the rate starts blank whatever the catalog keeps, a per-1,000 rate included.
  it('a held rate starts blank on a row that keeps a per-1,000 catalog rate or an unreadable band', () => {
    for (const catalogRow of [
      { ...tekkoRow, default_rate: '1/2' },
      { ...tekkoRow, default_unit: 'fl_oz/1000sf', default_rate_per_1000: '0.67' },
      { ...tekkoRow, defaultRatePer1000: 0.67 },
    ]) {
      const [row] = protocolCompletionDefaultSelections(
        { programKey: 'flea', source: 'protocol_visit', products: [{ id: 't', name: 'Tekko Pro IGR', defaultRate: '', labelUseRate: true, completionApplicationMethod: 'spot_treatment' }] },
        [catalogRow],
        build,
      );
      expect(row).toMatchObject({ rate: '', labelMaxRate: null });
    }
  });
});

describe('withLabelUseRates', () => {
  const response = { source: 'protocol_visit', programKey: 'cockroach', products: [{ id: 't', labelUseRate: true, defaultRate: '2' }, { id: 'a' }] };
  const catalog = [{ id: 't', name: 'Tekko Pro IGR', default_rate: '1' }, { id: 'a', name: 'Alpine WSG', default_rate: '10' }, { id: 'x', default_rate: '3' }];

  it('sets only the card-rate product to its card rate, so Fast Complete reviews 2 fl oz per gallon against 2', () => {
    const out = withLabelUseRates(catalog, response);
    expect(out.map((p) => p.default_rate)).toEqual(['2', '10', '3']);
  });

  it('a failed or unseeded read keeps the catalog rates', () => {
    expect(withLabelUseRates(catalog, null)).toEqual(catalog);
    expect(withLabelUseRates(catalog, { ...response, programKey: 'pest' })).toEqual(catalog);
  });
});

describe('labelUseItemFor', () => {
  const response = { source: 'protocol_visit', programKey: 'cockroach', products: [{ id: 't', labelUseRate: true, defaultRate: '2', completionApplicationMethod: 'spot_treatment' }, { id: 'a' }] };

  it('finds the card-rate line by id, so a product the tech removes and adds again keeps its card rate and method', () => {
    expect(labelUseItemFor(response, 't')).toMatchObject({ defaultRate: '2', completionApplicationMethod: 'spot_treatment' });
    expect(labelUseItemFor(response, 'a')).toBeNull();
    expect(labelUseItemFor(null, 't')).toBeNull();
  });
});

describe('cardRateRow', () => {
  const antapex = { id: 'a', name: 'Atticus Antapex WSG', default_rate: '10-30', default_unit: 'g/gal' };
  const cardRates = [{ id: 'a', cardStartRate: 20, completionApplicationMethod: 'spot_treatment' }];
  const response = { source: 'protocol_visit', programKey: 'bed_bug', products: [{ id: 'x', completionApplicationMethod: 'spot_treatment' }, { id: 'a' }], cardRates };

  it('carries the card\'s own tank rate as the start of the rate and its method, and leaves the catalog band (the review ceiling) alone', () => {
    expect(cardRateRow(response, antapex)).toEqual({ product: antapex, applicationMethodOverride: 'spot_treatment', startRate: 20 });
    // A product with no card rate, and a product the visit's card does not list.
    expect(cardRateRow(response, { id: 'x' }).startRate).toBeUndefined();
    expect(cardRateRow(response, { id: 'other' })).toEqual({ product: { id: 'other' }, applicationMethodOverride: undefined });
  });

  it('a card that seeds nothing (the bed bug follow-up) still gives the rate and method to a product the tech adds', () => {
    expect(cardRateRow({ source: 'none', programKey: 'bed_bug', products: [], cardRates }, antapex)).toMatchObject({ applicationMethodOverride: 'spot_treatment', startRate: 20 });
  });

  it('a rate two booked cards disagree on starts blank', () => {
    expect(cardRateRow({ ...response, cardRates: [{ id: 'a', cardStartRate: '' }] }, antapex).startRate).toBe('');
  });

  it('a seeded product the tech removes and adds again keeps its card method; a method the caller names wins', () => {
    expect(cardRateRow(response, { id: 'x' }).applicationMethodOverride).toBe('spot_treatment');
    expect(cardRateRow(response, antapex, 'bait_placement').applicationMethodOverride).toBe('bait_placement');
  });

  it('gives no start rate with no response, for a program another mechanism owns, or from a value that is not a rate', () => {
    expect(cardRateRow(null, antapex).startRate).toBeUndefined();
    expect(cardRateRow({ ...response, programKey: 'pest' }, antapex).startRate).toBeUndefined();
    expect(cardRateRow({ ...response, cardRates: undefined }, antapex).startRate).toBeUndefined();
    for (const cardStartRate of [0, -5, 'x', null, Infinity]) {
      expect(cardRateRow({ ...response, cardRates: [{ id: 'a', cardStartRate }] }, antapex).startRate).toBeUndefined();
    }
  });

  it('allows specialty pest cards (v3 ant, v4 tick, v5 fire ant) while still excluding general pest v1 and lawn', () => {
    const base = { source: 'protocol_visit', programKey: 'pest', products: [{ id: 'x', name: 'Topchoice' }] };
    expect(shouldApplyProtocolCompletionDefaults({ ...base, matchedVisit: { visit: 3, reason: 'ant_service' } })).toBe(true);
    expect(shouldApplyProtocolCompletionDefaults({ ...base, matchedVisit: { visit: 4, reason: 'tick_service' } })).toBe(true);
    expect(shouldApplyProtocolCompletionDefaults({ ...base, matchedVisit: { visit: 5, reason: 'fire_ant_service' } })).toBe(true);
    expect(shouldApplyProtocolCompletionDefaults({ ...base, matchedVisit: { visit: 1, reason: 'general_pest' } })).toBe(false);
    expect(shouldApplyProtocolCompletionDefaults(base)).toBe(false);
    expect(shouldApplyProtocolCompletionDefaults({ ...base, programKey: 'lawn', matchedVisit: { visit: 2 } })).toBe(false);
  });
});

describe("Crosscheck at a tested sprayer's output", () => {
  const crosscheck = { id: 'x', name: 'LESCO Crosscheck Plus' };
  const pest = (pestBand) => ({ programKey: 'pest', source: 'none', products: [], matchedVisit: { visit: 1, reason: 'general_pest' }, pestBand });
  const tested = pest({ status: 'tested', crosscheckPerGal: 0.5 });

  it('starts at the lowered strength on both forms, and no other product moves', () => {
    expect(cardRateRow(tested, crosscheck).startRate).toBe(0.5);
    expect(cardRateRow(tested, { id: 't', name: 'Taurus SC' }).startRate).toBeUndefined();
    expect(mixRateFor(crosscheck, { cardDefaults: tested })).toBe(0.5);
    // The ant card mixes it by mound size: no strength, not the sprayer's own either.
    expect(mixRateFor(crosscheck, { cardDefaults: { ...tested, cardRates: [{ id: crosscheck.id, cardStartRate: '' }] } })).toBe('');
    expect(mixRateFor({ id: 't', name: 'Taurus SC' }, { cardDefaults: tested })).toBe(0.8);
    // The defaults read failed: the close-out's own hints carry the same band.
    expect(mixRateFor(crosscheck, { houseMix: true, dosageHints: { pestBand: tested.pestBand } })).toBe(0.5);
  });

  it('says why beside the products: a weaker mix, or a test that could not be read, only with Crosscheck on the list', () => {
    const said = (status, lowered, rows = [crosscheck]) => pestBandNote(rows, { cardDefaults: pest({ status, lowered, note: 'why' }) });
    expect([said('tested', true), said('unread', false)]).toEqual(['why', 'why']);
    expect([said('tested', false), said('target', false), said('tested', true, [{ name: 'Taurus SC' }]), pestBandNote([crosscheck], null)]).toEqual([null, null, null, null]);
    // A plain pest visit's own hints carry the band when the card's defaults did not load.
    expect(pestBandNote([crosscheck], { houseMix: true, dosageHints: { pestBand: { status: 'unread', note: 'why' } } })).toBe('why');
  });

  it('stays at the lowered strength when the gallons change on Fast Complete', () => {
    const product = { ...crosscheck, default_rate: '0.33-1', default_unit: 'fl_oz/gal' };
    const row = { productId: 'x', name: product.name, product, active: true, dimension: 'liquid' };
    const fourGallons = (pestBand) => {
      const [seeded] = applyPropertySizedPestRows([row], { dosageHints: { pestBand } });
      return gallonsPatch(seeded, perGallonOf(seeded, 'perimeter_spray'), { sprayedGallons: 4 }).totalAmount;
    };
    expect(fourGallons({ status: 'tested', galPer1000: 4, crosscheckPerGal: 0.25 })).toBe('1');
    // Not tested: the house mix, 2.5 fl oz in 4 gal.
    expect(fourGallons({ status: 'target', galPer1000: 1.5, crosscheckPerGal: 0.625 })).toBe('2.5');
  });

  it('untested, or a card that does not spray the band: as before', () => {
    expect(cardRateRow(pest({ status: 'target', crosscheckPerGal: 0.625 }), crosscheck).startRate).toBeUndefined();
    expect(mixRateFor(crosscheck, { cardDefaults: pest(undefined) })).toBe(0.625);
  });
});

it('a bed weed granule opens at the card rate, bed size and pounds; with no bed size the amount waits', () => {
  const start = (bedDose) => protocolCompletionDefaultSelections({ programKey: 'bed_weeds', source: 'protocol_visit', products: [{ id: 's', name: 'Stonewall', bedDose }] }, [{ id: 's', name: 'Stonewall' }], (product) => ({ productId: product.id }))[0];
  const dose = { ratePer1000: 4, maxPer1000: 8.01, areaSqFt: 1800, lb: 7.2 };
  expect(start(dose)).toMatchObject({ rateInput: '4', areaSqFt: '1800', totalAmount: '7.2', amountUnit: 'lb', maxLabelRatePer1000: 8.01, methodInput: 'granular_broadcast', bedDose: true });
  expect(start({ ...dose, areaSqFt: null, lb: null })).toMatchObject({ rateInput: '4', areaSqFt: '', totalAmount: '' });
});
