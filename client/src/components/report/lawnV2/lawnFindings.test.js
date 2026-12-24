// The lawn web report's plain-words rules (owner 2026-12-24). Synthetic data only.
import { describe, expect, it } from 'vitest';
import { STORY_COPY, lawnStory, otherCards, summaryAddsNothing, waterLine } from './lawnFindings';

const LEAF = 'Leaf spotting consistent with gray leaf spot was observed. Location: Throughout inspected lawn. Extent: Scattered patches.';
const SEDGE = 'Sedge growth was observed; the species has not been confirmed. Location: Throughout inspected lawn. Extent: Scattered patches.';
const PUSLEY = 'Pusley was observed in the lawn. Location: Back yard. Extent: Widespread.';
const WEEDS = 'Treated weeds stop growing within hours, then yellow or redden and die back over about 1 to 4 weeks, depending on the weed and the weather.';
const DRY = 'Stay off treated areas until the application has dried.';
const PURPOSE = { fungicide: 'Fungus control application', herbicide: 'Targeted weed treatment', preemergent: 'Weed prevention application', insecticide: 'Lawn insect control', fertilizer: 'Lawn nutrient application', micros: 'Lawn nutrient application' };
const purposeOf = (app) => PURPOSE[app.product.category] || 'Lawn treatment application';
const zones = [{ id: 'a', label: 'Front yard' }, { id: 'b', label: 'Back yard' }, { id: 'c', label: 'Side yards' }];
const product = (category, { method = 'broadcast_spray', targets = [], ...facts } = {}) => ({
  method, targets, zone_ids: ['a', 'b', 'c'], product: { name: `Test ${category}`, category, reentry_hours: 0, reentry_summary: DRY, ...facts },
});
const FUNGICIDE = product('fungicide', { targets: ['Large patch', 'Gray leaf spot'] });
const SPOT_SEDGE = product('herbicide', { method: 'spot_treatment', targets: ['Yellow nutsedge', 'Kyllinga'] });
const BROADLEAF = product('herbicide', { targets: ['Dollarweed'] });
const FEED = product('fertilizer');
const MICROS = product('micros', { targets: ['Iron chlorosis (yellowing turf)'] });

const visit = ({ findings = [], applications = [], v2 = {}, ...rest } = {}) => ({
  serviceLine: 'lawn', zones, applications, applicationMade: applications.length > 0,
  findings: findings.map((title) => ({ title })),
  lawnLayout: { mowingRange: { grassLabel: 'St. Augustine' } },
  dynamicContext: { reentry: { targets: [{ durationMin: 30, readyAt: '2026-10-09T15:00:00Z' }] } },
  reportV2: { lead: {}, photos: [{}], ...v2 }, ...rest,
});
const story = (options) => lawnStory(visit(options), purposeOf);

