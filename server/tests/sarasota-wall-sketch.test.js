/** Measuring the Sarasota appraiser's drawing. Every house here is made up and drawn by the test. */
const sharp = require('sharp');
const { measureSarasotaDrawing, readBuildingPage, readPicture } = require('../services/property-lookup/sarasota-wall-sketch');

const PX = 5; // pixels to a foot
const MARGIN = 20;

// Each section is its corners in feet; the picture is their outlines, as the county draws them.
function draw(sections, { width = 500, height = 400, ink = 0 } = {}) {
  const gray = Buffer.alloc(width * height, 255);
  for (const corners of sections) {
    corners.forEach(([ax, ay], i) => {
      const [bx, by] = corners[(i + 1) % corners.length];
      const steps = Math.max(Math.abs(bx - ax), Math.abs(by - ay)) * PX;
      for (let s = 0; s <= steps; s += 1) {
        const x = Math.round(MARGIN + PX * (ax + ((bx - ax) * s) / steps));
        const y = Math.round(MARGIN + PX * (ay + ((by - ay) * s) / steps));
        gray[y * width + x] = ink;
      }
    });
  }
  return { gray, width, height };
}
const box = (x, y, w, h) => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
const LIVING = 'Main Living Area Res/Condo';
const row = (name, area) => ({ name, area });

const HOUSE = box(0, 0, 50, 30);
const GARAGE = box(50, 0, 20, 22);
const PORCH = box(10, 30, 12, 8);
const PATIO = box(30, 30, 15, 10);
const ROWS = [row(LIVING, 1500), row('Att Garage Avg', 440), row('Open Porch, Average', 96), row('Patio, Good', 150)];

const measure = (sections, rows, options) => measureSarasotaDrawing(draw(sections, options), rows);
const within = (result, feet) => {
  expect(result).toMatchObject({ ok: true, aroundCageFt: null });
  expect(Math.abs(result.wallsFt - feet)).toBeLessThanOrEqual(1);
};

test('walls go around the house, garage and porch, and leave the patio out', () => {
  within(measure([HOUSE, GARAGE, PORCH, PATIO], ROWS), 216);
});

test('faint wall lines are read, and the light shading inside a room is not a wall', () => {
  const faint = draw([HOUSE, GARAGE, PORCH, PATIO], { ink: 180 });
  faint.gray.forEach((value, i) => { if (value === 255 && i % 3 === 0) faint.gray[i] = 225; });
  within(measureSarasotaDrawing(faint, ROWS), 216);
});

test('a slanted wall is measured along its slant', () => {
  within(measure([[[0, 0], [40, 0], [50, 10], [50, 30], [0, 30]]], [row(LIVING, 1450)]), 40 + Math.hypot(10, 10) + 20 + 50 + 30);
});

test('an upper floor over the garage adds nothing; one over open ground is left out', () => {
  const upper = row('Upper Living Area Res/Condo', 440);
  within(measure([HOUSE, GARAGE], [ROWS[0], ROWS[1], upper]), 200);
  within(measure([HOUSE, GARAGE], [ROWS[0], upper]), 160);
});

test.each([
  ['a section the list does not have', [HOUSE, GARAGE], [ROWS[0]], 'section_area_mismatch'],
  ['a listed section that is not drawn', [HOUSE], [ROWS[0], ROWS[1]], 'section_area_mismatch'],
  ['a section drawn at another size than listed', [HOUSE, GARAGE], [ROWS[0], row('Att Garage Avg', 520)], 'section_area_mismatch'],
  ['a wall with a gap in it', [HOUSE, GARAGE.slice(0, 1).concat([[50, 1], [50, 2]])], [ROWS[0], ROWS[1]], 'section_area_mismatch'],
  ['a porch and a patio of one size', [HOUSE, PORCH, box(30, 30, 12, 8)], [ROWS[0], ROWS[2], row('Patio, Good', 96)], 'sections_alike'],
  ['a section name we do not know', [HOUSE, GARAGE], [ROWS[0], row('Guest House', 440)], 'unknown_section'],
  ['a garage away from the house', [HOUSE, box(60, 0, 20, 22)], [ROWS[0], ROWS[1]], 'not_one_building'],
  ['a house closed around a courtyard', [box(0, 0, 50, 40), box(20, 10, 10, 10)], [row(LIVING, 1900), row('Open area in sketch', 0)], 'enclosed_ground'],
  ['a very small house', [box(0, 0, 18, 18)], [row(LIVING, 324)], 'house_too_small'],
  ['an empty picture', [], [ROWS[0]], 'section_area_mismatch'],
  ['no listed sections', [HOUSE], [], 'no_drawing'],
])('%s is refused', (_name, sections, rows, reason) => {
  expect(measure(sections, rows)).toEqual({ ok: false, reason });
});

describe('the county page', () => {
  const picture = (parcel, n = 1) => `<img data-src="/sketches/9999/99/0001/_BLD/${parcel}_001-${n}.GIF" />`;
  const page = (pictures, rows) => `${pictures}<table>${rows.map(({ name, area }, i) => `<tr class="gridrow${i % 2 ? '_alternate' : ''}"><td>${i + 1}</td><td>${name}</td><td>${area.toLocaleString('en-US')}</td></tr>`).join('')}</table>`;
  const HOME = { parcelId: '9999990001', livingSqFt: 1500 };

  test('gives the sections and the picture', () => {
    expect(readBuildingPage(page(picture('9999990001'), ROWS), HOME))
      .toEqual({ rows: ROWS, picture: '/sketches/9999/99/0001/_BLD/9999990001_001-1.GIF' });
  });

  test.each([
    ['no picture', page('', ROWS), 'no_drawing'],
    ['two pictures', page(picture('9999990001') + picture('9999990001', 2), ROWS), 'several_drawings'],
    ['a living area that is not the lot\'s', page(picture('9999990001'), [row(LIVING, 900)]), 'several_buildings'],
  ])('%s is refused', (_name, html, reason) => {
    expect(readBuildingPage(html, HOME)).toEqual({ reason });
  });

  test('another parcel\'s picture is an error, so nothing is kept', () => {
    expect(() => readBuildingPage(page(picture('9999990002'), ROWS), HOME)).toThrow('another parcel');
  });
});

test('a picture file is read into the same measurement', async () => {
  const { gray, width, height } = draw([HOUSE, GARAGE, PORCH, PATIO]);
  const file = await sharp(gray, { raw: { width, height, channels: 1 } }).gif().toBuffer();
  within(measureSarasotaDrawing(await readPicture(file), ROWS), 216);
  const blank = await sharp({ create: { width: 50, height: 50, channels: 3, background: '#ffffff' } }).gif().toBuffer();
  expect(measureSarasotaDrawing(await readPicture(blank), ROWS)).toEqual({ ok: false, reason: 'no_drawing' });
});
