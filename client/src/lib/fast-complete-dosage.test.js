import { describe, expect, it } from 'vitest';
import {
  applyPropertySizedPestRows,
  pestGallonsPatches,
  productSizingBadge,
  servicedOrActiveStationCount,
  suggestedSpecialtyDose,
  suggestedStationBaitDose,
  suggestedTreeShrubDose,
} from './fast-complete-dosage';

describe('suggestedSpecialtyDose', () => {
  it('computes a mosquito plan’s single product at a gallon per 1,000 sq ft, and nothing on a visit with no spray', () => {
    const dose = (name, mix) => suggestedSpecialtyDose({ name }, { programKey: 'mosquito', dosageHints: { mosquitoAreaSqft: 1600, mosquitoAreaEstimated: true, mix }, propertySizedAutofill: true });
    expect(dose('LESCO Crosscheck Plus', 'bifenthrin')).toEqual({ amount: '1.6', unit: 'fl_oz', label: '~1.6 gal · 1,600 sq ft (estimate)' });
    expect(dose('Adjourn SC', 'polyzone')).toMatchObject({ amount: '1.2' });
    expect([dose('Tekko Pro IGR', 'polyzone'), dose('Adjourn SC', 'none'), dose('LESCO Crosscheck Plus', 'callback')]).toEqual([null, null, null]);
  });

  it('computes Mosquito Polyzone (1.1 fl oz/gal) and Tekko Pro (1.0 fl oz/gal) from reviewed or Estimated area', () => {
    const reviewed = { mosquitoAreaSqft: 3000, mosquitoAreaEstimated: false };
    expect(suggestedSpecialtyDose({ name: 'Adjourn SC' }, { programKey: 'mosquito', dosageHints: reviewed }))
      .toEqual({ amount: '2.2', unit: 'fl_oz', label: '~2 gal · 3,000 sq ft' });
    expect(suggestedSpecialtyDose({ name: 'Tekko Pro IGR' }, { programKey: 'mosquito', dosageHints: reviewed }))
      .toEqual({ amount: '2', unit: 'fl_oz', label: '~2 gal · 3,000 sq ft' });

    const estimated = { mosquitoAreaSqft: 450, mosquitoAreaEstimated: true };
    expect(suggestedSpecialtyDose({ name: 'Adjourn SC' }, { programKey: 'mosquito', dosageHints: estimated }))
      .toEqual({ amount: '0.3', unit: 'fl_oz', label: '~0.3 gal · 450 sq ft (estimate)' });

    expect(suggestedSpecialtyDose({ name: 'Adjourn SC' }, { programKey: 'mosquito', dosageHints: { mosquitoAreaSqft: null } }))
      .toBeNull();
  });

  it('computes standalone Fire Ant Topchoice (2 lb/1,000 sf, never rounded up) and Tick (Crosscheck 0.5 + Tekko 0.66)', () => {
    expect(suggestedSpecialtyDose(
      { name: 'Topchoice Granular Insecticide' },
      { programKey: 'pest', visitReason: 'fire_ant_service', dosageHints: { lawnSqft: 6200, lawnSqftEstimated: false } },
    )).toEqual({ amount: '12.4', unit: 'lb', label: '2 lb/1k · 6,200 sq ft' });

    expect(suggestedSpecialtyDose(
      { name: 'Topchoice Granular Insecticide' },
      { programKey: 'pest', visitReason: 'fire_ant_service', dosageHints: { lawnSqft: 100, lawnSqftEstimated: true } },
    )).toEqual({ amount: '0.2', unit: 'lb', label: '2 lb/1k · 100 sq ft (estimate)' });

    expect(suggestedSpecialtyDose(
      { name: 'LESCO Crosscheck Plus' },
      { programKey: 'pest', visitReason: 'tick_service', dosageHints: { lawnSqft: 2500, lawnSqftEstimated: false } },
    )).toEqual({ amount: '1.25', unit: 'fl_oz', label: '~2.5 gal · 2,500 sq ft' });
    expect(suggestedSpecialtyDose(
      { name: 'Tekko Pro IGR' },
      { programKey: 'pest', visitReason: 'tick_service', dosageHints: { lawnSqft: 2500, lawnSqftEstimated: false }, propertySizedAutofill: true },
    )).toEqual({ amount: '1.65', unit: 'fl_oz', label: '~2.5 gal · 2,500 sq ft' });
  });
});

