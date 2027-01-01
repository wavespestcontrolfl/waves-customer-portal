'use strict';

// A card's `mixRates` rows feed the Mix Amounts table on the Protocols tab. Each row holds one per-gallon rate; the
// screen multiplies it for each sprayer. A row must never disagree with the rate the same card already declares for
// the close-out (lineMeta.labelRatePerGallon / tankRatePerGallon).
const protocols = require('../config/protocols.json');

const SPRAYERS = new Set(['bg_1_gal', 'mist_blower_3_7_gal', 'flowzone_4_gal', 'rig_100_gal', 'tank_110_2']);
const UNITS = new Set(['fl oz', 'g', 'oz']);

function cards() {
  const out = [];
  for (const [program, data] of Object.entries(protocols)) {
    for (const visit of data?.visits || []) {
      if (visit.mixRates) out.push({ program, visit });
    }
  }
  return out;
}

describe('protocol card mix rates', () => {
  test('cards carry mix rates', () => {
    const keys = cards().map(({ program, visit }) => `${program}/${visit.visit}`);
    expect(keys).toEqual(expect.arrayContaining([
      'pest/1', 'pest/3', 'cockroach/1', 'flea/1', 'bed_bug/2',
      'mosquito/1', 'mosquito/2', 'mosquito/3', 'mosquito/4',
      'termite/3', 'area_addon/1', 'area_addon/2', 'area_addon/3', 'area_addon/4', 'area_addon/5',
      'palm_injection/2',
    ]));
  });

  test('every row is a per-gallon rate with sprayers, or a direct dose', () => {
    for (const { program, visit } of cards()) {
      expect(Array.isArray(visit.mixRates)).toBe(true);
      for (const row of visit.mixRates) {
        const at = `${program}/${visit.visit} ${row.product}`;
        expect(typeof row.product).toBe('string');
        expect(row.product.length).toBeGreaterThan(2);
        expect(typeof row.where).toBe('string');
        if (row.perGallon) {
          expect([at, row.perGallon.amount > 0]).toEqual([at, true]);
          expect([at, UNITS.has(row.perGallon.unit)]).toEqual([at, true]);
          if (row.perGallon.amountMax != null) expect(row.perGallon.amountMax).toBeGreaterThan(row.perGallon.amount);
          expect([at, row.sprayers.length > 0 && row.sprayers.every((key) => SPRAYERS.has(key))]).toEqual([at, true]);
          // How much ground a tank covers: the row's own words, or each tank's (`tankUse`); a partner goes at its lead's.
          expect([at, typeof (row.sprayVolume || row.tankUse?.[4] || row.mixedWith)]).toEqual([at, 'string']);
        } else {
          expect([at, typeof row.dose]).toEqual([at, 'string']);
          expect(row.sprayers).toBeUndefined();
        }
        // A pesticide row names its registration; surfactants and non-EPA nutrient injections have none.
        if (!/surfactant/i.test(row.product) && !row.nonPesticide) expect([at, /^\d+-\d+$/.test(row.epa)]).toEqual([at, true]);
      }
    }
  });

  test('a row agrees with the rate the card declares for the close-out', () => {
    let compared = 0;
    for (const { program, visit } of cards()) {
      for (const meta of Object.values(visit.lineMeta || {})) {
        const declared = meta.labelRatePerGallon || meta.tankRatePerGallon;
        if (!declared) continue;
        for (const hint of meta.catalogProductHints || []) {
          const row = visit.mixRates.find((r) => r.perGallon && (r.product === hint || r.product.startsWith(hint) || hint.startsWith(r.product)));
          if (!row) continue;
          compared += 1;
          const at = `${program}/${visit.visit} ${row.product}`;
          expect([at, row.perGallon.amount]).toEqual([at, Number(declared.amount)]);
          expect([at, row.perGallon.unit.replace(' ', '_')]).toEqual([at, String(declared.unit).replace(' ', '_')]);
          if (declared.epa) expect([at, row.epa]).toEqual([at, declared.epa]);
        }
      }
    }
    expect(compared).toBeGreaterThanOrEqual(6);
  });

  test('label caps that the rate must respect', () => {
    const row = (program, num, product) => protocols[program].visits.find((v) => v.visit === num).mixRates.find((r) => r.product === product);
    // Crosscheck Plus: no more than 1 fl oz per 1,000 sq ft; the band goes out at 1.5625 gal per 1,000 sq ft.
    expect(row('pest', 1, 'LESCO Crosscheck Plus').perGallon.amount * 1.5625).toBeLessThanOrEqual(1);
    // The foundation at 0.06% (0.8 fl oz per gal) is two a year (owner 2027-01-01).
    expect(row('pest', 1, 'Navigator SC').perGallon.amount).toBe(0.8);
    // Termite trenching is never weaker than 0.06% (0.8 fl oz per gal).
    expect(row('termite', 3, 'Termidor SC').perGallon.amount).toBe(0.8);
    expect(row('termite', 3, 'Navigator SC').perGallon.amount).toBe(0.8);
    // Pre-slab soil goes out of Tank #2 with the Udor, a coarse tip and under 25 psi (owner 2026-12-27; both labels); trenching does not change.
    for (const [product, trench] of [['Termidor SC', 'Termidor SC'], ['Taurus SC', 'Navigator SC']]) {
      expect(row('termite', 7, product).sprayers).toEqual(['tank_110_2']);
      expect(row('termite', 3, trench).sprayers).toEqual(['flowzone_4_gal', 'tank_110_2']);
    }
    expect(protocols.termite.visits.find((v) => v.visit === 7).notes).toMatch(/^Spray the soil with the Udor on Tank #2: coarse tip, under 25 PSI at the nozzle/);
    // Every mosquito spray goes out of the Invatech, never the FlowZone (owner 2026-12-26).
    // Antapex and Gentrol never go in the 4 gal FlowZone, nor what shares their tank (owner 2026-12-26).
    const inside = Object.values(protocols).flatMap((program) => program?.visits || []).flatMap((visit) => visit.mixRates || []).filter((mix) => /antapex|gentrol/i.test(mix.product));
    expect(inside.length).toBeGreaterThan(8);
    for (const mix of [...inside, row('flea', 1, 'Tekko Pro IGR'), row('cockroach', 1, 'Tekko Pro IGR')]) expect(mix.sprayers).toEqual(['bg_1_gal']);
    expect(row('mosquito', 1, 'Adjourn SC').sprayers).toEqual(['mist_blower_3_7_gal']);
    expect(row('mosquito', 1, 'Tekko Pro IGR').sprayers).toEqual(['mist_blower_3_7_gal']);
    expect(row('mosquito', 4, 'LESCO Crosscheck Plus').sprayers).toEqual(['mist_blower_3_7_gal']);
    // Area add-on 5 (Roundup QuikPro SC) matches EPA 432-1532 at 16 fl oz/gal.
    expect(row('area_addon', 5, 'Roundup QuikPro SC')).toMatchObject({ perGallon: { amount: 16, unit: 'fl oz' }, epa: '432-1532' });
    // Palm injection visit 2 stays assessment-only reference dosing with no food-palm use.
    const palmRows = protocols.palm_injection.visits.find((v) => v.visit === 2).mixRates;
    expect(palmRows).toHaveLength(6);
    expect(palmRows.every((r) => !r.perGallon && /assessment-only reference/i.test(r.dose))).toBe(true);
    expect(row('palm_injection', 2, 'Arborjet Arbor OTC Fungicide 5 oz').limit).toMatch(/non-food palms only/i);
    // Owner 2026-12-28: no Arbor-OTC on coconut palms until the office confirms the label. No line may list coconut as one of its palms.
    const coconut = 'No Arbor-OTC on coconut palms until the office confirms the label.';
    for (const visit of [2, 4]) expect(row('palm_injection', visit, 'Arborjet Arbor OTC Fungicide 5 oz').limit).toContain(coconut);
    const mainService = protocols.palm_injection.notes.find((line) => line.startsWith('Main service: Arbor-OTC'));
    expect(mainService).toContain(coconut);
    expect(mainService.replace(coconut, '')).not.toMatch(/coconut/i);
  });

  // Owner 2026-12-26: the label (EPA 100-1483) starts cockroaches at 2.3 lb on the Mole Cricket Bait version and 1.15 lb on the
  // Insect Granular Bait one, so 2.3 is a label rate on either bag.
  test('the palmetto bug bait is a labeled cockroach rate and names the yearly limit', () => {
    const bait = protocols.cockroach.visits.find((v) => v.visit === 2).mixRates.find((r) => r.product === 'Advion Insect Granule');
    expect(bait).toMatchObject({ dose: '2.3 lb per 1,000 sq ft', epa: '100-1483' });
    expect(bait.limit).toMatch(/^4\.6 lb per 1,000 sq ft per calendar year/);
  });
});
