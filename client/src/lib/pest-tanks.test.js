import { describe, expect, it } from 'vitest';
import { feetEstimated, gallonsText, pestHomeSize, pestTanks, pickerFeet, tankFills } from './pest-tanks';
import { shownTanks } from './pest-sheet-rows';

describe('pest tanks', () => {
  it('never goes over either label, at any home size', () => {
    for (let feet = 80; feet <= 1200; feet += 5) {
      const { taurusGal, crosscheckGal, taurus, crosscheck } = pestTanks(feet);
      expect(taurusGal).toBeLessThanOrEqual(feet / 320); // 2 qt per 160 ft
      expect(taurus / taurusGal).toBeLessThanOrEqual(0.4 + 1e-9);
      expect(crosscheck / crosscheckGal).toBeLessThanOrEqual(0.64);
      expect(crosscheck / ((feet * 6) / 1000)).toBeLessThanOrEqual(1); // 1 fl oz per 1,000 sq ft
      expect(tankFills(crosscheckGal).reduce((sum, fill) => sum + fill, 0)).toBe(crosscheckGal);
      expect(Math.max(...tankFills(crosscheckGal))).toBeLessThanOrEqual(4);
    }
  });

  it('works out each tank from the feet around the home, in exact fluid ounces', () => {
    expect(pestTanks(200)).toEqual({ taurusGal: 0.5, crosscheckGal: 1.75, taurus: 0.2, crosscheck: 1.093, surfactant: 0.109 });
    expect(pestTanks(500)).toMatchObject({ taurusGal: 1.5, crosscheckGal: 4.5, crosscheck: 2.812 });
  });

  it("follows a tested sprayer's own output and mix on the band, and leaves Taurus alone", () => {
    const band = { status: 'tested', galPer1000: 2, crosscheckPerGal: 0.5 };
    // 200 ft x 6 ft at 2 gal per 1,000 sq ft is 2.4 gal; 2¼ gal at 0.5 fl oz.
    expect(pestTanks(200, band)).toMatchObject({ taurusGal: 0.5, taurus: 0.2, crosscheckGal: 2.25, crosscheck: 1.125 });
    for (let feet = 80; feet <= 1200; feet += 5) expect(pestTanks(feet, band).crosscheck / ((feet * 6) / 1000)).toBeLessThanOrEqual(1);
    // The full form with no feet known: a typical home at the tested mix; untested, its own standing amounts.
    expect(shownTanks('stop-1', { pestBand: band })).toEqual(pestTanks(240, band));
    expect(shownTanks('stop-1', { pestBand: { ...band, status: 'target' } })).toBeNull();
    expect(shownTanks('stop-1', { pestBand: band, pestSizing: { linearFtPerimeter: 200 } })).toEqual(pestTanks(200, band));
  });

  it('calls the feet an estimate unless someone saved them or the county drew them', () => {
    const feet = (source) => feetEstimated({ homeSqft: 2350, linearFtPerimeter: 221, linearFtSource: source });
    expect(['property', 'customer', 'county_walls'].map(feet)).toEqual([false, false, false]);
    expect(['estimate', 'estimate_sizing', 'footprint'].map(feet)).toEqual([true, true, true]);
    expect(feetEstimated({ homeSqft: 2350 })).toBe(true);
    expect(feetEstimated(undefined)).toBe(false);
  });

  it('uses measured feet first, then the square feet, then a typical home', () => {
    expect(pestHomeSize({ homeSqft: 2350, linearFtPerimeter: 221 })).toEqual({ known: true, feet: 220, size: 'Home 2,350 sq ft · 220 ft around' });
    expect(pestHomeSize({ homeSqft: 2350 })).toEqual({ known: true, feet: 215, size: 'Home 2,350 sq ft · about 215 ft around · check the size if two-story' });
    // Two floors: only the first one is walked around.
    expect(pestHomeSize({ homeSqft: 3000, firstFloorSqft: 1500 })).toEqual({ known: true, feet: 170, size: 'First floor 1,500 sq ft · about 170 ft around' });
    expect(pestHomeSize(undefined)).toEqual({ known: false, feet: 240, size: 'Home size not on file' });
    expect(pickerFeet(215)).toEqual([150, 215, 240, 300, 400]);
    expect(pickerFeet(240)).toEqual([150, 200, 240, 300, 400]);
    expect(pickerFeet(500)).toEqual([200, 240, 300, 400, 500]);
    expect([0.25, 1.5, 2].map(gallonsText)).toEqual(['¼ gal', '1½ gal', '2 gal']);
    expect(gallonsText(2.3)).toBe('2.3 gal');
  });
});
