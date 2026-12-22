'use strict';

jest.mock('../services/logger', () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { loadStationOutline } = require('../services/station-outline');
const { stationPlacementPlanLive } = require('../config/feature-gates');

const lat = 27.36;
const lng = -82.38;
const dLat = (20 * 0.3048) / 111320;
const dLng = (30 * 0.3048) / (111320 * Math.cos((lat * Math.PI) / 180));
const ring = [[-1, -1], [1, -1], [1, 1], [-1, 1], [-1, -1]].map(([x, y]) => [lng + x * dLng, lat + y * dLat]);

describe('termite station outline', () => {
  const realFetch = global.fetch;
  afterEach(() => { global.fetch = realFetch; delete process.env.GATE_STATION_PLACEMENT_PLAN; });

  test('returns the building in the 640x340 property-map frame, at true size, with the label and pricing limits', async () => {
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ features: [{ geometry: { rings: [ring] } }] }) }));
    const out = await loadStationOutline({ lat, lng, zoom: 20 });
    expect(out).toMatchObject({ available: true, maxSpacingFt: 20, minStations: 8 });
    const xs = out.points.map((p) => p.x * out.feetPerNormX);
    const ys = out.points.map((p) => p.y * out.feetPerNormY);
    expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(60, 0);
    expect(Math.max(...ys) - Math.min(...ys)).toBeCloseTo(40, 0);
    // Centered on the property, as the satellite image is.
    expect((Math.max(...xs) + Math.min(...xs)) / 2).toBeCloseTo(out.feetPerNormX / 2, 0);
  });

  test('reports no outline when the footprint service has none or fails', async () => {
    global.fetch = jest.fn(async () => { throw new Error('down'); });
    expect(await loadStationOutline({ lat, lng, zoom: 20 })).toEqual({ available: false, reason: 'no_outline' });
  });

  test('the gate is on only for exactly "true"', () => {
    expect(stationPlacementPlanLive()).toBe(false);
    process.env.GATE_STATION_PLACEMENT_PLAN = '1';
    expect(stationPlacementPlanLive()).toBe(false);
    process.env.GATE_STATION_PLACEMENT_PLAN = 'true';
    expect(stationPlacementPlanLive()).toBe(true);
  });
});
