/** County wall drawings: decode, check and join. Every drawing here is made up. */
const { measureCountyDrawing, decodeSection, polygonArea } = require('../services/property-lookup/county-wall-sketch');

const row = (DESCRIB, VECT, AREA, CARD = '1') => ({ DESCRIB, VECT, AREA: String(AREA), CARD });
// 50 x 40 house: starts bottom left, up, right, down, left.
const HOUSE = row('', 'A1A0CU40R50D40L50', 2000);
const GARAGE = row('ATTACHED GARAGE', 'A1A1R50CU20R20D20L20', 400);
const CAGE = row('CAGE 1 STORY', 'A1A2U40R10CU25R30D25L30', 750);
const measure = (...rows) => measureCountyDrawing(rows);

describe('decoding a section', () => {
  test('diagonal walls are one straight wall', () => {
    expect(decodeSection('A1A0CU10VU5R5R10D15L15')).toEqual([[0, 0], [0, 10], [5, 15], [15, 15], [15, 0]]);
  });
  test('a wall with a depth closes on the right of its direction', () => {
    expect(decodeSection('A1A1U40CR10X8')).toEqual([[0, 40], [10, 40], [10, 32], [0, 32]]);
    expect(decodeSection('A1A1U40CU10X8')).toEqual([[0, 40], [0, 50], [8, 50], [8, 40]]);
    expect(polygonArea(decodeSection('A1A1CL10X8'))).toBe(80);
  });
  test.each(['', 'A1A0CU10R10D10', 'A1A0CU10Q5D10L5', 'U10R10D10L10', 'A1A0CU10R10X5'])('%p is unreadable', (vect) => {
    expect(decodeSection(vect)).toBeNull();
  });
});

