/** Rates, steps, safety gear and pest ID read aloud in the glasses (services/glasses-reading.js). No database. */
const { READING } = require('../services/glasses-reading');

const product = (over, words, before) => READING.get_product_info({ name: 'Fixture SC', uses: [], safety: { ppe: 'Gloves and eyewear.', reentry: 'Keep pets off until dry.' }, ...over }, words, before);
const use = (name, rate = '10 g per gallon of water', over = {}) => ({ use: name, rates: [{ rate }], ...over });
const plan = (visits, over) => ({ protocol: { name: 'Fixture Protocol', visits, ...over } });
const steps = (result, words, before) => READING.get_protocol(result, words, before);

describe('a rate', () => {
  test('the start rate first, then the amount asked for, the limits; the other steps when they fit', () => {
    const uses = [{ use: 'Armyworms, lawn', water: '2 gal per 1,000 sq ft', note: 'At most 1 fl oz per 1,000 sq ft a year.', rates: [
      { step: 'Low', rate: '0.18 fl oz per 1,000 sq ft' }, { step: 'Medium', start_here: true, rate: '0.22 fl oz per 1,000 sq ft', amount: '0.66 fl oz', water_gal: 6, covers_sqft: 3000 }] }];
    expect(product({ uses }, 'armyworms on 3000 feet')).toEqual({ ends: 'phone', say: 'Fixture SC, Armyworms, lawn: start at 0.22 fluid ounces per 1,000 square feet. '
      + 'That is 0.66 fluid ounces in 6 gallons, for 3000 square feet. At most 1 fluid ounce per 1,000 square feet a year. Water: 2 gallons per 1,000 square feet. More is on your phone.' });
  });
  test.each([
    ['the pest is not named', 'rate for this one'],
    ['the pest is one the label leaves out', 'rate for brown recluse spiders'],
    ['only a general word fits', 'rate for bed bugs'],
    ['he names another kind of it', 'how much for fire ants'],
  ])('no rate is said when %s', (_label, words) => {
    const { say, ends, asksAloud } = product({ uses: [use('Ants'), use('Spiders (not brown recluse)', '30 g per gallon of water'), use('Chinch bugs')] }, words);
    expect(say).toBe('Fixture SC has 3 rates. Which one? Ants. Spiders (not brown recluse). Chinch bugs.');
    expect({ ends, asksAloud }).toEqual({ ends: null, asksAloud: true });
  });
  test('the longer name wins, and the place decides between two of one pest', () => {
    expect(product({ uses: [use('Ants'), use('Carpenter ants', '20 g per gallon of water')] }, 'carpenter ants').say).toBe('Fixture SC, Carpenter ants: 20 grams per gallon of water.');
    const both = [use('Fleas, lawn', '1 oz per gallon of water'), use('Fleas, inside', '2 oz per gallon of water')];
    expect(product({ uses: both }, 'fleas inside').say).toBe('Fixture SC, Fleas, inside: 2 ounces per gallon of water.');
    expect(product({ uses: both }, 'fleas').say).toMatch(/^Fixture SC has 2 rates for that\. Which one\?/);
  });
  test.each([
    ['how much for white grubs', 'Lawn caterpillars'], ['how much for rats', 'Mice'], ['rate for bermuda grass', 'St. Augustine'], ['rate for brown recluse', 'Spiders (not brown recluse)'],
  ])('one rate on file is not said for something else: %s', (words, name) => {
    expect(product({ uses: [use(name)] }, words)).toEqual({ say: `Fixture SC has one rate here, for ${name}. Is that the one?`, ends: null, asksAloud: true });
  });
  test.each(['what is the mix rate for fixture', 'how much for termites', '2 gallons please', 'yes'])('one rate on file is said for: %s', (words) => {
    expect(product({ uses: [use('Termites')] }, words).say).toBe('Fixture SC, Termites: 10 grams per gallon of water.');
  });
  test('the pest is enough when the use also names the lawn', () => {
    expect(product({ uses: [use('Lawn caterpillars'), use('Lawn white grubs (1+ gal/1k)', '1 oz per gallon of water')] }, 'how much for white grubs').say).toMatch(/^Fixture SC, Lawn white grubs .*: 1 ounce per gallon/);
  });
  test.each(['how much Fixture do we have', 'how much Fixture is left', 'what does Fixture cost for ants', 'active ingredient in Fixture', 'tell me about Fixture'])(
    'another question about the product gets no rate: %s', (words) => {
      expect(product({ uses: [use('Ants')] }, words)).toBeNull();
      expect(product({ uses: [use('Ants'), use('Fleas')] }, words)).toBeNull();
    });
  test('"how much do I have to mix" is a rate', () => {
    expect(product({ uses: [use('Ants')] }, 'how much do I have to mix for ants').say).toMatch(/10 grams/);
  });
  test('a rate for one place is never said for another', () => {
    const outside = use('Spiders, outside', '0.5 fl oz per 1,000 sq ft');
    expect(product({ uses: [outside, use('Ants, lawn')] }, 'mix rate for spiders inside')).toMatchObject({ asksAloud: true, say: 'Fixture SC has 2 rates. Which one? Spiders, outside. Ants, lawn.' });
    expect(product({ uses: [outside] }, 'rate for spiders in the kitchen')).toMatchObject({ asksAloud: true, say: 'Fixture SC has one rate here, for Spiders, outside. Is that the one?' });
    expect(product({ uses: [outside] }, 'rate for spiders on the patio').say).toMatch(/0\.5 fluid ounces/);
    expect(product({ uses: [use('Spiders'), use('Ants')] }, 'rate for spiders inside').say).toBe('Fixture SC, Spiders: 10 grams per gallon of water. This rate does not say where, so check the label for that.');
  });
  test('one mound or the whole yard; a disease called dollar spot is no price', () => {
    const uses = [use('Fire ants, one mound'), use('Fire ants, whole yard', '1.5 lb per 1,000 sq ft'), use('Dollar spot')];
    expect(product({ uses }, 'fire ants whole yard').say).toBe('Fixture SC, Fire ants, whole yard: 1.5 pounds per 1,000 square feet.');
    expect(product({ uses }, 'rate for dollar spot').say).toBe('Fixture SC, Dollar spot: 10 grams per gallon of water.');
  });
  test('how it is applied never stands in for the weed or pest', () => {
    const uses = [use('Kyllinga', '0.285 fl oz per 1,000 sq ft'), use('Purple nutsedge, first spray'), use('Purple nutsedge, second spray')];
    expect(product({ uses }, 'mix rate for kyllinga on the second spray').say).toMatch(/^Fixture SC, Kyllinga: 0\.285/);
    expect(product({ uses }, 'mix rate for crabgrass, second spray').say).toMatch(/has 3 rates\. Which one/);
    expect(product({ uses }, 'purple nutsedge second spray').say).toMatch(/^Fixture SC, Purple nutsedge, second spray:/);
    expect(product({ uses: [use('Weed spots, alone'), use('Weed spots, mixed with Certainty')] }, 'mixed with certainty').say).toMatch(/^Fixture SC, Weed spots, mixed with Certainty:/);
    expect(product({ uses: [use('Aphids, thrips, whiteflies'), use('Scale')] }, 'rate for thrips').say).toMatch(/^Fixture SC, Aphids, thrips, whiteflies:/);
  });
  test('a short answer to "Which one?" is read with what he asked, the newest first', () => {
    const uses = [use('Crickets, outside', '1 oz per gallon of water'), use('Crickets, lawn'), use('Ants, outside', '3 oz per gallon of water'), use('Ants, lawn')];
    expect(product({ uses }, 'outside', ['mix rate for crickets']).say).toBe('Fixture SC, Crickets, outside: 1 ounce per gallon of water.');
    expect(product({ uses }, 'the outside one', ['mix rate for crickets', 'ants']).say).toBe('Fixture SC, Ants, outside: 3 ounces per gallon of water.');
    expect(product({ uses }, 'mix rate for termites', ['crickets outside']).asksAloud).toBe(true);
    expect(product({ uses }, 'how much do we have outside', ['mix rate for crickets'])).toBeNull();
    const fleas = plan([{ month: 'Any', primary: 'Flea Treatment 1\nA' }, { month: 'Any', primary: 'Flea Treatment 2\nB' }]);
    expect(steps(fleas, '2', ['flea treatment steps']).say).toBe('Flea Treatment 2. B.');
  });
  test('a limit that does not fit is told of', () => {
    expect(product({ uses: [use('Ants', undefined, { note: 'x'.repeat(300) })] }, 'ants')).toEqual({ say: 'Fixture SC, Ants: 10 grams per gallon of water. More is on your phone.', ends: 'phone' });
  });
  test('a product we no longer use has none', () => {
    expect(product({ uses: [use('Ants')], not_used: 'x' }, 'ants').say).toBe('We no longer use Fixture SC.');
  });
});