describe('what we found and what we did', () => {
  it('names the treatment only when a product on this visit lists the finding', () => {
    const { cards } = story({ findings: [LEAF, SEDGE], applications: [FUNGICIDE, SPOT_SEDGE] });
    expect(cards.map(({ title, saw, did }) => [title, saw, did])).toEqual([
      ['Leaf spots', 'Scattered patches that look like gray leaf spot, a lawn disease.', 'Treated the whole lawn with fungus control.'],
      ['Sedge, a grass-like weed', 'Scattered patches.', 'Spot-treated it with weed control.'],
    ]);
  });

  it('claims nothing when no product matches: the wrong weed, a prevention product, an empty target list, no product', () => {
    const none = (finding, applications) => expect(story({ findings: [finding], applications }).cards[0].did).toBeNull();
    none(PUSLEY, [BROADLEAF]);
    none(PUSLEY, [product('preemergent', { targets: ['Pusley'] })]);
    none(PUSLEY, [product('herbicide')]);
    none(LEAF, [product('fungicide', { targets: ['Dollar spot'] })]);
    none(LEAF, []);
    expect(story({ findings: [PUSLEY], applications: [BROADLEAF] }).headline).toBe('We applied weed control to your lawn.');
  });

  it('a visit area short of the whole lawn, or an inferred method, is never called the whole lawn', () => {
    const did = (extra) => story({ findings: [LEAF], applications: [{ ...FUNGICIDE, ...extra }] }).cards[0].did;
    expect(did({ zone_ids: ['a'] })).toBe('Treated them with fungus control.');
    expect(did({ methodInferred: true })).toBe('Treated them with fungus control.');
  });

  it('zones that list only the areas serviced are not proof of the whole lawn', () => {
    const did = (...labels) => story({ findings: [LEAF], zones: labels.map((label, i) => ({ id: 'abcd'[i], label })), applications: [{ ...FUNGICIDE, zone_ids: ['a', 'b', 'c', 'd'].slice(0, labels.length) }] }).cards[0].did;
    const plain = 'Treated them with fungus control.';
    const whole = 'Treated the whole lawn with fungus control.';
    expect(did('Front yard', 'Left side yard')).toBe(plain);
    expect(did('Front yard', 'Back yard')).toBe(plain);
    expect(did('Front yard', 'Back yard', 'Left side yard')).toBe(plain);
    expect(did('Front yard', 'Back yard', 'Left side')).toBe(plain);
    expect(did('Front perimeter', 'Rear perimeter', 'Left perimeter', 'Right perimeter')).toBe(plain);
    expect(did('Front yard', 'Back yard', 'Side yards')).toBe(whole);
    expect(did('Front yard', 'Back yard', 'Left side yard', 'Right side yard')).toBe(whole);
  });

  it('a finding in one yard is not claimed by a product applied in another', () => {
    const spot = (zone_ids) => [{ ...product('herbicide', { method: 'spot_treatment', targets: ['Pusley'] }), zone_ids }];
    const did = (zone_ids, finding = PUSLEY) => story({ findings: [finding], applications: spot(zone_ids) }).cards[0].did;
    expect(did(['a'])).toBeNull();
    expect(did(['b'])).toBe('Spot-treated it with weed control.');
    expect(did(['c'], PUSLEY.replace('Back yard', 'Left side yard'))).toBe('Spot-treated it with weed control.');
    expect(did(['a'], PUSLEY.replace('Back yard', 'Left side yard'))).toBeNull();
  });

  it('a suspected finding keeps its hedge, and a library finding with no treatment keeps the technician\'s statement', () => {
    const [patch, damp] = story({ findings: [
      'Circular patches of yellowing and declining turf were consistent with possible large patch. Location: Front yard.',
      'Standing water was observed. Location: Back yard. Extent: Isolated spot.',
    ], applications: [FUNGICIDE] }).cards;
    expect(patch).toMatchObject({ title: 'Possible large patch', did: 'Treated the whole lawn with fungus control.' });
    expect(patch.saw).toContain('consistent with possible large patch. Seen in the front yard.');
    expect(damp).toMatchObject({ title: 'Standing water', saw: 'Standing water was observed. An isolated spot in the back yard.', did: null });
  });

  it('a stored row that is not proven form text is never printed, and never read as "no problems"', () => {
    const raw = story({ findings: ['gate code 1234, looks like fungus'] });
    expect(raw.cards).toEqual([]);
    expect(raw.unproven).toBe(true);
  });

  it('pale color comes from the saved photo note and is fed only by a product aimed at color', () => {
    const v2 = { photoSummary: 'The color is pale green.' };
    expect(story({ v2, applications: [FEED, MICROS] }).cards[0]).toMatchObject({ title: 'Pale color', did: STORY_COPY.didFed });
    expect(story({ v2, applications: [FEED] }).cards[0].did).toBeNull();
    expect(story({ v2: { photoSummary: 'There is no pale green color.' } }).cards).toEqual([]);
  });

  it('the general photo cards are left out beside a real finding or a clear check, and stay when nothing else answers', () => {
    const vague = { category: 'damage', confidence: 'ai_supported', headline: 'A few stress patterns to monitor' };
    const step = { ...vague, customerAction: 'Check the zone by the fence.' };
    const water = { category: 'water', confidence: 'area_estimated', headline: 'The lawn is likely getting too much water' };
    expect(otherCards([vague, step, water], story({ findings: [LEAF] }))).toEqual([step, water]);
    expect(otherCards([vague], story({ findings: ['No lawn issues observed this visit'] }))).toEqual([]);
    expect(otherCards([vague], story())).toEqual([vague]);
  });

  it('the weed timeline moves into the treated weed card and stays on the page without one', () => {
    const v2 = { lead: { whatToExpect: `${WEEDS} Greening builds gradually as the feed releases.` } };
    const treated = story({ findings: [SEDGE], applications: [SPOT_SEDGE], v2 });
    expect(treated.cards[0].expect).toBe(STORY_COPY.weedExpect);
    expect(treated.expect).toBe('Greening builds gradually as the feed releases.');
    expect(story({ findings: [PUSLEY], applications: [BROADLEAF], v2 }).expect).toContain(WEEDS);
  });
});

