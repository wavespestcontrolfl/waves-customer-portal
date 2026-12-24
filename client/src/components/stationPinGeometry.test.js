import { describe, expect, it } from 'vitest';
import { STATION_FULL_VIEW, createStationPointerGesture, findNearestPin, framedView, layoutPins, pictureSpots, tapHitsStation } from './stationPinGeometry';

const HOUSE = [{ cx: 0.4, cy: 0.35 }, { cx: 0.6, cy: 0.35 }, { cx: 0.6, cy: 0.65 }, { cx: 0.4, cy: 0.65 }];
const stations = (spots) => spots.map((shape, key) => ({ key, shape }));
const spotOf = ({ cx, cy }) => ({ x: cx * 640, y: cy * 340 });

describe('pictureSpots', () => {
  it('stands each product picture outside its spot, away from the house', () => {
    const [topLeft, , bottomRight] = pictureSpots(HOUSE, 'termite');
    expect(topLeft.x).toBeLessThan(spotOf(HOUSE[0]).x);
    expect(topLeft.y).toBeLessThan(spotOf(HOUSE[0]).y);
    expect(bottomRight.x).toBeGreaterThan(spotOf(HOUSE[2]).x);
    expect(bottomRight.y).toBeGreaterThan(spotOf(HOUSE[2]).y);
  });

  it('draws traps, and one or two stations, exactly on the spot', () => {
    expect(pictureSpots(HOUSE, 'trapping')).toEqual(HOUSE.map(spotOf));
    expect(pictureSpots(HOUSE.slice(0, 2), 'rodent')).toEqual(HOUSE.slice(0, 2).map(spotOf));
  });
});

it('keeps every picture whole inside the photo when a station is at its edge', () => {
  const edge = [{ cx: 0.99, cy: 0.5 }, { cx: 0.4, cy: 0.4 }, { cx: 0.4, cy: 0.6 }, { cx: 0.7, cy: 0.01 }];
  for (const shapes of [edge, edge.slice(0, 2)]) {
    for (const spot of pictureSpots(shapes, 'rodent')) {
      expect(spot.x + 53 / 2).toBeLessThanOrEqual(640);
      expect(spot.y - 33 / 2).toBeGreaterThanOrEqual(0);
    }
  }
});

it('keeps every number clear of the other pictures, at the edge and in a tight group', () => {
  const groups = [
    [{ cx: 0.01, cy: 0.5 }, { cx: 0.05, cy: 0.5 }],
    [{ cx: 0.99, cy: 0.99 }, { cx: 0.98, cy: 0.99 }, { cx: 0.99, cy: 0.97 }, { cx: 0.4, cy: 0.4 }],
    [{ cx: 0.5, cy: 0.5 }, { cx: 0.51, cy: 0.5 }, { cx: 0.52, cy: 0.5 }, { cx: 0.51, cy: 0.53 }],
  ];
  for (const [program, w, h] of [['rodent', 53, 33], ['termite', 28, 41]]) {
    for (const group of groups) {
      const pins = layoutPins(stations(group), program);
      pins.forEach((a) => {
        pins.filter((b) => b !== a).forEach((b) => {
          expect(Math.abs(a.at.x - b.at.x) >= w / 2 + 12.9 || Math.abs(a.at.y - b.at.y) >= h / 2 + 8.9).toBe(true);
        });
        expect(findNearestPin(pins, { x: a.at.x / 640, y: a.at.y / 340 }, { byPicture: true }).key).toBe(a.key);
      });
    }
  }
});

it('takes a tap anywhere on a picture, however small the photo is on screen', () => {
  const pins = layoutPins(stations(HOUSE), 'rodent');
  const { at } = pins.find((pin) => pin.key === 0);
  const where = { byPicture: true, rect: { left: 0, top: 0, width: 1280, height: 680 }, view: STATION_FULL_VIEW };
  expect(findNearestPin(pins, { x: (at.x + 25) / 640, y: (at.y + 15) / 340 }, where).key).toBe(0);
});

it('will not place a station on the saved spot or the picture of another', () => {
  const pinned = layoutPins(stations([{ cx: 0.3, cy: 0.5 }, { cx: 0.5, cy: 0.5 }, { cx: 0.7, cy: 0.5 }]), 'rodent');
  const where = { rect: { left: 0, top: 0, width: 1000, height: 531 }, view: STATION_FULL_VIEW };
  const { at } = pinned.find((pin) => pin.key === 0);
  expect(tapHitsStation(pinned, { x: 0.3, y: 0.5 }, where)).toBe(true);
  expect(tapHitsStation(pinned, { x: at.x / 640, y: at.y / 340 }, where)).toBe(true);
  expect(tapHitsStation(pinned, { x: 0.3, y: 0.5 }, { ...where, ownKey: 0 })).toBe(false);
  expect(tapHitsStation(pinned, { x: 0.4, y: 0.8 }, where)).toBe(false);
});

describe('framedView', () => {
  it('opens on the home with every picture inside, no closer than twice', () => {
    const view = framedView(stations(HOUSE), 'termite');
    expect(view.w).toBeLessThan(640);
    expect(view.w).toBeGreaterThanOrEqual(320);
    expect(view.w / view.h).toBeCloseTo(640 / 340, 2);
    for (const spot of pictureSpots(HOUSE, 'termite', view.w / 640)) {
      expect(spot.x - 16).toBeGreaterThan(view.x);
      expect(spot.x + 16).toBeLessThan(view.x + view.w);
      expect(spot.y - 23).toBeGreaterThan(view.y);
      expect(spot.y + 23).toBeLessThan(view.y + view.h);
    }
  });

  it('keeps the whole photo for traps and for a map with hardly any pins', () => {
    expect(framedView(stations(HOUSE), 'trapping')).toEqual(STATION_FULL_VIEW);
    expect(framedView(stations(HOUSE.slice(0, 2)), 'termite')).toEqual(STATION_FULL_VIEW);
  });
});

it('grabs a station by its picture and still moves its exact spot', () => {
  const pinned = layoutPins(stations(HOUSE), 'termite');
  const { at } = pinned.find((pin) => pin.key === 0);
  const gesture = createStationPointerGesture({
    clientX: at.x - 14, clientY: at.y - 14, pointerId: 1, rect: { left: 0, top: 0, width: 640, height: 340 },
    view: STATION_FULL_VIEW, pinned, canPan: false, allowPinMove: true,
  });
  expect(gesture.stationKey).toBe(0);
  expect(gesture.origin).toEqual({ cx: 0.4, cy: 0.35 });
});

it('paints a station lower on the photo in front, and leaves out one with no pin', () => {
  const pins = layoutPins([...stations(HOUSE).reverse(), { key: 'stale', shape: null }], 'termite');
  expect(pins).toHaveLength(4);
  expect(pins.map((pin) => pin.at.y)).toEqual(pins.map((pin) => pin.at.y).sort((a, b) => a - b));
});
