import { describe, expect, it } from 'vitest';
import {
  applyPropertySizedPestRows,
  largeHomePestChip,
  pestTankTierForProperty,
  productSizingBadge,
  servicedOrActiveStationCount,
  suggestedSpecialtyDose,
  suggestedStationBaitDose,
  suggestedTreeShrubDose,
} from './fast-complete-dosage';

describe('suggestedSpecialtyDose', () => {
  it('computes Mosquito Polyzone (1.1 fl oz/gal) and Tekko Pro (1.0 fl oz/gal) from reviewed or Estimated area', () => {
    const reviewed = { mosquitoAreaSqft: 3000, mosquitoAreaEstimated: false };
    expect(suggestedSpecialtyDose({ name: 'Suspend Polyzone' }, { programKey: 'mosquito', dosageHints: reviewed }))
      .toEqual({ amount: '2.2', unit: 'fl_oz', label: '~2 gal · 3,000 sq ft' });
    expect(suggestedSpecialtyDose({ name: 'Tekko Pro IGR' }, { programKey: 'mosquito', dosageHints: reviewed }))
      .toEqual({ amount: '2', unit: 'fl_oz', label: '~2 gal · 3,000 sq ft' });

    const estimated = { mosquitoAreaSqft: 450, mosquitoAreaEstimated: true };
    expect(suggestedSpecialtyDose({ name: 'Suspend Polyzone' }, { programKey: 'mosquito', dosageHints: estimated }))
      .toEqual({ amount: '0.6', unit: 'fl_oz', label: '~0.5 gal · 450 sq ft (Estimated)' });

    expect(suggestedSpecialtyDose({ name: 'Suspend Polyzone' }, { programKey: 'mosquito', dosageHints: { mosquitoAreaSqft: null } }))
      .toBeNull();
  });

  it('computes standalone Fire Ant Topchoice (2 lb/1,000 sf, min 0.5 lb) and Tick (Crosscheck 1.0 + Tekko 1.0)', () => {
    expect(suggestedSpecialtyDose(
      { name: 'Topchoice Granular Insecticide' },
      { programKey: 'pest', visitReason: 'fire_ant_service', dosageHints: { lawnSqft: 6200, lawnSqftEstimated: false } },
    )).toEqual({ amount: '12.4', unit: 'lb', label: '2 lb/1k · 6,200 sq ft' });

    expect(suggestedSpecialtyDose(
      { name: 'Topchoice Granular Insecticide' },
      { programKey: 'pest', visitReason: 'fire_ant_service', dosageHints: { lawnSqft: 100, lawnSqftEstimated: true } },
    )).toEqual({ amount: '0.5', unit: 'lb', label: '2 lb/1k · 100 sq ft (Estimated)' });

    expect(suggestedSpecialtyDose(
      { name: 'LESCO Crosscheck Plus' },
      { programKey: 'pest', visitReason: 'tick_service', dosageHints: { lawnSqft: 2500, lawnSqftEstimated: false } },
    )).toEqual({ amount: '2.5', unit: 'fl_oz', label: '~2.5 gal · 2,500 sq ft' });
  });
});

describe('largeHomePestChip', () => {
  const baseRows = [
    { productId: '1', name: 'Taurus SC', totalAmount: '1.6', active: true },
    { productId: '2', name: 'LESCO Crosscheck Plus', totalAmount: '2.5', active: true },
    { productId: '3', name: 'LESCO 90/10 Nonionic Surfactant', totalAmount: '0.25', active: true },
  ];

  it('stays hidden <= 3,500 sf and toggles cleanly between 4-gal and 6-gal 1.5x above 3,500 sf while preserving Taurus 0.4 rate', () => {
    expect(largeHomePestChip(baseRows, 3500)).toBeNull();
    const scaleUp = largeHomePestChip(baseRows, 3850);
    expect(scaleUp.isScaled).toBe(false);
    expect(scaleUp.patches).toEqual({
      1: { totalAmount: '2.4', rateInput: '0.4', rateMethod: null },
      2: { totalAmount: '3.75' },
      3: { totalAmount: '0.375' },
    });

    const scaledRows = baseRows.map((r) => ({ ...r, ...scaleUp.patches[r.productId] }));
    const scaleBack = largeHomePestChip(scaledRows, 3850);
    expect(scaleBack.isScaled).toBe(true);
    expect(scaleBack.patches['1']).toEqual({ totalAmount: '1.6', rateInput: null, rateMethod: null });

    // P0 guard: never match a gal-unit row (0.0125 gal == 1.6 fl oz) and overwrite it with fl oz numbers.
    const galRows = [
      { ...baseRows[0], totalAmount: '0.0125', amountUnit: 'gal' },
      baseRows[1],
      baseRows[2],
    ];
    expect(largeHomePestChip(galRows, 3850)).toBeNull();
  });
});

