'use strict';

const {
  coastalZone,
  waterCrossingExtraMinutes,
  createWaterCalibratedEstimateTravel,
  attachOffRoadWaterCalibration,
} = require('../services/scheduling/water-crossing');

const ANNA_MARIA_NORTH = { lat: 27.530, lng: -82.733 };
const ANNA_MARIA_SOUTH = { lat: 27.472, lng: -82.704 };
const LONGBOAT_KEY = { lat: 27.385, lng: -82.648 };
const SIESTA_KEY = { lat: 27.272, lng: -82.553 };
const BRADENTON_MAINLAND = { lat: 27.498, lng: -82.574 };
const SARASOTA_MAINLAND = { lat: 27.272, lng: -82.510 };
const PALMETTO_NORTH = { lat: 27.540, lng: -82.570 };

describe('water-crossing geographic calibration (first-party, $0)', () => {
  test('classifies SWFL barrier islands, north of Manatee River, and mainland accurately', () => {
    expect(coastalZone(ANNA_MARIA_NORTH)).toBe('ami_lbk');
    expect(coastalZone(LONGBOAT_KEY)).toBe('ami_lbk');
    expect(coastalZone(SIESTA_KEY)).toBe('siesta_lido');
    expect(coastalZone(PALMETTO_NORTH)).toBe('north_manatee');
    expect(coastalZone(BRADENTON_MAINLAND)).toBe('mainland');
    expect(coastalZone(SARASOTA_MAINLAND)).toBe('mainland');
    expect(coastalZone(null)).toBeNull();
  });

  test('adds bridge/causeway overhead only when crossing waterways, never within the same zone', () => {
    expect(waterCrossingExtraMinutes(BRADENTON_MAINLAND, ANNA_MARIA_NORTH)).toBe(14);
    expect(waterCrossingExtraMinutes(ANNA_MARIA_NORTH, BRADENTON_MAINLAND)).toBe(14);
    expect(waterCrossingExtraMinutes(PALMETTO_NORTH, ANNA_MARIA_NORTH)).toBe(18);
    expect(waterCrossingExtraMinutes(SARASOTA_MAINLAND, SIESTA_KEY)).toBe(14);
    expect(waterCrossingExtraMinutes(ANNA_MARIA_NORTH, SIESTA_KEY)).toBe(10);
    expect(waterCrossingExtraMinutes(PALMETTO_NORTH, BRADENTON_MAINLAND)).toBe(8);

    // Same-zone legs stay at 0 so island clustering keeps its advantage.
    expect(waterCrossingExtraMinutes(ANNA_MARIA_NORTH, ANNA_MARIA_SOUTH)).toBe(0);
    expect(waterCrossingExtraMinutes(BRADENTON_MAINLAND, SARASOTA_MAINLAND)).toBe(0);
    expect(waterCrossingExtraMinutes(BRADENTON_MAINLAND, ANNA_MARIA_NORTH, 0.01)).toBe(0);
    expect(waterCrossingExtraMinutes(null, ANNA_MARIA_NORTH)).toBe(0);
  });

  test('travel adapter returns estimate source (never google) and adds water crossing minutes', async () => {
    const fakeRo = {
      haversine: jest.fn(() => 8.0),
      milesToDriveMinutes: jest.fn(() => 26),
    };
    const travel = createWaterCalibratedEstimateTravel(fakeRo);
    await expect(travel.preload([])).resolves.toBeUndefined();

    const crossing = travel.lookup({ from: BRADENTON_MAINLAND, to: ANNA_MARIA_NORTH });
    expect(crossing).toEqual({ minutes: 40, source: 'estimate', reason: 'water_crossing_estimate' });

    const sameIsland = travel.lookup({ from: ANNA_MARIA_NORTH, to: ANNA_MARIA_SOUTH });
    expect(sameIsland).toEqual({ minutes: 26, source: 'estimate', reason: null });

    const missing = travel.lookup({ from: null, to: ANNA_MARIA_NORTH });
    expect(missing).toEqual({ minutes: 0, source: 'estimate', reason: 'missing_coords' });
  });

  test('attachOffRoadWaterCalibration attaches only when enabled and no Google travel is present', () => {
    const offRoadCtx = { travel: null };
    attachOffRoadWaterCalibration(offRoadCtx, false);
    expect(offRoadCtx.travel).toBeNull();
    attachOffRoadWaterCalibration(offRoadCtx, true);
    expect(typeof offRoadCtx.travel?.lookup).toBe('function');

    const googleTravel = { lookup: jest.fn() };
    const roadCtx = { travel: googleTravel };
    attachOffRoadWaterCalibration(roadCtx, true);
    expect(roadCtx.travel).toBe(googleTravel);
  });
});
