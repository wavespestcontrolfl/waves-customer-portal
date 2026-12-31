'use strict';

// One truck in use (truck-split.db.test.js has two).
jest.mock('../services/truck-split', () => ({ refuseTotal: async () => {} }));
const { bagWeightForProduct } = require('../services/spreader-settings');
const mixPlan = require('../services/tech-mix-plan');
const mixRules = require('../services/product-mix-rules');
const { v13CountCapFor } = require('../config/lawn-v13-count-caps');
const inventoryOps = require('../services/inventory-operations');
const retention = require('../services/admin-alert-retention');

describe('spreader bag weights, isSpreaderGranule, shared v13 caps, and stock-arrival alerts', () => {
  test('computes real bag weights (3-50 lb) and leftover lb on calculateLawnSpreader', () => {
    expect(bagWeightForProduct('Heritage G')).toBe(30);
    expect(bagWeightForProduct('Talstar XTRA Granular Insecticide (Verge)')).toBe(25);
    expect(bagWeightForProduct('Espoma Organic Alfalfa Meal 2-0-2')).toBe(3);
    const spread = mixPlan.calculateLawnSpreader({ totalSqft: 25000, productName: 'Heritage G', rateLbPer1000: 2 });
    expect(spread).toMatchObject({ totalLb: 50, bagWeightLb: 30, wholeBags: 2, leftoverLb: 10 });
    expect(spread.spreader.setting).toBe(10.5);
  });

  test('isSpreaderGranule honors granular_broadcast on soluble/dispersible granules while keeping WDG/WSG sprays false', () => {
    expect(mixRules.inGroup({ name: 'LESCO 0-0-62 AM MOP', formulation: 'soluble granular', application_method: 'granular_broadcast' }, 'granular')).toBe(true);
    expect(mixRules.inGroup({ name: 'The Andersons Humic DG', formulation: 'dispersible granule', application_method: 'granular_broadcast' }, 'granular')).toBe(true);
    expect(mixRules.inGroup({ name: 'ALOFT LC G INSECTICIDE', formulation: 'granular', application_method: 'granular_broadcast' }, 'granular')).toBe(true);
    expect(mixRules.inGroup({ name: 'Atticus Sertay', formulation: 'WDG', application_method: 'spot_treatment' }, 'granular')).toBe(false);
    expect(mixRules.inGroup({ name: 'Atticus Antapex WSG', formulation: 'WSG', application_method: 'spot_treatment' }, 'granular')).toBe(false);
  });

  test('shared v13 caps link Atticus Sertay -> Certainty (0.0573) and Quali-Pro Dithiopyr 2EW -> Dimension 2EW (2.2)', () => {
    const sertayCap = v13CountCapFor('Atticus Sertay');
    expect(sertayCap.name).toBe('Certainty Turf Herbicide');
    expect(sertayCap.minIntervalDays).toBe(28);
    expect(sertayCap.annualAmount.cap).toBe(0.0573);
    expect(sertayCap.annualAmount.yearWindow).toBe('rolling365');
    expect(sertayCap.annualAmount.sharedEpaRegNumbers).toEqual(['59639-226', '91234-120']);
    expect(v13CountCapFor('Certainty Turf Herbicide')).toBe(sertayCap);

    const dithCap = v13CountCapFor('Quali-Pro Dithiopyr 2EW');
    expect(dithCap.name).toBe('Dimension 2EW Dithiopyr 24% Pre-Emergent Liquid Herbicide');
    expect(dithCap.annualAmount.cap).toBe(2.2);
    expect(dithCap.annualAmount.sharedEpaRegNumbers).toEqual(['62719-542', '53883-500']);
  });

  test('notifyUnverifiedStockArrival registers RERING entry, fires on 0->positive unverified chemical, and skips verified/stocked/supply', async () => {
    expect(retention.RERING.some((r) => r.prefixes.includes('unverified-stock-arrival:'))).toBe(true);
    const noopTrx = { transaction: jest.fn() };
    expect(await inventoryOps.notifyUnverifiedStockArrival(noopTrx, { id: 'p1', name: 'Verified', label_verified_at: '2026-12-19', category: 'herbicide' }, 0, 10, 'fl_oz')).toBeNull();
    expect(await inventoryOps.notifyUnverifiedStockArrival(noopTrx, { id: 'p2', name: 'Already Stocked', label_verified_at: null, category: 'herbicide' }, 5, 10, 'fl_oz')).toBeNull();
    expect(await inventoryOps.notifyUnverifiedStockArrival(noopTrx, { id: 'p3', name: 'Trap', label_verified_at: null, category: 'rodent_trap' }, 0, 10, 'each')).toBeNull();
    expect(noopTrx.transaction).not.toHaveBeenCalled();

    const compose = require('../services/admin-alert-compose');
    const spy = jest.spyOn(compose, 'raiseAdminAlert').mockResolvedValue({ id: 'alert-1' });
    try {
      const trx = { transaction: (fn) => fn(trx) };
      const res = await inventoryOps.notifyUnverifiedStockArrival(trx, {
        id: 'p-roundup',
        name: 'Roundup ProMax',
        label_verified_at: null,
        category: 'herbicide',
        burn_or_site_warning: 'NON-SELECTIVE — kills all lawn grass.',
      }, 0, 128, 'fl_oz');
      expect(res).toEqual({ id: 'alert-1' });
      expect(spy).toHaveBeenCalledWith(
        'alert',
        expect.objectContaining({
          action: 'verify Roundup ProMax label rates',
          severity: 'needs-you',
          doneWhen: 'label_verified',
        }),
        expect.objectContaining({
          bell: true,
          dedupeKey: 'unverified-stock-arrival:p-roundup',
          dedupeOpenOnly: true,
        }),
      );
    } finally {
      spy.mockRestore();
    }
  });

  test('createCatalogProduct alerts when an unverified chemical is created with positive initial stock', async () => {
    const compose = require('../services/admin-alert-compose');
    const spy = jest.spyOn(compose, 'raiseAdminAlert').mockResolvedValue({ id: 'alert-init' });
    const inserted = {
      id: 'p-init',
      name: 'Dismiss Turf Herbicide',
      category: 'herbicide',
      label_verified_at: null,
      inventory_on_hand: 32,
      inventory_unit: 'fl_oz',
    };
    const trx = jest.fn((table) => {
      if (table === 'products_catalog') {
        return {
          where: () => ({ whereRaw: () => ({ first: async () => null }) }),
          insert: () => ({ returning: async () => [inserted] }),
        };
      }
      if (table === 'product_inventory_movements') {
        return { insert: async () => [] };
      }
      return {};
    });
    trx.raw = async () => ({ rows: [] });
    trx.transaction = (fn) => fn(trx);
    try {
      const res = await inventoryOps.createCatalogProduct({
        name: 'Dismiss Turf Herbicide',
        category: 'herbicide',
        inventoryOnHand: 32,
        inventoryUnit: 'fl_oz',
      }, { trx });
      expect(res).toEqual(inserted);
      expect(spy).toHaveBeenCalledWith(
        'alert',
        expect.objectContaining({
          action: 'verify Dismiss Turf Herbicide label rates',
          doneWhen: 'label_verified',
        }),
        expect.objectContaining({
          bell: true,
          dedupeKey: 'unverified-stock-arrival:p-init',
        }),
      );
      spy.mockClear();
      await inventoryOps.clearStockShortfallAlert(trx, 'p-init', 64, 'fl_oz', { stockBefore: 12, product: inserted });
      expect(spy).not.toHaveBeenCalled();
      await inventoryOps.clearStockShortfallAlert(trx, 'p-init', 64, 'fl_oz', { stockBefore: 0, product: inserted });
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
});
