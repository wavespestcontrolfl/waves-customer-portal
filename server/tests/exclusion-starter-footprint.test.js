'use strict';

jest.mock('../services/logger', () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { buildMetricFrame, cropBounds } = require('../services/roof-imagery-geometry');
const { fetchStarterFootprint, projectFootprintRing, pickTargetRing } = require('../services/exclusion-starter-footprint');

describe('exclusion-starter-footprint: Sarasota + FEMA non-billable starter wall outline', () => {
  const lat = 27.3364;
  const lng = -82.5307;
  const [xmin, ymin, xmax, ymax] = cropBounds(lat, lng, 60);
  const frame = buildMetricFrame({ xmin, ymin, xmax, ymax }, 512, 512, lat);
  // Build a ~40 ft x 30 ft rectangle around center in WGS84 degrees
  const dLat = (15 * 0.3048) / 111320;
  const dLng = (20 * 0.3048) / (111320 * Math.cos((lat * Math.PI) / 180));
  const rectRing = [
    [lng - dLng, lat - dLat],
    [lng + dLng, lat - dLat],
    [lng + dLng, lat + dLat],
    [lng - dLng, lat + dLat],
    [lng - dLng, lat - dLat],
  ];

  test('projects building ring to normalized frame with accurate perimeter (~140 ft) and area (~1200 sq ft)', () => {
    const out = projectFootprintRing(rectRing, frame);
    expect(out.points).toHaveLength(5);
    expect(out.perimeterFt).toBeCloseTo(140, 0);
    expect(out.areaSqFt).toBeCloseTo(1200, -1);
  });

  test('picks containing polygon over nearby neighbor and returns autoBillable: false from Sarasota / FEMA endpoints', async () => {
    const farRing = rectRing.map(([x, y]) => [x + 0.0005, y + 0.0005]);
    const picked = pickTargetRing([{ geometry: { rings: [farRing] } }, { geometry: { rings: [rectRing] } }], lat, lng);
    expect(picked).toBe(rectRing);

    const origFetch = global.fetch;
    global.fetch = jest.fn(async (url) => ({
      ok: true,
      json: async () => ({ features: [{ geometry: { rings: [rectRing] } }], _url: url }),
    }));
    try {
      const srq = await fetchStarterFootprint(lat, lng, 'Sarasota', frame);
      expect(srq.source).toBe('sarasota_building_footprint');
      expect(srq.kind).toBe('starter_wall_outline');
      expect(srq.autoBillable).toBe(false);
      expect(srq.perimeterFt).toBeCloseTo(140, 0);

      const fema = await fetchStarterFootprint(lat, lng, 'Manatee', frame);
      expect(fema.source).toBe('fema_usa_structures');
      expect(fema.autoBillable).toBe(false);
    } finally {
      global.fetch = origFetch;
    }
  });
});
