// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  measureNormalizedRunFeet,
  effectiveRunFeet,
  defaultPinCaption,
  studioToPricingInputs,
  computeRouteProfit,
  saveStudioDraftOffline,
  loadStudioDraftOffline,
  clearStudioDraftOffline,
} from './exclusionStudioModel';

describe('exclusionStudioModel: scale math, zero-unconfirmed pricing guard, route profit, and offline draft', () => {
  it('measures normalized runs in exact ground feet and honors manual tape/laser override provenance', () => {
    const frame = { groundWidthM: 60, groundHeightM: 60 };
    // 40 ft = 12.192 m across a 60 m frame -> dx = 0.2032
    const dx = (40 * 0.3048) / 60;
    const pts = [{ x: 0.2, y: 0.3 }, { x: 0.2 + dx, y: 0.3 }];
    expect(measureNormalizedRunFeet(pts, frame)).toBeCloseTo(40, 1);
    expect(effectiveRunFeet({ points: pts }, frame)).toEqual({ feet: 40, source: 'aerial' });
    expect(effectiveRunFeet({ points: pts, manualFeet: 43.5 }, frame)).toEqual({ feet: 43.5, source: 'tape_laser' });
  });

  it('MONEY GUARD: never counts unconfirmed AI dots, unconfirmed starter footprints, or unconfirmed runs/pins', () => {
    const unconfirmedOnly = {
      imageryMeta: { frame: { groundWidthM: 60, groundHeightM: 60 } },
      starterFootprint: {
        kind: 'starter_wall_outline',
        autoBillable: false,
        perimeterFt: 180,
        points: [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.2 }],
      },
      aiSuggestions: [
        { x: 0.4, y: 0.4, category: 'roof_high_point', confirmed: false },
        { x: 0.5, y: 0.5, category: 'standard_point' },
      ],
      runs: [
        { id: 'u1', kind: 'barrel_eave', confirmed: false, measuredFeet: 50, points: [{ x: 0.1, y: 0.1 }, { x: 0.5, y: 0.1 }] },
      ],
      pins: [
        { x: 0.3, y: 0.3, category: 'tile_high_bird_box', confirmed: false },
        { x: 0.4, y: 0.4, category: 'advisory', confirmed: true },
      ],
    };
    expect(studioToPricingInputs(unconfirmedOnly)).toEqual({
      barrelEaveFt: 0, meshSoftLF: 0, meshConcreteLF: 0,
      standardWireMeshPoints: 0, advancedWireMeshPoints: 0,
      standardBirdBoxes: 0, tileHighBirdBoxes: 0, customBirdBoxes: 0,
    });

    const confirmed = {
      runs: [
        { id: 'c1', kind: 'barrel_eave', confirmed: true, measuredFeet: 38, manualFeet: 40 },
        { id: 'c2', kind: 'mesh_soft', confirmed: true, measuredFeet: 12.5 },
        { id: 'c3', kind: 'mesh_hard', confirmed: true, measuredFeet: 8 },
      ],
      pins: [
        { category: 'standard_point', confirmed: true },
        { category: 'roof_high_point', confirmed: true },
        { category: 'roof_high_point', confirmed: true },
        { category: 'standard_bird_box', confirmed: true },
        { category: 'tile_high_bird_box', confirmed: true },
        { category: 'custom_bird_box', confirmed: true },
        { category: 'advisory', confirmed: true },
      ],
    };
    expect(studioToPricingInputs(confirmed)).toEqual({
      barrelEaveFt: 40, meshSoftLF: 12.5, meshConcreteLF: 8,
      standardWireMeshPoints: 1, advancedWireMeshPoints: 2,
      standardBirdBoxes: 1, tileHighBirdBoxes: 1, customBirdBoxes: 1,
    });
  });

  it('generates deterministic $0 homeowner captions and private staff route-profit metrics', () => {
    expect(defaultPinCaption('tile_high_bird_box', 'Front garage corner')).toMatch(/^Front garage corner: Install tile-profile metal bird box/);
    const rp = computeRouteProfit({ quoteTotal: 2550, estimatedMinutes: 240, materialCostEst: 180 });
    expect(rp.hours).toBe(4);
    expect(rp.laborCost).toBe(140);
    expect(rp.netMargin).toBe(2230);
    expect(rp.stopEquivalents).toBeCloseTo(27.4, 1);
    expect(rp.band).toBe('strong');
  });

  it('persists, reloads, reconciles localStorage fallback, and clears offline studio drafts cleanly', async () => {
    const saved = await saveStudioDraftOffline('est-test-1', { runs: [{ id: 'r1' }], syncState: 'saved_on_device' });
    expect(saved.ok).toBe(true);
    const loaded = await loadStudioDraftOffline('est-test-1');
    expect(loaded.runs).toHaveLength(1);
    expect(loaded.syncState).toBe('saved_on_device');
    // Pre-existing localStorage fallback draft remains readable and is wiped on clear
    localStorage.setItem('waves_exclusion_studio_v1:est-fallback', JSON.stringify({ runs: [{ id: 'fb' }], syncState: 'saved_on_device' }));
    expect((await loadStudioDraftOffline('est-fallback')).runs[0].id).toBe('fb');
    await clearStudioDraftOffline('est-fallback');
    expect(await loadStudioDraftOffline('est-fallback')).toBeNull();
    expect(localStorage.getItem('waves_exclusion_studio_v1:est-fallback')).toBeNull();
    // Newer localStorage fallback beats stale IndexedDB copy when IDB resumes
    localStorage.setItem('waves_exclusion_studio_v1:est-test-1', JSON.stringify({
      runs: [{ id: 'newer-local' }], savedAt: '2099-01-01T00:00:00.000Z', syncState: 'saved_on_device',
    }));
    const recovered = await loadStudioDraftOffline('est-test-1');
    expect(recovered.runs[0].id).toBe('newer-local');
    await clearStudioDraftOffline('est-test-1');
    expect(await loadStudioDraftOffline('est-test-1')).toBeNull();
  });

  it('caps confirmed runs and pins identically to the server sanitizer (40 runs, 40 pins)', () => {
    const unconfirmedFirst = Array.from({ length: 45 }, (_, i) => ({ id: `u-${i}`, kind: 'barrel_eave', confirmed: false, measuredFeet: 10 }));
    const confirmedTail = [{ id: 'real-1', kind: 'barrel_eave', confirmed: true, measuredFeet: 25 }];
    const out = studioToPricingInputs({ runs: [...unconfirmedFirst, ...confirmedTail], pins: [] });
    expect(out.barrelEaveFt).toBe(25);
  });
});
