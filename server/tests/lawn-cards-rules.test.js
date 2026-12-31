// Lawn assessment cards: what code alone decides, and the words no customer line may carry.
const { allowedFor } = require('../services/lawn-cards/facts');
const { lineViolations } = require('../services/lawn-cards/checks');

const RULES_ON_FILE = [{
  restricted_nitrogen: true, restricted_start_month: 6, restricted_start_day: 1, restricted_end_month: 9, restricted_end_day: 30,
}];
const NEW_SOD = { laid_on: '2026-11-11', days_since: 43, covers: 'whole', area: null, still_rooting: true, recorded: 'staff' };

const ENV = { ...process.env };
beforeEach(() => { process.env.GATE_LAWN_V13 = 'true'; });
afterEach(() => { process.env = { ...ENV }; });

describe('what we may promise', () => {
  test('new sod holds weed and insect treatment that the program has this month', () => {
    const established = allowedFor({ grass: 'st_augustine', ordinances: RULES_ON_FILE, today: '2026-12-24' });
    expect(established.actionIds).toContain('treat_weeds');
    const sodded = allowedFor({ grass: 'st_augustine', sod: NEW_SOD, ordinances: RULES_ON_FILE, today: '2026-12-24' });
    expect(sodded.actionIds).not.toContain('treat_weeds');
    expect(sodded.actionIds).toContain('check_roots');
    expect(allowedFor({ grass: 'st_augustine', sod: { ...NEW_SOD, laid_on: '2026-02-10' }, ordinances: RULES_ON_FILE, today: '2026-04-10' }).actionIds).not.toContain('feed');
    expect(sodded.requiredTipIds).toEqual(['sod_date', 'skip_weed_killer']);
    const fresh = allowedFor({ grass: 'st_augustine', sod: { ...NEW_SOD, laid_on: '2026-12-14' }, ordinances: RULES_ON_FILE, today: '2026-12-24' });
    expect(fresh.actionIds.filter((id) => /treat_(weeds|insects|dry_spots)|feed/.test(id))).toEqual([]);
  });

  test('a grass we do not know holds weed treatment, and bahia is treated like St. Augustine', () => {
    const treatments = (grass) => allowedFor({ grass, ordinances: RULES_ON_FILE, today: '2026-12-24' }).actionIds.filter((id) => /^treat_|^feed$/.test(id));
    expect(treatments('st_augustine')).toContain('treat_weeds');
    expect(treatments(null)).not.toContain('treat_weeds');
    expect(treatments('mixed')).not.toContain('treat_weeds');
    expect(treatments('bahia')).toEqual(treatments('st_augustine'));
  });

  test('feeding with nitrogen is held in the county window and when no rule is on file', () => {
    const feeds = (today, ordinances) => allowedFor({ grass: 'st_augustine', ordinances, today }).actionIds.includes('feed');
    expect(feeds('2026-04-10', RULES_ON_FILE)).toBe(true);
    expect(feeds('2026-04-10', [])).toBe(false);
    expect(feeds('2026-04-10', [{ ...RULES_ON_FILE[0], restricted_start_month: 4 }])).toBe(false);
    // A window that opens late in the month, and a rule with a date missing.
    expect(feeds('2026-04-10', [{ ...RULES_ON_FILE[0], restricted_start_month: 4, restricted_start_day: 28 }])).toBe(false);
    expect(feeds('2026-04-10', [{ ...RULES_ON_FILE[0], restricted_end_day: null }])).toBe(false);
  });

  test('the program being off holds every treatment', () => {
    delete process.env.GATE_LAWN_V13;
    expect(allowedFor({ grass: 'st_augustine', ordinances: RULES_ON_FILE, today: '2026-12-24' }).actionIds.filter((id) => /^treat_|^feed$/.test(id))).toEqual([]);
  });
});

