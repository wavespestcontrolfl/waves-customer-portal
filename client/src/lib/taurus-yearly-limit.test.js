import { describe, expect, it } from 'vitest';
import { pestDefaultMixSelections } from './pest-default-mix';
import {
  UNKNOWN_SELECTED_WARNING,
  applyTaurusYearlyLimit,
  isHighTaurusRate,
  isHouseTaurusAmount,
  isFoundationProduct,
  isTermiteTaurusExempt,
  productForVisit,
  taurusLeftOutLine,
  taurusOverLimitWarning,
  taurusYearlyNote,
  taurusYearlyOf,
  termiteMixNote,
} from './taurus-yearly-limit';

const CATALOG = [
  { id: 'n', name: 'Navigator SC', inventory_on_hand: 78 },
  { id: 't', name: 'Taurus SC', inventory_on_hand: 40 },
  { id: 'c', name: 'LESCO Crosscheck Plus' },
  { id: 's', name: 'LESCO 90/10 Nonionic Surfactant' },
];
const names = (selections) => selections.map(({ product }) => product.name);
const ROOM = { high: 1, low: 0, count: 1, eligible: true, eligibleHigh: true, year: 2027 };
const FULL = { high: 0, low: 4, count: 4, eligible: false, eligibleHigh: false, year: 2026 };
const TWO_HIGH = { high: 2, low: 0, count: 2, eligible: false, eligibleHigh: false, year: 2026 };
// A weaker mix would still fit, but ours is 0.06%.
const LOW_ONLY = { high: 0, low: 3, count: 3, eligible: true, eligibleHigh: false, year: 2027 };
const WITHOUT_TAURUS = ['LESCO Crosscheck Plus', 'LESCO 90/10 Nonionic Surfactant'];
const UNKNOWN_LINE = 'Skip Navigator and Taurus: yearly count unavailable.';

describe('applyTaurusYearlyLimit', () => {
  const mix = pestDefaultMixSelections(CATALOG);

  it('keeps the whole mix only when the home has room under the label', () => {
    expect(names(applyTaurusYearlyLimit(mix, ROOM))).toEqual(['Navigator SC', ...WITHOUT_TAURUS]);
  });

  it('leaves Navigator out when only a weaker application would fit, and the Taurus that is left the same way', () => {
    expect(names(applyTaurusYearlyLimit(mix, LOW_ONLY))).toEqual(WITHOUT_TAURUS);
    const taurusLeft = pestDefaultMixSelections(CATALOG.slice(1));
    expect(names(applyTaurusYearlyLimit(taurusLeft, ROOM))).toEqual(['Taurus SC', ...WITHOUT_TAURUS]);
    expect(names(applyTaurusYearlyLimit(taurusLeft, TWO_HIGH))).toEqual(WITHOUT_TAURUS);
  });

  it('leaves Taurus out when no application fits (4 at 0.03%, or the 0.06% scenarios), keeping Crosscheck and the surfactant', () => {
    expect(names(applyTaurusYearlyLimit(mix, FULL))).toEqual(WITHOUT_TAURUS);
    expect(names(applyTaurusYearlyLimit(mix, TWO_HIGH))).toEqual(WITHOUT_TAURUS);
  });

  it('leaves Taurus out when the answer is unknown (label eligibility not known)', () => {
    for (const unknown of [null, undefined, {}, { count: 1 }, { eligible: 'yes' }]) {
      expect(names(applyTaurusYearlyLimit(mix, unknown))).toEqual(WITHOUT_TAURUS);
    }
  });

  it('does not touch the amounts of the rows it keeps', () => {
    expect(applyTaurusYearlyLimit(mix, FULL).map((row) => row.totalAmount)).toEqual(mix.slice(1).map((row) => row.totalAmount));
  });
});

describe('taurusYearlyOf', () => {
  it('returns the server answer when it says whether another application fits, and unknown for anything else', () => {
    expect(taurusYearlyOf(ROOM)).toBe(ROOM);
    expect(taurusYearlyOf(FULL)).toBe(FULL);
    expect(taurusYearlyOf(null)).toBeNull();
    expect(taurusYearlyOf(undefined)).toBeNull();
    expect(taurusYearlyOf({ count: 2 })).toBeNull();
    expect(taurusYearlyOf({ eligible: 1 })).toBeNull();
  });
});