describe('suggestedTreeShrubDose & bait dosage', () => {
  it('computes Snapshot 1 cup/100 sq ft, 13-0-13 0.75 lb/100 sf max cap, and Palm 1.5/3.0 lb helper', () => {
    expect(suggestedTreeShrubDose({ name: 'Snapshot 2.5 TG' }, { bedSqft: 2000 }))
      .toEqual({ amount: '6.8', unit: 'lb', label: '1 cup/100 sq ft · 2,000 sq ft bed' });

    expect(suggestedTreeShrubDose({ name: 'LESCO 13-0-13 60% PolyPlus', areaValue: '800' }, { bedSqft: 2000 }))
      .toEqual({ amount: '6', unit: 'lb', label: '0.75 lb/100 sq ft max · 800 sq ft' });
    // Rounds down at 0.01 lb precision so suggestions never exceed 0.75 lb/100 sq ft.
    expect(suggestedTreeShrubDose({ name: 'LESCO 13-0-13 60% PolyPlus', areaValue: '500' }, { bedSqft: 2000 }))
      .toEqual({ amount: '3.75', unit: 'lb', label: '0.75 lb/100 sq ft max · 500 sq ft' });
    expect(suggestedTreeShrubDose({ name: 'LESCO 13-0-13 60% PolyPlus', areaValue: '50' }, { bedSqft: 2000 }))
      .toEqual({ amount: '0.37', unit: 'lb', label: '0.75 lb/100 sq ft max · 50 sq ft' });
    expect(suggestedTreeShrubDose({ name: 'LESCO 13-0-13 60% PolyPlus', areaValue: '1' }, { bedSqft: 2000 }))
      .toBeNull();

    expect(suggestedTreeShrubDose({ name: 'LESCO 8-0-12 Palm & Tropical', dimension: 'weight', product: { category: 'fertilizer', formulation: 'granular' } }, { palmCount: '5', palmLarge: '2' }))
      .toEqual({ amount: '7', unit: 'lb', label: '5 palms (0.5 lb small / 1 lb medium / 2 lb large)' });
    expect(suggestedTreeShrubDose({ name: 'Arborjet Palm-Jet Palm Nutrition', dimension: 'liquid', product: { category: 'micronutrient', formulation: 'liquid' } }, { palmCount: '5', palmLarge: '2' }))
      .toBeNull();

    expect(suggestedTreeShrubDose({ name: 'LESCO 8-0-12 Palm & Tropical' }, { lastPalms: { count: 3, large: 1 } }))
      .toEqual({ amount: '4', unit: 'lb', label: '3 palms (0.5 lb small / 1 lb medium / 2 lb large)' });
    // The sizes saved on the property, unless another total is typed.
    const palmSizes = { small: 2, medium: 1, large: 0 };
    expect(suggestedTreeShrubDose({ name: 'LESCO 8-0-12 Palm & Tropical' }, { palmSizes, palmCount: '3' }).amount).toBe('2');
    const palmFeed = (context) => suggestedTreeShrubDose({ name: 'LESCO 8-0-12 Palm & Tropical' }, context);
    expect(palmFeed({ palmSizes, palmCount: '4' }).amount).toBe('3');
    // A typed large count is used even when the total is the saved one.
    const threeMedium = { small: 0, medium: 3, large: 0 };
    expect(palmFeed({ palmSizes: threeMedium, palmCount: '3', palmLarge: '3' }).amount).toBe('6');
    expect(palmFeed({ palmSizes: { small: 0, medium: 1, large: 2 }, palmCount: '3', palmLarge: '0' }).amount).toBe('3');
    // Saved as no palms: an older count never brings a dose back, a typed one does.
    const noPalms = { small: 0, medium: 0, large: 0 };
    expect(palmFeed({ palmSizes: noPalms, lastPalms: { count: 3, large: 1 } })).toBeNull();
    expect(palmFeed({ palmSizes: noPalms, palmCount: '2' }).amount).toBe('2');
  });

  it('computes Trelona 2 cartridges per serviced/activity station', () => {
    const count = servicedOrActiveStationCount([['s1', 'ok'], ['s2', 'activity'], ['s3', 'serviced']]);
    expect(count).toBe(2);
    expect(suggestedStationBaitDose(
      { productId: 'trelona-cart' },
      { productId: 'trelona-cart', perStation: 2, unit: 'each' },
      count,
    )).toEqual({ amount: '4', unit: 'each', label: '2 serviced/active × 2' });
  });

  const mix = [
    { productId: 't1', name: 'Navigator SC', active: true, totalAmount: '0.6', amountUnit: 'fl_oz' },
    { productId: 'c1', name: 'LESCO Crosscheck Plus', active: true, totalAmount: '1.25', amountUnit: 'fl_oz' },
  ];

  it('gives Navigator and Crosscheck their own tanks, sized by the feet around the home', () => {
    const hints = { homeSqft: 2500, linearFtPerimeter: 265 };
    const sized = applyPropertySizedPestRows(mix, { propertySizedAutofill: true, dosageHints: hints });
    expect(sized[0]).toMatchObject({ totalAmount: '0.6', rateInput: '0.8', rateUnitOverride: 'fl_oz/gal' });
    expect(sized[1]).toMatchObject({ totalAmount: '1.406', amountUnit: 'fl_oz', rateInput: '0.625', rateUnitOverride: 'fl_oz/gal', rateAutoSized: true });
    expect(productSizingBadge({ houseMix: true, rows: sized, dosageHints: hints })).toEqual({
      text: 'Auto · Navigator ¾ gal, then Crosscheck 2¼ gal · Home 2,500 sq ft · 265 ft around',
      tank: 'Navigator ¾ gal, then Crosscheck 2¼ gal', size: 'Home 2,500 sq ft · 265 ft around', unknown: false,
    });
    expect(productSizingBadge({ houseMix: true, rows: [{ ...sized[0], active: false }, sized[1]], dosageHints: hints }).tank).toBe('Crosscheck 2¼ gal');
    // Until Navigator is in stock the sheet opens on the Taurus that is left, and the badge names it.
    expect(productSizingBadge({ houseMix: true, rows: [{ ...sized[0], name: 'Taurus SC' }, sized[1]], dosageHints: hints }).tank).toBe('Taurus ¾ gal, then Crosscheck 2¼ gal');
    expect(productSizingBadge({ houseMix: true, rows: [{ ...sized[0], totalAmount: '0.9' }, sized[1]], dosageHints: hints }).tank).toBe('Custom');
  });

  it('opens on planned gallons and never says they were sprayed', () => {
    for (const ctx of [{ propertySizedAutofill: true, dosageHints: { linearFtPerimeter: 265 } }, {}]) {
      for (const row of applyPropertySizedPestRows(mix, ctx)) {
        expect(row.plannedGallons).toBeGreaterThan(0);
        expect(row.sprayedGallons || '').toBe('');
      }
    }
  });

  it('works out a whole tank from the gallons tapped, and goes back to the plan when they are cleared', () => {
    const surfactant = { productId: 's1', name: 'LESCO 90/10 Nonionic Surfactant', active: true, totalAmount: '0.125', amountUnit: 'fl_oz' };
    const rows = applyPropertySizedPestRows([...mix, surfactant]);
    const tapped = pestGallonsPatches(rows, 'crosscheck', { sprayedGallons: 4, gallonsOther: false });
    expect(Object.keys(tapped)).toEqual(['c1', 's1']);
    expect(tapped.c1).toMatchObject({ sprayedGallons: 4, totalAmount: '2.5', amountPicked: true, rateInput: '0.625', rateUnitOverride: 'fl_oz/gal' });
    expect(tapped.s1).toMatchObject({ sprayedGallons: 4, totalAmount: '0.25' });
    expect(tapped.s1).not.toHaveProperty('rateInput');
    expect(pestGallonsPatches(rows, 'crosscheck', { sprayedGallons: '', gallonsOther: true }).c1.totalAmount).toBe('1.25');
    const stronger = rows.map((row) => (row.productId === 't1' ? { ...row, rateInput: '0.8', rateUnitOverride: 'fl_oz/gal', rateAutoSized: false } : row));
    expect(pestGallonsPatches(stronger, 'taurus', { sprayedGallons: 1 }).t1).toEqual({ sprayedGallons: 1, totalAmount: '0.8', amountUnit: 'fl_oz', amountPicked: true, amountTyped: false, amountFilled: '', workedGallons: null });
    for (const amountUnit of ['fl_oz', 'tsp']) {
      const small = rows.map((row) => ({ ...row, amountUnit }));
      expect(Number(pestGallonsPatches(small, 'crosscheck', { sprayedGallons: 0.25 }).s1.totalAmount)).toBeCloseTo(amountUnit === 'tsp' ? 0.09 : 0.015, 2);
    }
    // A rate typed in bare oz is no strength per gallon: the known one stands, with its unit.
    const bare = stronger.map((row) => ({ ...row, rateUnitOverride: null }));
    expect(pestGallonsPatches(bare, 'taurus', { sprayedGallons: 2 }).t1).toMatchObject({ totalAmount: '1.6', rateInput: '0.8', rateUnitOverride: 'fl_oz/gal' });
    // Switched off when the gallons are tapped, it comes back on with them.
    const off = rows.map((row) => (row.productId === 's1' ? { ...row, active: false } : row));
    expect(pestGallonsPatches(off, 'crosscheck', { sprayedGallons: 4 }).s1).toMatchObject({ sprayedGallons: 4, totalAmount: '0.25' });
  });

  it('keeps the per-gallon strengths when the home size is unknown (never the lawn 0.5 rate)', () => {
    const unknown = applyPropertySizedPestRows(mix, { propertySizedAutofill: true, dosageHints: { homeSqft: null } });
    expect(unknown[1]).toMatchObject({ totalAmount: '1.25', rateInput: '0.625', rateUnitOverride: 'fl_oz/gal', rateAutoSized: true });
    expect(productSizingBadge({ houseMix: true, rows: unknown, dosageHints: { homeSqft: null } })).toEqual({ text: 'Default · size unknown', unknown: true });
  });
});