describe('the headline, the products line and the next visit', () => {
  it('says what was treated, then what was fed', () => {
    const full = story({ findings: [LEAF, SEDGE], applications: [FUNGICIDE, SPOT_SEDGE, FEED, MICROS] });
    expect(full.headline).toBe('We treated your lawn for leaf spots and sedge, and fed it for better color.');
    expect(full.productsIntro).toBe('Four products, each used for a reason above or to feed the lawn.');
    expect(full.next).toBe('We’ll check the leaf spots and the sedge again, and compare them with today’s photos.');
    expect(story({ applications: [BROADLEAF, FEED] }).headline).toBe('We applied weed control to your lawn and fed it.');
    expect(story({ applications: [BROADLEAF, FEED] }).productsIntro).toBe(STORY_COPY.productsPlain);
    expect(story({ findings: [LEAF], applications: [FUNGICIDE, BROADLEAF, FEED] }).headline).toBe('We treated your lawn for leaf spots, applied weed control, and fed it.');
  });

  it('no products: no treatment is claimed; an unknown verdict or a declined visit keeps the saved result', () => {
    expect(story().headline).toBe('We checked your lawn. No treatment was applied on this visit.');
    expect(story({ findings: [LEAF] }).headline).toBe('We checked your lawn and found leaf spots. No treatment was applied on this visit.');
    expect(story({ applicationMade: null }).headline).toBeNull();
    expect(story({ visitOutcome: 'customer_declined' }).headline).toBeNull();
    expect(story().next).toBeNull();
  });
});

