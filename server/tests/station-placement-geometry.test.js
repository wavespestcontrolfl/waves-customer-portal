// Where bait stations may go: the owner's placement rules, on plain shapes in feet (x east, y south).
const G = require('../services/station-placement-geometry');
const { readSpots } = require('../services/station-placement-read');

const box = (x0, y0, x1, y1) => [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }];
const HOUSE = box(-30, -20, 30, 20);
const FT_PER_PX = ((2 * Math.PI * 6378137 * Math.cos((27.44 * Math.PI) / 180)) / (256 * 2 ** 20)) / 0.3048;
const frame = { lat: 27.44, lng: -82.46, photo: 'manatee_2026_rgb/27.44000,-82.46000', x: 0, y: 0 };
const model = (shape) => shape.map((p) => ({ x: Math.round((p.x / 150 + 0.5) * 1000), y: Math.round((p.y / 150 + 0.5) * 1000) }));
const answer = (areas = {}, over = {}) => ({
  home: 'one', hidden_tenths: 0, roof: model(HOUSE), door: model([{ x: 0, y: 20 }]), cover: [],
  areas: Object.entries(areas).map(([kind, shape]) => ({ kind, points: model(shape) })), ...over,
});
const feet = (pin) => ({ x: (pin.cx - 0.5) * 640 * FT_PER_PX, y: (pin.cy - 0.5) * 340 * FT_PER_PX });
const place = (program, areas, extra = {}) => {
  const { spots, blank } = readSpots(answer(areas, extra.answer), { frame, program, quoted: extra.quoted });
  return blank ? { blank } : spots.map(feet);
};
const apart = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

test('termite: every station sits just off the wall and no stretch of open soil is over 19 ft', () => {
  const spots = place('termite');
  expect(spots.length).toBeGreaterThanOrEqual(11);
  expect(spots.length).toBeLessThanOrEqual(13);
  for (const spot of spots) {
    expect(G.pointInPolygon(spot, HOUSE)).toBe(false);
    // Corners are walked round, so a corner station stands a little closer than the 1.5 ft of a straight wall.
    expect(G.distanceToPolygonEdge(spot, HOUSE)).toBeGreaterThan(0.5);
    expect(G.distanceToPolygonEdge(spot, HOUSE)).toBeLessThan(2.1);
  }
  // On a home with nothing beside it every foot is soil, so neighbours are 19 ft or closer along the wall.
  spots.forEach((spot, i) => expect(apart(spot, spots[(i + 1) % spots.length])).toBeLessThanOrEqual(19.01));
});

test('termite: a quote that counted more stations gets them, and one that counted too few still leaves no wide gap', () => {
  const usual = place('termite').length;
  expect(place('termite', {}, { quoted: 15 })).toHaveLength(15);
  expect(place('termite', {}, { quoted: 4 })).toHaveLength(usual);
  // A number that cannot be this home's stops at 12 ft apart.
  expect(place('termite', {}, { quoted: 80 }).length).toBeLessThan(20);
});

test('nothing goes inside a pool cage, on the driveway or by the water', () => {
  const [cage, driveway, water] = [box(-15, -45, 15, -20), box(10, 20, 28, 45), box(-60, -20, -34, 20)];
  for (const program of ['termite', 'rodent']) {
    const spots = place(program, { cage, driveway, water });
    expect(spots.length).toBeGreaterThan(3);
    for (const spot of spots) for (const shape of [cage, driveway, water]) expect(G.pointInPolygon(spot, shape)).toBe(false);
  }
});

test('termite: two walks close together never leave neighbours over the label\'s 20 ft', () => {
  const spots = G.placeTermite(...(() => {
    const route = G.routeAround(HOUSE, [], G.TERMITE_OFFSET_FT);
    return [route, HOUSE, [box(-18, -40, -12, -20), box(-4, -40, 2, -20)]];
  })());
  spots.slice(1).forEach((d, i) => expect(d - spots[i]).toBeLessThanOrEqual(20));
});

test('rodent: the quoted number, on the house walls, 15 ft apart and 5 ft clear of the front door', () => {
  const cage = box(-15, -45, 15, -20);
  const spots = place('rodent', { cage }, { quoted: 6 });
  expect(spots).toHaveLength(6);
  spots.forEach((spot, i) => {
    expect(G.distanceToPolygonEdge(spot, HOUSE)).toBeLessThan(2);
    expect(apart(spot, { x: 0, y: 20 })).toBeGreaterThanOrEqual(4.9);
    for (const other of spots.slice(i + 1)) expect(apart(spot, other)).toBeGreaterThanOrEqual(14.9);
  });
});