describe('the fixed checks', () => {
  const ctx = { grass: 'st_augustine', hasSod: true };
  test.each([
    ['see', 'Your lawn scored 62/100.'],
    ['see', 'We will spray the weeds.'],
    ['see', 'Chinch bugs are in the front yard.'],
    ['title', 'Bermudagrass in the lawn'],
    ['title', 'Gray leaf spots in the shade'],
    ['could_be', 'This is large patch.'],
    ['could_be', 'It could be dry soil. This is large patch.'],
    ['could_be', 'This is large patch, which can spread.'],
    ['could_be', 'You have chinch bugs and they may spread.'],
    ['could_be', 'Chinch bugs are present and may spread.'],
    ['could_be', 'This is large patch and can spread.'],
    ['could_be', 'We found large patch that may spread.'],
    ['could_be', 'This large patch may spread.'],
    ['could_be', 'The chinch bugs in your lawn can spread quickly.'],
    ['could_be', 'Chinch bugs can spread quickly.'],
    ['could_be', 'It could be weeds that Blindside controls.'],
    ['could_be', 'It could be a fungus velista stops.'],
    ['see', 'Tan spots show where Dimension went down.'],
    ['could_be', 'It might look like dry soil, yet we found chinch bugs.'],
    ['intro', 'We control the weeds.'],
    ['intro', 'We’re on it.'],
    ['intro', 'Give new sod a deep soaking every morning.'],
    ['intro', 'Leave the sprinklers on each morning.'],
    ['could_be', 'Chinch bugs damage the lawn and may spread.'],
    ['could_be', 'It could be dry soil and heat, and chinch bugs chew the edges.'],
    ['could_be', 'It could be a St. Augustine disease. Chinch bugs chew the edges.'],
    ['could_be', 'It could be dry soil, chinch bugs are present or a dull blade.'],
    ['could_be', 'It could be dry soil, or this is large patch.'],
    ['could_be', 'It could be dry soil, there are grubs, or shade.'],
    ['see', 'Brown patch disease shows by the walk.'],
    ['see', 'A large patch fungus shows by the walk.'],
    ['could_be', 'It could be dry soil. Brown patch is at the edges.'],
    ['see', 'The side yard gate code is 4471.'],
    ['see', 'The gate opens with four four seven one.'],
    ['see', 'The passphrase is rosemary.'],
    ['see', 'The passcode is rosemary.'],
    ['see', 'The grass is pressed flat by the keypad.'],
    ['see', 'Say rosemary to get in.'],
    ['intro', 'Uneven spots need watering.'],
    ['intro', 'You can see it needs a treatment.'],
    ['intro', 'You can spray weed killer now.'],
    ['intro', 'Turn on your sprinklers each morning.'],
    ['see', { text: 'Tan patches show.' }],
    ['could_be', 'It could be dry soil, and chinch bugs are present.'],
    ['could_be', 'It could be dry soil and chinch bugs attack it.'],
    ['could_be', 'Dry soil may explain the tan spots, and chinch bugs are feeding at the edges.'],
    ['could_be', 'Dry soil may explain the tan spots, and chinch bugs chew the edges.'],
    ['could_be', 'It could be dry soil — chinch bugs chew the edges.'],
    ['intro', 'The weeds will be treated on our first visit.'],
    ['intro', 'The weeds get treated on our first visit.'],
    ['intro', 'Watering every morning is best for new sod.'],
    ['intro', 'For now, water at dawn.'],
    ['intro', 'Until then, keep the soil damp.'],
    ['could_be', 'Dry soil may be the cause. Water each morning.'],
    ['intro', 'The lawn will recover in two weeks.'],
    ['could_be', 'It could be dry soil, so water it every day.'],
    ['could_be', 'It could be weeds that Celsius clears up.'],
    ['could_be', 'It could be pests, and our products are safe.'],
    ['intro', 'We guarantee a green lawn.'],
    ['intro', 'It costs $660 a year.'],
  ])('refuses %s: %s', (field, line) => {
    expect(lineViolations(field, line, ctx)).not.toEqual([]);
  });

  test.each([
    ['headline', 'your new sod is mostly green'],
    ['title', 'A finer grass growing through your sod'],
    ['see', 'One yellowing blade has small dark spots. A few blade tips are torn.'],
    ['could_be', 'New sod can brown in spots while it roots. Dry soil, missed sprinkler coverage or insects can look the same.'],
    ['could_be', 'It could be bermudagrass. A close look can tell.'],
    ['could_be', 'This may be large patch, which can spread.'],
    ['could_be', 'The grass is thin there and could have chinch bugs.'],
    ['could_be', 'Insects or a dull mower blade can look the same.'],
    ['could_be', 'Too little water or insect damage can look the same.'],
    ['could_be', 'Drought may be the cause.'],
    ['could_be', 'It could be dry soil and heat beside the concrete, chinch bugs or mowing too low.'],
    ['could_be', 'It could be shade and crowding from the tree, dry soil or old damage from chinch bugs.'],
    ['could_be', 'It could be young St. Augustine shoots, bermudagrass or crabgrass.'],
    ['could_be', 'It could be new sod drying out before it has rooted, large patch fungus or chinch bugs.'],
    ['see', 'A large patch beside the concrete is bare and brown.'],
    ['could_be', 'It could be thin grass letting weeds in or weak grass along the edge.'],
    ['see', 'Two pale tracks are long and run side by side down the yard.'],
    ['see', 'Long, pale wheel tracks run down the center of the side yard. The grass along them is worn and pressed flat.'],
    ['could_be', 'It could be shade and tree roots competing for water or uneven watering. The brown patch sits by the tree.'],
    ['see', 'There is a small brown patch by the walk. You can see bare runners.'],
    ['could_be', 'It could be a leaf fungus. We can’t tell from a photo.'],
    ['could_be', 'It could be dry soil, insects, or a leaf fungus.'],
    ['could_be', 'Dry soil and insects can look the same.'],
    ['could_be', 'Large patch can cause rings like these.'],
    ['could_be', 'Spots can be a leaf fungus or normal stress on new sod. Water stress can look the same.'],
  ])('passes %s: %s', (field, line) => {
    expect(lineViolations(field, line, ctx)).toEqual([]);
  });

  test('sod is named only when it is on file', () => {
    expect(lineViolations('title', 'Tan spots in your sod', { grass: 'st_augustine', hasSod: false })).toEqual(['sod_not_on_file']);
  });
});

// The page's half of the naming gate (lawn-diagnostic-public.test.js holds the other): no cause is ever stated.
test.each(['chinch bugs', 'large patch', 'gray leaf spot', 'grubs', 'sod webworms', 'a leaf fungus', 'drought', 'nutsedge'])('%s is printed as a possibility or not at all', (cause) => {
  const { lineViolations } = require('../services/lawn-cards/checks');
  const codes = (field, line) => lineViolations(field, line, { grass: 'st_augustine', hasSod: true });
  [`This is ${cause}.`, `You have ${cause}.`, `The lawn has ${cause} and may thin out.`, `It could be dry soil, and there is ${cause} too.`, `We found ${cause}.`].forEach((line) => expect(codes('could_be', line)).not.toEqual([]));
  ['headline', 'intro', 'title', 'see'].forEach((field) => expect(codes(field, `It could be ${cause}`)).not.toEqual([]));
  expect(codes('could_be', `It could be ${cause}. A close look can tell.`)).toEqual([]);
});