describe('walking on the lawn: the strictest product decides', () => {
  const GRANULES = product('fertilizer', { method: 'granular_broadcast', reentry_summary: 'Stay off treated areas until the product has been watered in and the turf is dry.' });
  const walkOn = (applications, reentry) => story({ applications, ...(reentry ? { dynamicContext: { reentry } } : {}) }).walkOn;

  it('sprays: once dry; any granular or watered-in product: once watered in and dry', () => {
    expect(walkOn([FUNGICIDE, SPOT_SEDGE])).toEqual({ badge: 'OK to walk on once dry', text: STORY_COPY.dryText });
    expect(walkOn([FUNGICIDE, GRANULES])).toEqual({ badge: 'OK once watered in and dry', text: STORY_COPY.wateredText });
    expect(walkOn([product('insecticide', { irrigation_required: true })]).text).toBe(STORY_COPY.wateredText);
  });

  it('the condition saved with the visit decides, in both directions', () => {
    expect(walkOn([FUNGICIDE], { condition: { rule: 'watered_in_and_dry', text: 'x' } }).text).toBe(STORY_COPY.wateredText);
    // a granule whose label says to hold the water, or none, is saved as plain "dry"
    expect(walkOn([product('fertilizer', { method: 'granular_broadcast' })], { condition: { rule: 'dry', text: 'x' } }).text).toBe(STORY_COPY.dryText);
    expect(walkOn([FUNGICIDE], { condition: { text: 'Stay off until your technician calls.' } })).toBeNull();
  });

  it('a label with its own waiting time, or no drying rule, keeps the saved re-entry line', () => {
    expect(walkOn([FUNGICIDE, product('herbicide', { reentry_hours: 12 })])).toBeNull();
    expect(walkOn([product('herbicide', { reentry_summary: 'Keep off for 24 hours.' })])).toBeNull();
    expect(walkOn([product('herbicide', { reentry_hours: null, reentry_summary: '' })])).toBeNull();
    expect(walkOn([FUNGICIDE], { targets: [{ durationMin: 720 }] })).toBeNull();
    // a short window an admin corrected on the visit
    expect(walkOn([FUNGICIDE], { targets: [{ durationMin: 45 }] })).toBeNull();
    expect(walkOn([])).toBeNull();
  });
});

describe('the photo note', () => {
  const note = (photoSummary, findings = []) => story({ findings, v2: { photoSummary } }).photoNote;

  it('turns the technical note into plain words and drops the photo-quality sentence', () => {
    expect(note('The St. Augustine turf displays solid overall stand density with minimal weed pressure across the captured area. A widespread pale yellow-green color stress is present, along with shredded blade tips from dull mower cuts. Clear wide and close-up views allowed for a reliable assessment of canopy health.', [SEDGE]))
      .toBe('Your St. Augustine is thick overall. The color is a pale yellow-green, and the grass tips are shredded, which usually means a dull mower blade.');
  });

  it('never contradicts a recorded finding, and leaves a plain note as saved', () => {
    const plain = 'Your St. Augustine lawn has good coverage with few visible weeds and one thin spot to watch.';
    expect(note(plain)).toBe(plain);
    expect(note(plain, [SEDGE])).toBe('Your St. Augustine is thick overall.');
    expect(note('There is no visible disease.', [LEAF])).toBeNull();
    expect(note(null)).toBeNull();
  });
});

describe('the visit summary and the water line', () => {
  it('a stock summary adds nothing; any other sentence keeps it', () => {
    const facts = story({ findings: [LEAF, SEDGE] });
    const stock = `We completed the Every 6 Weeks Lawn Care Service visit in Front yard, Back yard, Side yards. The technician documented the work performed and the areas addressed during the visit. The technician noted ${LEAF}; ${SEDGE}.`;
    expect(summaryAddsNothing(stock, facts)).toBe(true);
    expect(summaryAddsNothing(`${stock} The gate was left open for the dog.`, facts)).toBe(false);
  });

  it('compares rain, or rain and sprinklers with a schedule on file, with the target range', () => {
    const rain = (rainInches) => waterLine({ rainInches, targetInches: 1, scheduleOnFile: false });
    expect(rain(1.57)).toBe('You got 1.57 inches of rain, which is more than your lawn needed this week.');
    expect(rain(1.25)).toBe('You got 1.25 inches of rain, which is about what your lawn needed this week.');
    expect(rain(0)).toBe('You got no measurable amount of rain, which is less than your lawn needed this week.');
    expect(waterLine({ rainInches: 1.2, irrigationInches: 0.75, totalInches: 1.95, targetInches: 1.75, scheduleOnFile: true }))
      .toBe('Rain and your sprinklers gave the lawn 1.95 inches of water, which is about what it needed this week.');
    expect(waterLine({ rainInches: null, targetInches: 1 })).toBeNull();
    expect(waterLine({ rainInches: 1, targetInches: 1, rainCard: true })).toBeNull();
  });
});