describe('suggestedTreeShrubDose & bait dosage', () => {
  it('computes Snapshot 3.45 lb/1k, 13-0-13 0.75 lb/100 sf max cap, and Palm 1.5/3.0 lb helper', () => {
    expect(suggestedTreeShrubDose({ name: 'Snapshot 2.5 TG' }, { bedSqft: 2000 }))
      .toEqual({ amount: '6.9', unit: 'lb', label: '3.45 lb/1k · 2,000 sq ft bed' });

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

  it('sizes General Pest tank mix from home sq ft + linear perimeter feet and displays both on the badge', () => {
    // 2,500 sq ft ranch with 265 ft sprawling perimeter upsizes from 4 gal to 6 gal
    const tierBoth = pestTankTierForProperty({ homeSqft: 2500, linearFtPerimeter: 265 });
    expect(tierBoth.known).toBe(true);
    expect(tierBoth.gal).toBe(6);

    // Linear perimeter alone sizes even when homeSqft is missing
    const tierLinearOnly = pestTankTierForProperty({ homeSqft: null, linearFtPerimeter: 215 });
    expect(tierLinearOnly.known).toBe(true);
    expect(tierLinearOnly.gal).toBe(4);

    const rows = [
      { productId: 't1', name: 'Taurus SC', active: true, totalAmount: '1.6', amountUnit: 'fl_oz' },
      { productId: 'c1', name: 'LESCO Crosscheck Plus', active: true, totalAmount: '2.5', amountUnit: 'fl_oz' },
    ];
    const sized = applyPropertySizedPestRows(rows, { homeSqft: 2500, linearFtPerimeter: 265 });
    expect(sized[0].totalAmount).toBe('2.4');
    expect(sized[1].totalAmount).toBe('3.75');
    expect(productSizingBadge({
      houseMix: true,
      rows: sized,
      dosageHints: { homeSqft: 2500, linearFtPerimeter: 265 },
    })).toEqual({ text: 'Auto · 6 gal · 2,500 sq ft · 265 ft perimeter', tank: '6 gal', size: '2,500 sq ft, 265 ft perimeter', unknown: false });
  });

  it('preserves 0.625 fl_oz/gal pest dilution on 4-gal and unknown-size Crosscheck Plus rows (never falls back to lawn 0.5 rate)', () => {
    const rows = [
      { productId: 't1', name: 'Taurus SC', active: true, totalAmount: '1.6', amountUnit: 'fl_oz' },
      { productId: 'c1', name: 'LESCO Crosscheck Plus', active: true, totalAmount: '2.5', amountUnit: 'fl_oz' },
    ];
    const fourGal = applyPropertySizedPestRows(rows, { homeSqft: 1941 });
    expect(fourGal[1]).toMatchObject({
      totalAmount: '2.5',
      amountUnit: 'fl_oz',
      rateInput: '0.625',
      rateUnitOverride: 'fl_oz/gal',
      rateAutoSized: true,
    });

    const unknownSize = applyPropertySizedPestRows(rows, { homeSqft: null });
    expect(unknownSize[1]).toMatchObject({
      rateInput: '0.625',
      rateUnitOverride: 'fl_oz/gal',
      rateAutoSized: true,
    });
  });
});
