import { describe, expect, it } from 'vitest';
import {
  largeHomePestChip,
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

  it('stays hidden <= 3,500 sf and toggles cleanly between 4-gal and 6-gal 1.5x above 3,500 sf', () => {
    expect(largeHomePestChip(baseRows, 3500)).toBeNull();
    const scaleUp = largeHomePestChip(baseRows, 3850);
    expect(scaleUp.isScaled).toBe(false);
    expect(scaleUp.patches).toEqual({
      1: { totalAmount: '2.4' },
      2: { totalAmount: '3.75' },
      3: { totalAmount: '0.375' },
    });

    const scaledRows = baseRows.map((r) => ({ ...r, ...scaleUp.patches[r.productId] }));
    const scaleBack = largeHomePestChip(scaledRows, 3850);
    expect(scaleBack.isScaled).toBe(true);
    expect(scaleBack.patches['1'].totalAmount).toBe('1.6');
  });
});

describe('suggestedTreeShrubDose & bait dosage', () => {
  it('computes Snapshot 3.45 lb/1k, 13-0-13 0.75 lb/100 sf max cap, and Palm 1.5/3.0 lb helper', () => {
    expect(suggestedTreeShrubDose({ name: 'Snapshot 2.5 TG' }, { bedSqft: 2000 }))
      .toEqual({ amount: '6.9', unit: 'lb', label: '3.45 lb/1k · 2,000 sq ft bed' });

    expect(suggestedTreeShrubDose({ name: 'LESCO 13-0-13 60% PolyPlus', areaValue: '800' }, { bedSqft: 2000 }))
      .toEqual({ amount: '6', unit: 'lb', label: '0.75 lb/100 sq ft max · 800 sq ft' });

    expect(suggestedTreeShrubDose({ name: 'LESCO 8-0-12 Palm & Tropical' }, { palmCount: '5', palmLarge: '2' }))
      .toEqual({ amount: '10.5', unit: 'lb', label: '5 palms (1.5 lb std / 3 lb lg)' });

    expect(suggestedTreeShrubDose({ name: 'LESCO 8-0-12 Palm & Tropical' }, { lastPalms: { count: 3, large: 1 } }))
      .toEqual({ amount: '6', unit: 'lb', label: '3 palms (1.5 lb std / 3 lb lg)' });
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
});