describe('measuring a home', () => {
  test('joined sections are measured once around the outside', () => {
    expect(measure(HOUSE, GARAGE)).toEqual({ ok: true, wallsFt: 220, aroundCageFt: null, looseCage: false });
  });
  test.each(['FINISHED GARAGE', 'UNFINISHED PORCH'])('%s is part of the house', (name) => {
    expect(measure(HOUSE, { ...GARAGE, DESCRIB: name })).toMatchObject({ ok: true, wallsFt: 220 });
  });
  test('a cage that shares a wall adds its three open sides', () => {
    expect(measure(HOUSE, CAGE)).toMatchObject({ wallsFt: 180, aroundCageFt: 230 });
  });
  test('a joined patio counts in the way around the cage, never in the walls', () => {
    const patio = row('PATIO-GOOD', 'A1A1L0CD15R20U15L20', 300);
    expect(measure(HOUSE, patio)).toMatchObject({ wallsFt: 180, aroundCageFt: null });
    expect(measure(HOUSE, CAGE, patio)).toMatchObject({ wallsFt: 180, aroundCageFt: 260 });
  });
  test('a cage that reaches the house only across a patio is not counted', () => {
    const patio = row('PATIO-GOOD', 'A1A1U40R10CU10R30D10L30', 300);
    const cage = row('CAGE 1 STORY', 'A1A2U50R10CU25R30D25L30', 750);
    expect(measure(HOUSE, patio, cage)).toMatchObject({ aroundCageFt: null, looseCage: true });
  });
  test('a cage away from the house is not counted', () => {
    expect(measure(HOUSE, row('CAGE 1 STORY', 'A1A2U60R10CU25R30D25L30', 750))).toMatchObject({ aroundCageFt: null, looseCage: true });
  });
  test('a cage drawn wholly inside the house is not one to go around', () => {
    const inside = row('CAGE 1 STORY', 'A1A1U10R10CU20R20D20L20', 400);
    const patio = row('PATIO-GOOD', 'A1A1L0CD15R20U15L20', 300);
    expect(measure(HOUSE, inside, patio)).toMatchObject({ ok: true, wallsFt: 180, aroundCageFt: null });
  });
  test('open ground closed in by the house, or reached only through a slanted gap, is not guessed', () => {
    const slantedGap = row('', 'A1A0CU40R20VD15R15R1VU15L15R29D40L50', 1985);
    expect(measure(slantedGap)).toEqual({ ok: false, reason: 'enclosed_ground' });
  });
  test('a cage drawn part way over the house is a misread drawing, not a loose cage', () => {
    // Against the side wall, then drawn 10 ft into the house.
    expect(measure(HOUSE, row('CAGE 1 STORY', 'A1A2U5R50CU30R25D30L25', 750)).ok).toBe(true);
    expect(measure(HOUSE, row('CAGE 1 STORY', 'A1A2U5R40CU30R25D30L25', 750))).toEqual({ ok: false, reason: 'sections_overlap' });
  });

  test('a patio drawn part way over the cage is a misread drawing', () => {
    const cage = row('CAGE 1 STORY', 'A1A2U5R50CU30R25D30L25', 750);
    expect(measure(HOUSE, cage, row('PATIO-GOOD', 'A1A3U5R75CU30R25D30L25', 750))).toMatchObject({ aroundCageFt: 280 });
    expect(measure(HOUSE, cage, row('PATIO-GOOD', 'A1A3U5R65CU30R25D30L25', 750))).toEqual({ ok: false, reason: 'sections_overlap' });
  });

  test('a cage drawn around the house without touching it does not join it', () => {
    const around = row('CAGE 1 STORY', 'A1A2D2L2CU44R54D44L54', 2376);
    expect(measure(HOUSE, around)).toMatchObject({ wallsFt: 180, aroundCageFt: null, looseCage: true });
  });

  test('a cage drawn in two parts side by side is one cage: stations go around both', () => {
    const near = row('CAGE 1 STORY', 'A1A2U5R50CU30R25D30L25', 750);
    const far = row('CAGE 1 STORY', 'A1A2U5R75CU30R25D30L25', 750);
    expect(measure(HOUSE, near, far)).toMatchObject({ aroundCageFt: 280, looseCage: false });
  });

  test('a second cage drawn around the house and its cage adds nothing', () => {
    const around = row('CAGE 2 STORY', 'A1A2D2L2CU44R94D44L94', 4136);
    const cage = row('CAGE 1 STORY', 'A1A2U5R50CU30R25D30L25', 750);
    expect(measure(HOUSE, cage)).toMatchObject({ aroundCageFt: 230 });
    expect(measure(HOUSE, cage, around)).toMatchObject({ aroundCageFt: 230, looseCage: true });
  });

  test('a slab larger than the cage that stands on it is part of the way around', () => {
    const cage = row('CAGE 1 STORY', 'A1A2U5R50CU20R20D20L20', 400);
    expect(measure(HOUSE, cage, row('PATIO-GOOD', 'A1A3U5R50CU30R30D30L30', 900))).toMatchObject({ wallsFt: 180, aroundCageFt: 240 });
  });

  test('a cage whose slanted wall only runs close to the house is refused, not joined', () => {
    const slanted = row('', 'A1A0CU40VR30U1D41L30', 1215);
    const beside = row('CAGE 1 STORY', 'A1A2U40L1CVR30U1U20L30D21', 615);
    expect(measure(slanted, beside)).toEqual({ ok: false, reason: 'section_unreadable' });
  });

  test('a gap in the outline too narrow to be real is refused, not skipped over', () => {
    expect(measure(row('', 'A1A0CU40R10VD1R30R1VU1L30R39D40L50', 1999))).toEqual({ ok: false, reason: 'section_unreadable' });
  });

  test('a cage drawn mostly, not wholly, inside the house is a misread drawing', () => {
    expect(measure(HOUSE, row('CAGE 1 STORY', 'A1A2U5R27CU30R25D30L25', 750))).toEqual({ ok: false, reason: 'sections_overlap' });
  });

  test('a section with no ground of its own cannot join two buildings', () => {
    const apart = row('GARAGE', 'A1A0R80CU20R20D20L20', 400);
    expect(measure(HOUSE, apart)).toEqual({ ok: false, reason: 'not_one_building' });
    for (const empty of ['A1A0CU0R0D0L0', 'A1A0CU5D5']) {
      expect(measure(HOUSE, apart, row('OPEN PORCH', empty, 1))).toEqual({ ok: false, reason: 'section_unreadable' });
    }
  });

  test('a sliver too thin to place is refused, not taken as part of the house', () => {
    const sliver = row('OPEN PORCH', 'A1A1R70CVU20R20U1VD21L20', 10);
    expect(measure(HOUSE, sliver)).toEqual({ ok: false, reason: 'section_unreadable' });
  });

  test('a drawing far past any real home is refused before it is read', () => {
    const many = Array.from({ length: 41 }, () => GARAGE);
    expect(measureCountyDrawing([HOUSE, ...many])).toEqual({ ok: false, reason: 'drawing_too_large' });
    expect(measureCountyDrawing([row('', `A1A0C${'U1R1D1L1'.repeat(400)}`, 2000)])).toEqual({ ok: false, reason: 'drawing_too_large' });
  });

  test('a cage that only overlaps a corner of the house does not join it', () => {
    const corner = row('CAGE 1 STORY', 'A1A2U39R49CU25R30D25L30', 750);
    expect(measure(HOUSE, corner)).toMatchObject({ wallsFt: 180, aroundCageFt: null, looseCage: true });
  });
  test('sections stacked on the same ground count once toward the smallest house', () => {
    const small = row('', 'A1A0CU15R15D15L15', 225);
    expect(measure(small, { ...small, DESCRIB: 'OPEN PORCH' })).toEqual({ ok: false, reason: 'house_too_small' });
  });
  test('a diagonal wall is rounded up, so no station is dropped', () => {
    expect(measure(row('', 'A1A0CU37VU3R3R48D40L51', 2036))).toMatchObject({ wallsFt: 181 });
  });
  test('a corner drawn twice changes nothing', () => {
    expect(measure(row('', 'A1A0CU40R0R50D40L50', 2000))).toMatchObject({ wallsFt: 180 });
  });
  test('a porch inside the cage joins the house through it', () => {
    const porch = row('OPEN PORCH', 'A1A3U65R10CR30D8L30U8', 240);
    expect(measure(HOUSE, CAGE, porch)).toMatchObject({ ok: true, wallsFt: 180, aroundCageFt: 230 });
  });
  test('a porch drawn over the garage counts once', () => {
    const stacked = row('OPEN PORCH', 'A1A1R50CU20R20D20L20', 400);
    expect(measure(HOUSE, GARAGE, stacked)).toMatchObject({ ok: true, wallsFt: 220 });
  });
  test('decks, docks and upper floors are left out', () => {
    expect(measure(HOUSE, row('WOOD DECK ATTACHED', 'nonsense', 0), row('UPPER STORY', 'nonsense', 0))).toMatchObject({ wallsFt: 180 });
  });
});