test('no guess: a shared or hidden roof, a bad answer, no room or a home off the picture gives a blank map', () => {
  expect(place('termite', {}, { answer: { home: 'attached' } })).toEqual({ blank: 'shared_roof' });
  expect(place('termite', {}, { answer: { home: 'hidden' } })).toEqual({ blank: 'roof_hidden' });
  expect(place('termite', {}, { answer: { hidden_tenths: 5 } })).toEqual({ blank: 'roof_hidden' });
  expect(place('termite', {}, { answer: { roof: model(HOUSE).slice(0, 3) } })).toEqual({ blank: 'bad_answer' });
  for (const program of ['termite', 'rodent']) {
    expect(place(program, {}, { answer: { roof: Array(4).fill({ x: 500, y: 500 }) } })).toEqual({ blank: 'bad_answer' });
    expect(place(program, {}, { answer: { roof: model([HOUSE[0], HOUSE[2], HOUSE[1], HOUSE[3]]) } })).toEqual({ blank: 'bad_answer' });
  }
  expect(readSpots(null, { frame, program: 'termite' })).toEqual({ blank: 'bad_answer' });
  for (const quoted of [16, 60]) expect(place('rodent', {}, { quoted })).toEqual({ blank: 'no_room' });
  expect(place('termite', {}, { answer: { roof: model(box(-30, -70, 30, 70)) } })).toEqual({ blank: 'off_the_map' });
});

test('the building outline slides onto the roof in the photo', () => {
  const size = 400;
  const data = Buffer.alloc(size * size * 3);
  // A soft-edged roof, as in a real photo: 2.5 ft right of and below the outline.
  const inside = (v, from, to) => Math.max(0, Math.min(1, Math.min(v - from, to - v) / 6 + 0.5));
  for (let i = 0; i < size * size; i += 1) data.fill(60 + 130 * Math.min(inside(i % size, 90, 330), inside(Math.floor(i / size), 130, 290)), i * 3, i * 3 + 3);
  const [shift] = G.alignRings([HOUSE], G.edgeField({ data, width: size, height: size, channels: 3 }), 0.25);
  expect(Math.abs(shift.dx - 2.5)).toBeLessThanOrEqual(1);
  expect(Math.abs(shift.dy - 2.5)).toBeLessThanOrEqual(1);
});

test('a map photo is named by its source and centre, and covers exactly the map\'s frame', () => {
  const { photoName, countyFrameUrl, isPhotoName } = require('../services/station-map-photo');
  const source = { source: 'manatee_2026_rgb', exportUrl: 'https://example.test/export' };
  expect(photoName(source, { lat: 27.44, lng: -82.46 })).toBe('manatee_2026_rgb/27.44000,-82.46000');
  for (const bad of ['../secret/27.44000,-82.46000', 'manatee_2026_rgb/27.44,-82.46', 'manatee_2026_rgb/27.44000,-82.46000/x', null]) expect(isPhotoName(bad)).toBe(false);
  const url = new URL(countyFrameUrl(source, { lat: 27.44, lng: -82.46 }));
  const [x0, y0, x1, y1] = url.searchParams.get('bbox').split(',').map(Number);
  expect(((x1 - x0) * Math.cos((27.44 * Math.PI) / 180)) / 0.3048).toBeCloseTo(640 * FT_PER_PX, 0);
  expect((x1 - x0) / (y1 - y0)).toBeCloseTo(640 / 340, 2);
});

test('a roof that is not the booked home\'s is never used', () => {
  const { readSpots } = require('../services/station-placement-read');
  const roof = (x0, y0, x1, y1) => [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }];
  const read = (points) => readSpots({ home: 'one', hidden_tenths: 1, roof: points, areas: [], door: [], cover: [] },
    { frame: { lat: 27.44, lng: -82.46, photo: 'manatee_2026_rgb/27.44000,-82.46000', x: 0, y: 0 }, program: 'termite' });
  expect(read(roof(710, 400, 970, 600))).toEqual({ blank: 'other_roof' });
  expect(read(roof(300, 367, 1000, 633))).toEqual({ blank: 'off_the_map' });
  // A pool cage that runs to the photo's edge goes on past it too.
  const cage = (right) => readSpots({ home: 'one', hidden_tenths: 1, roof: roof(300, 367, 700, 633), areas: [{ kind: 'cage', points: roof(700, 400, right, 600) }], door: [], cover: [] }, { frame: { lat: 27.44, lng: -82.46, photo: null, x: 0, y: 0 }, program: 'termite' });
  expect(cage(1000)).toEqual({ blank: 'off_the_map' });
  expect(cage(850).blank).toBeUndefined();
  // A long home whose far end runs past the working grid: its line would be cut off inside the house.
  const far = { frame: { lat: 27.44, lng: -82.46, photo: 'manatee_2026_rgb/27.44000,-82.46000', x: 55, y: 0 }, program: 'termite' };
  expect(readSpots({ home: 'one', hidden_tenths: 1, roof: roof(100, 367, 900, 633), areas: [], door: [], cover: [] }, far)).toEqual({ blank: 'off_the_map' });
  expect(read(roof(300, 367, 700, 633)).spots.length).toBeGreaterThan(4);
  // A comb of a roof: its walls need more than the 80 stations a home's map holds.
  const teeth = Array.from({ length: 5 }, (_, i) => 40 + i * 190).flatMap((x) => [{ x, y: 30 }, { x: x + 80, y: 30 }, { x: x + 80, y: 900 }, { x: x + 190, y: 900 }]);
  const comb = [...teeth.slice(0, -1), { x: 880, y: 970 }, { x: 40, y: 970 }];
  expect(read(comb)).toEqual({ blank: 'too_many' });
});