test('safety gear and re-entry; pets in a rate question do not change the subject', () => {
  expect(product({}, 'what do I wear').say).toBe('Fixture SC: Gloves and eyewear. Keep pets off until dry.');
  expect(product({}, 'when can the dog and kids go back').say).toBe('Fixture SC: Keep pets off until dry.');
  expect(product({ uses: [use('Fleas')] }, 'how much for fleas where pets rest').say).toMatch(/10 grams/);
  expect(product({ safety: {} }, 'what gloves')).toBeNull();
});

describe('a protocol', () => {
  const roach = plan([{ month: 'Any', primary: 'German Roach Treatment\nInspect' }, { month: 'Any', primary: 'Vehicle German Roach Treatment\nAsk where it parks' }]);
  test('the visit he named; not one of two that fit the same', () => {
    expect(steps(roach, 'german roach steps').say).toBe('German Roach Treatment. Inspect.');
    expect(steps(roach, 'vehicle german roach').say).toBe('Vehicle German Roach Treatment. Ask where it parks.');
    const fleas = plan([{ month: 'Any', primary: 'Flea Treatment 1\nA' }, { month: 'Any', primary: 'Flea Treatment 2 (day 14)\nB', secondary: 'C' }]);
    expect(steps(fleas, 'flea treatment').say).toMatch(/^Fixture Protocol has 2 visits\. Which one\?/);
    expect(steps(fleas, 'flea treatment').asksAloud).toBe(true);
    expect(steps(fleas, 'flea treatment 2')).toEqual({ say: 'Flea Treatment 2 (day 14). B. More is on your phone.', ends: 'phone' });
  });
  test('by month: the one he said, else this month in Florida', () => {
    jest.useFakeTimers({ now: new Date('2027-02-01T02:00:00Z') });
    const lawn = plan([{ month: 'Jan', primary: 'LESCO 24-0-11 — 2-3 lb/1,000 sq ft ($17.16)' }, { month: 'Feb', primary: 'Nothing' }]);
    expect(steps(lawn, 'lawn steps').say).toBe('Fixture Protocol, January. LESCO 24-0-11, 2 to 3 pounds per 1,000 square feet.');
    expect(steps(lawn, 'lawn in February').say).toBe('Fixture Protocol, February. Nothing.');
    expect(steps(lawn, 'lawn steps for next month').say).toBe('Fixture Protocol, February. Nothing.');
    for (const words of ['lawn steps in 2 months', 'the next lawn visit', 'last month', 'January and February steps']) expect(steps(lawn, words)).toBeNull();
    jest.setSystemTime(new Date('2026-12-15T17:00:00Z'));
    expect(steps(lawn, 'next month').say).toMatch(/^Fixture Protocol, January\./);
    jest.setSystemTime(new Date('2027-02-01T02:00:00Z'));
    const may = plan([{ month: 'Jan', primary: 'Cold' }, { month: 'May', primary: 'Warm' }]);
    for (const words of ['tree shrub in may', 'may lawn steps', 'steps for May']) expect(steps(may, words).say).toBe('Fixture Protocol, May. Warm.');
    for (const words of ['May I hear the lawn steps', 'what may I spray']) expect(steps(may, words).say).toBe('Fixture Protocol, January. Cold.');
    jest.useRealTimers();
  });
  test('one shared word does not pick a visit, and a month is not read for something else', () => {
    const rodent = plan([{ month: 'Any', primary: 'Roof-Entry Cover / Bird Box Installation\nSet the ladder' }, { month: 'Any', primary: 'Rodent Trapping Setup\nSet traps' }]);
    expect(steps(rodent, 'steps for roof rats')).toMatchObject({ asksAloud: true, say: expect.stringMatching(/^Fixture Protocol has 2 visits\. Which one\?/) });
    expect(steps(rodent, 'what are the steps for the roof entry cover').say).toBe('Roof-Entry Cover / Bird Box Installation. Set the ladder.');
    expect(steps(plan([{ month: 'Jan', primary: 'Feed' }]), 'January lawn steps for chinch bugs')).toBeNull();
  });
  test('a line with a cost is not said', () => {
    expect(steps(plan([{ month: 'Any', primary: 'Spray\nCosts $12' }]), 'spray steps')).toEqual({ say: 'Spray. More is on your phone.', ends: 'phone' });
  });
  test('the gear of the visit he named comes first; without a visit he is told it differs', () => {
    const termite = plan([{ month: 'Any', primary: 'Liquid Trench\nDig' }, { month: 'Any', primary: 'Bora-Care Wood Treatment\nSpray', safety: ['Sign first.', 'Wear 14 mil gloves and the respirator.'] }], { safety_rules: ['Wear gloves.'] });
    expect(steps(termite, 'what PPE for bora care wood').say).toBe('Bora-Care Wood Treatment, safety. Wear 14 mil gloves and the respirator. Wear gloves. Sign first.');
    expect(steps(termite, 'safety gear for termites')).toEqual({ say: 'Fixture Protocol: the gear is not the same for every visit. Ask for the gear and name the visit. More is on your phone.', ends: 'phone' });
    expect(steps(termite, 'gear for the liquid trench').say).toBe('Fixture Protocol, safety. Wear gloves.');
    expect(steps(termite, 'bora care wood steps')).toEqual({ say: 'Bora-Care Wood Treatment. Spray. More is on your phone.', ends: 'phone' });
  });
  test('what a visit costs or how long it takes is not its steps', () => {
    for (const words of ['what do we charge for a spray visit', 'how long is the spray visit']) expect(steps(plan([{ month: 'Any', primary: 'Spray' }]), words)).toBeNull();
  });
  test('gear before the other safety rules', () => {
    expect(steps(plan([{ month: 'Any', primary: 'Spray' }], { safety_rules: ['No fog.', 'Gloves on.'] }), 'safety gear').say).toBe('Fixture Protocol, safety. Gloves on. No fog.');
  });
});

describe('a pest', () => {
  const entry = { title: 'German Cockroach (Blattella germanica)', category: 'pest_id', snippet: 'What it means: Bad.\nHow to recognize: Small, tan; Two stripes\nField notes (staff only): Quote high.' };
  const pest = (results, words) => READING.search_knowledge_base({ results }, words);
  test('how to recognize it, never the staff notes', () => {
    expect(pest([entry], 'how do I tell a german roach')).toEqual({ say: 'German Cockroach. Small, tan. Two stripes.', ends: null });
  });
  test('another pest, another question or an article stays on the phone', () => {
    expect(pest([entry], 'what do termites look like')).toBeNull();
    for (const words of ['tell me how to treat german roaches', 'what are the steps for german roaches', 'how do I know what kills german roaches', 'how do I tell the customer about german roaches', 'look up german roaches']) expect(pest([entry], words)).toBeNull();
    for (const words of ['german roach id', 'what does a german roach look like', 'how can you spot german roaches']) expect(pest([entry], words).say).toMatch(/^German Cockroach\. Small/);
    expect(pest([{ ...entry, category: 'facts' }], 'german roach id')).toBeNull();
    expect(pest([], 'german roach')).toBeNull();
  });
});