describe('anything doubtful keeps the formula', () => {
  test.each([
    ['no drawing', [], 'no_drawing'],
    ['two buildings', [HOUSE, row('', 'A1A0CU40R50D40L50', 2000, '2')], 'several_buildings'],
    ['a name we do not know', [HOUSE, row('HELIPAD', 'A1A0CU10R10D10L10', 100)], 'unknown_section'],
    ['a section that does not close', [row('', 'A1A0CU40R50D40L45', 2000)], 'section_unreadable'],
    ['an outline drawn twice over', [row('', 'A1A0CU20R50D20L50U20R50D20L50', 2000)], 'section_unreadable'],
    ['a wall drawn back over itself', [row('', 'A1A0CU40R60L10D40L50', 2000)], 'section_unreadable'],
    ['two squares that touch at a corner', [row('', 'A1A0CU20R20D20L20D20L20U20R20', 800)], 'section_unreadable'],
    ['an outline that crosses itself', [row('', 'A1A0CR40U40L20D60L20U20', 1200)], 'section_unreadable'],
    ['an area off by more than 1%', [row('', 'A1A0CU40R50D40L50', 2030)], 'section_area_mismatch'],
    ['a garage away from the house', [HOUSE, row('ATTACHED GARAGE', 'A1A1R90CU20R20D20L20', 400)], 'not_one_building'],
    ['a garage across the cage', [HOUSE, CAGE, row('ATTACHED GARAGE', 'A1A1U65R10CU20R20D20L20', 400)], 'not_one_building'],
    ['a porch across the cage', [HOUSE, CAGE, row('OPEN PORCH', 'A1A1U65R10CU20R20D20L20', 400)], 'not_one_building'],
    ['a section half inside another', [HOUSE, row('ATTACHED GARAGE', 'A1A1R40CU20R20D20L20', 400)], 'sections_overlap'],
    ['no main section', [GARAGE], 'no_main_section'],
    ['a shed-size house', [row('', 'A1A0CU10R20D10L20', 200)], 'house_too_small'],
  ])('%s', (_name, rows, reason) => {
    expect(measureCountyDrawing(rows)).toEqual({ ok: false, reason });
  });
});