describe('notes', () => {
  it('names the count in the left-out line when the home has no room', () => {
    expect(taurusLeftOutLine(FULL)).toBe("Skip Navigator and Taurus: yearly label limit reached (4 this year).");
    expect(taurusLeftOutLine(TWO_HIGH)).toBe("Skip Navigator and Taurus: yearly label limit reached (2 this year).");
    expect(taurusLeftOutLine(ROOM)).toBeNull();
  });

  it('says the count is unavailable when it is unknown', () => {
    expect(taurusLeftOutLine(null)).toBe(UNKNOWN_LINE);
    expect(taurusLeftOutLine(undefined)).toBe(UNKNOWN_LINE);
  });

  it('warns on a manual Taurus when no application fits', () => {
    expect(taurusOverLimitWarning(FULL, [{ name: 'Navigator SC' }])).toBe("Over the label's yearly Navigator limit at this home.");
    expect(taurusOverLimitWarning(TWO_HIGH, [{ name: 'Navigator SC' }])).toBe("Over the label's yearly Navigator limit at this home.");
  });

  it('judges a manual Taurus row mixed above 0.4 fl_oz/gal (0.06%) by whether another 0.06% application fits', () => {
    // Three at 0.03%: another 0.03% fits, another 0.06% does not.
    const THREE_LOW = { high: 0, low: 3, count: 3, eligible: true, eligibleHigh: false, year: 2026 };
    const strong = { name: 'Navigator SC', rate: '0.8', rateUnit: 'fl_oz/gal' };
    expect(taurusOverLimitWarning(THREE_LOW, [strong])).toBe("Over the label's yearly Navigator limit at this home.");
    expect(taurusOverLimitWarning(THREE_LOW, [{ name: 'Navigator SC', rate: '0.4', rateUnit: 'fl_oz/gal' }])).toBeNull();
    expect(taurusOverLimitWarning(THREE_LOW, [{ name: 'Navigator SC', rate: '1.6', rateUnit: 'oz' }])).toBeNull();
    expect(taurusOverLimitWarning(THREE_LOW, [{ name: 'Navigator SC' }])).toBeNull();
    // Room for a 0.06% application (none at 0.03%, one 0.06%): the strong row is fine too.
    const ONE_HIGH = { high: 1, low: 0, count: 1, eligible: true, eligibleHigh: true, year: 2026 };
    expect(taurusOverLimitWarning(ONE_HIGH, [strong])).toBeNull();
    expect(taurusOverLimitWarning(ROOM, [strong])).toBeNull();
    expect(taurusOverLimitWarning(FULL, [strong])).toBe("Over the label's yearly Navigator limit at this home.");
    // The left-out line and the house-mix filter follow our own 0.06%.
    expect(taurusLeftOutLine(THREE_LOW)).toBe('Skip Navigator and Taurus: yearly label limit reached (3 this year).');
  });

  it('does not warn without Taurus selected, with room under the label, or with an unknown answer', () => {
    expect(taurusOverLimitWarning(FULL, [{ name: 'LESCO Crosscheck Plus' }])).toBeNull();
    expect(taurusOverLimitWarning(ROOM, [{ name: 'Navigator SC' }])).toBeNull();
    expect(taurusOverLimitWarning(null, [{ name: 'Navigator SC' }])).toBeNull();
    expect(taurusOverLimitWarning(FULL, undefined)).toBeNull();
  });

  it('shows the warning in place of the left-out line once Taurus is back on the list', () => {
    expect(taurusYearlyNote(FULL, [], { mixVisit: true })).toMatch(/^Skip Navigator and Taurus: yearly label limit reached/);
    expect(taurusYearlyNote(FULL, [{ name: 'Navigator SC' }], { mixVisit: true })).toMatch(/^Over the label's yearly Navigator limit/);
  });

  it('shows the left-out line on a house-mix visit with Taurus off the list, and keeps an unknown-history warning when Taurus is added manually', () => {
    expect(taurusYearlyNote(FULL, [])).toBeNull();
    expect(taurusYearlyNote(null, [], { mixVisit: true })).toBe(UNKNOWN_LINE);
    // Added by hand while the answer is unknown: keep a warn-only notice instead of silently clearing it.
    expect(taurusYearlyNote(null, [{ name: 'Navigator SC' }], { mixVisit: true })).toBe(UNKNOWN_SELECTED_WARNING);
    expect(taurusYearlyNote(null, [{ name: 'Navigator SC' }])).toBe(UNKNOWN_SELECTED_WARNING);
    expect(taurusYearlyNote(null, [{ name: 'Navigator SC' }], { countChecked: false })).toBeNull();
    expect(taurusYearlyNote(FULL, [{ name: 'Navigator SC' }], { service: { serviceKey: 'termite_liquid_perimeter', serviceType: 'Subterranean Termite Liquid Treatment' } })).toBeNull();
    // Combined pest + termite bait monitoring visits still enforce the perimeter pest warning.
    expect(taurusYearlyNote(FULL, [{ name: 'Navigator SC' }], { service: { serviceKey: 'pest_termite_bait_quarterly', serviceType: 'Pest Control + Termite Bait Monitoring (Quarterly)' } })).toMatch(/^Over the label's yearly Navigator limit/);
    expect(isTermiteTaurusExempt({ serviceKey: 'termite_slab_pretreat', serviceType: 'Termite Pre-Slab Treatment' })).toBe(true);
    expect(isTermiteTaurusExempt({ serviceKey: 'pest_termite_bait_quarterly', serviceType: 'Pest Control + Termite Bait Monitoring (Quarterly)' })).toBe(false);
    expect(isTermiteTaurusExempt({ serviceKey: 'termite_spot_treatment', serviceType: 'Termite Spot Treatment Service' })).toBe(true);
    expect(isTermiteTaurusExempt({ serviceType: 'Termite Spot Treatment Service' })).toBe(true);
    expect(isTermiteTaurusExempt({ serviceKey: 'termite_bait', serviceType: 'Termite Bait Station Monitoring' })).toBe(false);
    expect(taurusYearlyNote(ROOM, [], { mixVisit: true })).toBeNull();
  });

  it('exempts the two foam services by key and by name, and still judges a perimeter spray recorded on a termite visit', () => {
    for (const [serviceKey, serviceType] of [['foam_drill', 'Drill-and-Foam Termite'], ['foam_recurring', 'Recurring Foam Treatment']]) {
      expect(isTermiteTaurusExempt({ serviceKey })).toBe(true);
      expect(isTermiteTaurusExempt({ serviceType })).toBe(true);
    }
    for (const serviceType of ['Termite Foam Service', 'Recurring Termite Foam Service', 'Quarterly Recurring Termite Foam Service']) expect(isTermiteTaurusExempt({ serviceType })).toBe(true);
    const service = { serviceKey: 'termite_spot_treatment', serviceType: 'Termite Spot Treatment Service' };
    const row = (applicationMethod) => [{ name: 'Navigator SC', applicationMethod }];
    expect(taurusYearlyNote(FULL, row('spot_treatment'), { service })).toBeNull();
    expect(taurusYearlyNote(null, row('spot_treatment'), { service })).toBeNull();
    expect(taurusYearlyNote(FULL, [], { service, mixVisit: true })).toBeNull();
    expect(taurusYearlyNote(FULL, row('perimeter_spray'), { service })).toMatch(/^Over the label's yearly Navigator limit/);
    expect(taurusYearlyNote(null, row('perimeter_spray'), { service })).toMatch(/count is unavailable/);
  });
});

describe('Taurus SC and Termidor SC share the yearly count', () => {
  const SHARED = 'Navigator, Taurus and Termidor SC share one yearly count.';
  const OVER = "Over the label's yearly Navigator limit at this home.";

  it.each([
    [{ name: 'Taurus SC' }, true], [{ name: 'Termidor SC' }, false], [{ name: 'Renamed row', epaRegNumber: '7969-210' }, false],
  ])('warns about %j over the limit and says why; only Taurus also stands in for Navigator', (product, standsIn) => {
    expect(taurusYearlyNote(FULL, [product], { mixVisit: true })).toBe(`${OVER} ${SHARED}`);
    expect(taurusYearlyNote(null, [product], { mixVisit: true })).toBe(`${UNKNOWN_SELECTED_WARNING} ${SHARED}`);
    expect(taurusYearlyNote(ROOM, [product], { mixVisit: true })).toBeNull();
    expect(isFoundationProduct(product)).toBe(standsIn);
  });

  it('judges 0.06% Navigator by the 0.06% room, and leaves termite soil work alone', () => {
    const threeLow = { high: 0, low: 3, count: 3, eligible: true, eligibleHigh: false, year: 2026 };
    expect(taurusOverLimitWarning(threeLow, [{ name: 'Navigator SC', rate: '0.4', rateUnit: 'fl_oz/gal' }])).toBeNull();
    expect(taurusOverLimitWarning(threeLow, [{ name: 'Navigator SC', rate: '0.8', rateUnit: 'fl_oz/gal' }])).toBe(OVER);
    expect(taurusYearlyNote(FULL, [{ name: 'Termidor SC' }], { service: { serviceKey: 'termite_liquid_perimeter', serviceType: 'Subterranean Termite Liquid Treatment' } })).toBeNull();
  });

  it('does not take in the other fipronil products', () => {
    for (const product of [{ name: 'Termidor Foam', epaRegNumber: '499-563' }, { name: 'Termidor HE', epaRegNumber: '7969-329' }, { name: 'Navigator SCX' }, { name: 'x', epaRegNumber: '17969-210' }]) {
      expect(taurusOverLimitWarning(FULL, [product])).toBeNull();
    }
  });
});

describe('isFoundationProduct', () => {
  it('matches Navigator and Taurus by catalog name or EPA number, and not other products', () => {
    expect(isFoundationProduct({ name: 'Navigator SC' })).toBe(true);
    expect(isFoundationProduct({ name: 'Renamed row', epaRegNumber: '93182-23' })).toBe(true);
    expect(isFoundationProduct({ name: ' Taurus SC ' })).toBe(true);
    expect(isFoundationProduct({ productName: 'taurus sc' })).toBe(true);
    expect(isFoundationProduct({ name: 'CSI Fipronil 9.1 SC', epa_reg_number: '53883-279' })).toBe(true);
    expect(isFoundationProduct({ name: 'Renamed Fipronil', epaRegNumber: 'EPA 53883-279' })).toBe(true);
    expect(isFoundationProduct({ name: 'LESCO Crosscheck Plus', epa_reg_number: '10404-120' })).toBe(false);
    expect(isFoundationProduct(null)).toBe(false);
  });
});

describe('isHighTaurusRate (the same rule the server applies to a saved ledger row)', () => {
  it('lets a fl_oz/gal rate decide when the row has one', () => {
    expect(isHighTaurusRate({ rate: '0.8', rateUnit: 'fl_oz/gal' })).toBe(true);
    expect(isHighTaurusRate({ rate: '0.4', rateUnit: 'fl_oz/gal', totalAmount: 3.2, amountUnit: 'fl_oz' })).toBe(false);
  });

  it('reads a bare oz rate or an amount above the 1.6 fl oz house mix as the old 0.06% tank', () => {
    expect(isHighTaurusRate({ rate: '3.2', rateUnit: 'oz' })).toBe(true);
    expect(isHighTaurusRate({ rate: '1.6', rateUnit: 'oz', totalAmount: 3.2, amountUnit: 'fl_oz' })).toBe(true);
    expect(isHighTaurusRate({ totalAmount: 3.2 })).toBe(true);
    expect(isHighTaurusRate({ rate: '1.6', rateUnit: 'oz', totalAmount: 1.6, amountUnit: 'fl_oz' })).toBe(false);
    expect(isHighTaurusRate({ totalAmount: 3.2, amountUnit: 'g' })).toBe(false);
    expect(isHighTaurusRate({ name: 'Taurus SC' })).toBe(false);
  });

  it('reads an oz/gal rate like fl_oz/gal, and converts a teaspoon amount to fl oz first', () => {
    expect(isHighTaurusRate({ rate: '0.8', rateUnit: 'oz/gal' })).toBe(true);
    expect(isHighTaurusRate({ rate: '0.4', rateUnit: 'oz/gal', totalAmount: 3.2, amountUnit: 'fl_oz' })).toBe(false);
    expect(isHighTaurusRate({ totalAmount: 19.2, amountUnit: 'tsp' })).toBe(true);
    expect(isHighTaurusRate({ totalAmount: 9.6, amountUnit: 'tsp' })).toBe(false);
    expect(isHighTaurusRate({ rate: 9.6, rateUnit: 'tsp' })).toBe(false);
  });

  it('converts a gallon or mL amount to fl oz like the fl oz entry it equals, as the server does', () => {
    expect(isHighTaurusRate({ totalAmount: 0.025, amountUnit: 'gal' })).toBe(true); // 3.2 fl oz
    expect(isHighTaurusRate({ totalAmount: 0.0125, amountUnit: 'gal' })).toBe(false); // 1.6 fl oz
    expect(isHighTaurusRate({ rate: 0.025, rateUnit: 'gal' })).toBe(true);
    expect(isHighTaurusRate({ totalAmount: 94.6, amountUnit: 'ml' })).toBe(true);
    expect(isHighTaurusRate({ rate: '23.7', rateUnit: 'ml/gal' })).toBe(true); // 0.8 fl oz/gal
    // 0.0125 gal entered is saved as 0.013 gal (the ledger keeps 3 decimals): both read as the house mix.
    expect(isHighTaurusRate({ totalAmount: 0.013, amountUnit: 'gal' })).toBe(false);
    expect(isHouseTaurusAmount(3.6, 'tsp')).toBe(true);
    expect(isHouseTaurusAmount(0.6)).toBe(true);
    expect(isHouseTaurusAmount(0.3, 'fl_oz')).toBe(false);
    expect(isHouseTaurusAmount(3.2, 'fl_oz')).toBe(false);
  });

  it("reads a reopened recap's ledger dilution first, as the count does", () => {
    expect(isHighTaurusRate({ rate: '1.6', rateUnit: 'oz', dilution: '0.06%' })).toBe(true);
    expect(isHighTaurusRate({ rate: '0.8', rateUnit: 'fl_oz/gal', dilution: '0.03%' })).toBe(false);
    expect(isHighTaurusRate({ rate: '0.8', rateUnit: 'fl_oz/gal', dilution: '0.4 fl oz/gal' })).toBe(true);
  });

  it("reads a reopened recap's application date: before the 0.03% ruling, the old mix counts as 0.06%", () => {
    const oldSheet = { rate: '0.2', rateUnit: 'fl_oz/gal', totalAmount: 4, amountUnit: 'fl_oz' };
    expect(isHighTaurusRate({ ...oldSheet, applicationDate: '2026-11-12' })).toBe(true);
    expect(isHighTaurusRate(oldSheet)).toBe(false);
    expect(isHighTaurusRate({ rate: '1.6', rateUnit: 'oz', applicationDate: '2026-10-01' })).toBe(true);
    expect(isHighTaurusRate({ rate: '1.6', rateUnit: 'oz', applicationDate: '2026-11-20' })).toBe(false);
    expect(isHighTaurusRate({ rate: '0.4', rateUnit: 'fl_oz/gal', totalAmount: 1.6, amountUnit: 'fl_oz', applicationDate: '2026-11-19' })).toBe(false);
    // The house mix is 0.06% again from 2027-01-02, so 0.6 fl oz with no strength on it is a 0.06% application.
    expect(isHighTaurusRate({ totalAmount: 0.6, amountUnit: 'fl_oz', applicationDate: '2027-01-01' })).toBe(false);
    expect(isHighTaurusRate({ totalAmount: 0.6, amountUnit: 'fl_oz', applicationDate: '2027-01-02' })).toBe(true);
    expect(isHighTaurusRate({ rate: '0.4', rateUnit: 'fl_oz/gal', applicationDate: '2027-01-02' })).toBe(false);
  });

  it("dates a row being entered by the server's strongHouseMix; a ledger row's own date wins", () => {
    expect(isHighTaurusRate({ rate: '1.6', rateUnit: 'oz' }, { strongHouseMix: true })).toBe(true);
    expect(isHighTaurusRate({ rate: '1.6', rateUnit: 'oz' })).toBe(false);
    expect(isHighTaurusRate({ rate: '1.6', rateUnit: 'oz', applicationDate: '2026-11-20' }, { strongHouseMix: true })).toBe(false);
    // A visit dated before the ruling at 1.6 oz, after three 0.03% applications: the count will read 0.06%, so it warns.
    const threeLow = { high: 0, low: 3, count: 3, eligible: true, eligibleHigh: false, year: 2026 };
    const row = [{ name: 'Navigator SC', rate: '1.6', rateUnit: 'oz' }];
    expect(taurusOverLimitWarning({ ...threeLow, strongHouseMix: true }, row)).toBe("Over the label's yearly Navigator limit at this home.");
    expect(taurusOverLimitWarning({ ...threeLow, strongHouseMix: false }, row)).toBeNull();
    // The house mix's 0.4 fl oz/gal row stays 0.03% on that day too.
    expect(taurusOverLimitWarning({ ...threeLow, strongHouseMix: true }, [{ name: 'Navigator SC', rate: '0.4', rateUnit: 'fl_oz/gal', totalAmount: 1.6, amountUnit: 'fl_oz' }])).toBeNull();
  });

  it('reads a per-100-gallon rate as fl oz per gallon, as the server does', () => {
    expect(isHighTaurusRate({ rate: '80', rateUnit: 'fl_oz/100gal' })).toBe(true);
    expect(isHighTaurusRate({ rate: 80, rateUnit: 'oz/100gal' })).toBe(true);
    expect(isHighTaurusRate({ rate: '40', rateUnit: 'fl_oz/100gal', totalAmount: 3.2, amountUnit: 'fl_oz' })).toBe(false);
  });

  it('warns when a 3.2 oz edit is made after three 0.03% applications (no 0.06% slot left after them)', () => {
    const threeLow = { high: 0, low: 3, count: 3, eligible: true, eligibleHigh: false, year: 2026 };
    expect(taurusOverLimitWarning(threeLow, [{ name: 'Navigator SC', rate: '1.6', rateUnit: 'oz' }])).toBeNull();
    expect(taurusOverLimitWarning(threeLow, [{ name: 'Navigator SC', rate: '3.2', rateUnit: 'oz' }])).toBe("Over the label's yearly Navigator limit at this home.");
  });
});

describe('termite mix strength', () => {
  const soil = { serviceType: 'Termite Trenching' };
  const row = (rate, applicationMethod, name = 'Navigator SC', rateUnit = 'fl_oz/gal') => [{ name, rate, rateUnit, applicationMethod }];

  it('starts spot and foam work at 0.06% by the saved service key alone, and a keyless Liquid Termite Perimeter as soil work', () => {
    const start = (service) => { const p = productForVisit({ name: 'Taurus SC', default_rate: '0.4-0.8' }, service); return [p.default_rate, p.application_method]; };
    for (const service_key_snapshot of ['foam_drill', 'foam_recurring', 'termite_spot_treatment']) expect(start({ service_key_snapshot })).toEqual(['0.8', 'spot_treatment']);
    expect(start({ serviceType: 'Liquid Termite Perimeter' })).toEqual(['0.8-1.6', 'soil_drench']);
    for (const serviceType of ['Termite Pretreatment Service', 'Slab Pre-Treat Termite Service']) expect(start({ serviceType })).toEqual(['0.8-1.6', 'soil_drench']);
    expect(start({ serviceKey: 'termite_liquid', serviceType: 'Termite Liquid Treatment + 1-Year Bond' })).toEqual(['0.8-1.6', 'soil_drench']);
    for (const serviceType of ['Termite Bond Renewal', 'Quarterly Termite Bait Station + Termite Bond Service']) expect(start({ serviceType })).toEqual(['0.4-0.8', undefined]);
    expect(start({ serviceType: 'Quarterly Pest + Termite Bait Station Service' })).toEqual(['0.4-0.8', undefined]);
  });

  it('warns above 0.125% on soil and above 0.06% on spot and foam work, by the row\u2019s own method', () => {
    expect(termiteMixNote(soil, row('1.6', 'soil_drench'))).toBeNull();
    expect(termiteMixNote(soil, row('1.7', 'soil_drench'))).toMatch(/over 1\.6 fl oz per gallon \(0\.125%\)/);
    for (const name of ['Taurus SC', 'Navigator SC', 'Termidor SC']) expect(termiteMixNote(soil, row('1.6', 'spot_treatment', name))).toMatch(new RegExp(`^${name} is over 0\\.8 fl oz`));
    expect(termiteMixNote(soil, row('0.8', 'spot_treatment'))).toBeNull();
    expect(termiteMixNote(soil, row('10', 'spot_treatment', 'Taurus SC', 'tsp/gal'))).toMatch(/over 0\.8/);
    expect(termiteMixNote(soil, row('', 'spot_treatment'))).toBeNull();
    expect(termiteMixNote(soil, row('2', 'spot_treatment', 'Bifen IT'))).toBeNull();
    expect(termiteMixNote({ serviceType: 'Quarterly Pest Control' }, row('2', 'perimeter_spray'))).toBeNull();
  });
});
