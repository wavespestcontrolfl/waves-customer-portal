// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { applySilverBundleOption, silverBundleCompanion } from './EstimateToolViewV2';

const BASE = {
  propertyType: 'residential',
  svcPest: false,
  svcLawn: false,
  svcTs: false,
  svcMosquito: false,
  svcTermiteBait: false,
  svcRodentBait: false,
  svcMisting: false,
  svcInjection: false,
};

describe('silverBundleCompanion', () => {
  it('offers Lawn Care Silver companion on pest-only residential admin quotes', () => {
    expect(silverBundleCompanion({ ...BASE, svcPest: true }, { isAdmin: true })).toEqual({
      addKey: 'svcLawn',
      addLabel: 'Lawn Care',
      buttonLabel: 'Add Lawn Care (Silver 10% Bundle)',
    });
  });

  it('offers Pest Control Silver companion on lawn-only residential admin quotes', () => {
    expect(silverBundleCompanion({ ...BASE, svcLawn: true }, { isAdmin: true })).toEqual({
      addKey: 'svcPest',
      addLabel: 'Pest Control',
      buttonLabel: 'Add Pest Control (Silver 10% Bundle)',
    });
  });

  it('returns null when already bundled, commercial, non-admin, moveMode, or locked view-only', () => {
    expect(silverBundleCompanion({ ...BASE, svcPest: true, svcLawn: true }, { isAdmin: true })).toBeNull();
    expect(silverBundleCompanion({ ...BASE, svcPest: true, propertyType: 'commercial' }, { isAdmin: true })).toBeNull();
    expect(silverBundleCompanion({ ...BASE, svcPest: true }, { isAdmin: false })).toBeNull();
    expect(silverBundleCompanion({ ...BASE, svcPest: true }, { isAdmin: true, moveMode: true })).toBeNull();
    expect(silverBundleCompanion({ ...BASE, svcPest: true }, { isAdmin: true, editEstimateId: 'est-1', editMode: null })).toBeNull();
  });

  it('returns null when another recurring service is already selected', () => {
    for (const extra of ['svcTs', 'svcMosquito', 'svcTermiteBait', 'svcRodentBait', 'svcMisting', 'svcInjection']) {
      expect(silverBundleCompanion({ ...BASE, svcPest: true, [extra]: true }, { isAdmin: true })).toBeNull();
    }
  });
});

describe('applySilverBundleOption', () => {
  it('enables companion service and clears one-time and offer-tier decline flags', () => {
    const form = {
      ...BASE,
      svcPest: true,
      showOneTimeOption: true,
      _autoOneTimeOwned: true,
      _offerTiersDeclined: true,
    };
    const companion = silverBundleCompanion(form, { isAdmin: true });
    expect(applySilverBundleOption(form, companion)).toEqual({
      ...form,
      svcLawn: true,
      showOneTimeOption: false,
      _autoOneTimeOwned: false,
      _offerTiersDeclined: false,
    });
  });

  it('returns original form when companion is null', () => {
    const form = { ...BASE, svcPest: true };
    expect(applySilverBundleOption(form, null)).toBe(form);
  });

  it('clears the mounted single-service estimate before recalculating bundle pricing', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const candidates = ['src/pages/admin/EstimateToolViewV2.jsx', 'client/src/pages/admin/EstimateToolViewV2.jsx']
      .map((rel) => path.resolve(process.cwd(), rel));
    const src = fs.readFileSync(candidates.find((f) => fs.existsSync(f)), 'utf8');
    const match = src.match(/async function handleAddSilverBundleOption\(\)\s*\{([\s\S]*?)\n  \}/);
    expect(match).toBeTruthy();
    expect(match[1]).toContain('setEstimate(null);');
  });
});
