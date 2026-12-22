import { describe, expect, it } from 'vitest';
import { buildStationPlan, longestGapFt, openSpots } from './stationPlacement';

const FX = 278.4;
const FY = 147.9;
const outline = (ptsFt, extra = {}) => ({
  available: true,
  points: ptsFt.map(([x, y]) => ({ x: (x + 80) / FX, y: (y + 40) / FY })),
  feetPerNormX: FX,
  feetPerNormY: FY,
  maxSpacingFt: 20,
  minStations: 8,
  ...extra,
});
// An L-shaped home, 208 ft around, closed ring as the footprint service returns it.
const HOME = [[0, 0], [62, 0], [62, 34], [40, 34], [40, 42], [0, 42], [0, 0]];
const wallFt = (pts) => pts.slice(1).reduce((s, p, i) => s + Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1]), 0);
const feet = (spot) => [spot.cx * FX - 80, spot.cy * FY - 40];
const inside = ([x, y]) => x > 0 && y > 0 && ((x < 62 && y < 34) || (x < 40 && y < 42));

describe('station placement plan', () => {
  it('uses the fewest stations that keep every gap within 20 ft, measured where the stations sit', () => {
    expect(wallFt(HOME)).toBe(208);
    const plan = buildStationPlan(outline(HOME));
    // 208 / 20 on the wall says 11; the ring 3 ft out needs 12.
    expect(plan.spots).toHaveLength(12);
    expect(longestGapFt(plan, plan.spots)).toBeLessThanOrEqual(20.001);
    plan.spots.forEach((spot) => expect(inside(feet(spot))).toBe(false));
  });

  it('puts a station within about 5 ft of every damp spot and still keeps the gaps within 20 ft', () => {
    const wallPoints = [[10, 0], [31, 0], [62, 9], [62, 25], [51, 34], [20, 42], [0, 30], [0, 1]];
    const at = ([x, y]) => ({ x: (x + 80) / FX, y: (y + 40) / FY });
    for (let mask = 1; mask < 2 ** wallPoints.length; mask += 1) {
      const damp = wallPoints.filter((_, i) => mask & (1 << i));
      const plan = buildStationPlan(outline(HOME), damp.map(at));
      expect(longestGapFt(plan, plan.spots)).toBeLessThanOrEqual(20.001);
      damp.forEach(([x, y]) => {
        const nearest = Math.min(...plan.spots.map((s) => Math.hypot(feet(s)[0] - x, feet(s)[1] - y)));
        expect(nearest).toBeLessThanOrEqual(5.2);
      });
    }
    // One damp spot costs no extra station here.
    expect(buildStationPlan(outline(HOME), [at([31, 0])]).spots).toHaveLength(12);
  });

  it('gives the same plan whichever way the outline is drawn', () => {
    expect(buildStationPlan(outline([...HOME].reverse())).spots).toHaveLength(12);
  });

  it('never suggests fewer than the minimum on a small building', () => {
    expect(buildStationPlan(outline([[0, 0], [20, 0], [20, 20], [0, 20], [0, 0]])).spots).toHaveLength(8);
  });

  it('gives no plan for a missing outline, one off the photo, or a building too large to be a house', () => {
    expect(buildStationPlan(null)).toBeNull();
    expect(buildStationPlan({ available: false })).toBeNull();
    expect(buildStationPlan(outline([[-90, 0], [62, 0], [62, 40], [-90, 40], [-90, 0]]))).toBeNull();
    expect(buildStationPlan(outline(HOME, { feetPerNormX: FX * 6, feetPerNormY: FY * 6 }))).toBeNull();
  });

  it('reports a gap over the maximum when a station is removed or moved away', () => {
    const plan = buildStationPlan(outline(HOME));
    expect(longestGapFt(plan, plan.spots.slice(1))).toBeGreaterThan(35);
    const moved = plan.spots.map((spot, i) => (i === 3 ? { cx: spot.cx, cy: spot.cy - 15 / FY } : spot));
    expect(longestGapFt(plan, moved)).toBeGreaterThan(20);
    expect(longestGapFt(plan, plan.spots.slice(0, 1))).toBeNull();
  });

  it('gives a station the spot nearest it, and keeps it taken after a drag', () => {
    const plan = buildStationPlan(outline(HOME));
    const dragged = { cx: plan.spots[4].cx + 6 / FX, cy: plan.spots[4].cy };
    const open = openSpots(plan, [dragged]);
    expect(open).toHaveLength(11);
    expect(open).not.toContain(plan.spots[4]);
    expect(openSpots(plan, plan.spots)).toHaveLength(0);
  });
});
