/**
 * save_shelf_counts (one card for a whole shelf walk) on real PostgreSQL: what each spoken count becomes, what is asked
 * instead of guessed, and that the counts save together or not at all. Synthetic products only.
 */
const { randomUUID } = require('crypto');
const { aroundCounts, readAmount, unknownIn } = require('../services/shelf-count-words');
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.setTimeout(60000);

(process.env.DATABASE_URL ? describe : describe.skip)('save_shelf_counts (real PG)', () => {
  let db;
  let tools;
  const ids = {};
  const shelf = {
    zorvex: { name: 'Zorvex 7.9 F', container_size: '96 fl oz', inventory_unit: 'fl_oz', inventory_on_hand: 0 },
    quillWdg: { name: 'Quillrite WDG', container_size: '1 lb', inventory_unit: 'lb', inventory_on_hand: null },
    quillTl: { name: 'Quillrite TL', container_size: '1 gal', inventory_unit: 'fl_oz', inventory_on_hand: null },
    feed: { name: 'Fernbrook 91-0-13 PolyMix', container_size: '50 lb', inventory_unit: 'lb', inventory_on_hand: 20 },
    gel: { name: 'Trundle Roach Gel', container_size: '4 x 30 g', inventory_unit: 'g', inventory_on_hand: null },
    fresh: { name: 'Plimsoll Dust', container_size: null, inventory_unit: null, inventory_on_hand: null },
  };

  beforeAll(async () => {
    // Real rows are written: only a dedicated QA database (or CI's), never anything else.
    const url = new URL(process.env.DATABASE_URL);
    const ok = /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname) || (process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(url.hostname) && url.pathname === '/waves_test');
    if (!ok) throw new Error('A dedicated waves_qa_<32 hex> database is required');
    db = require('../models/db');
    tools = require('../services/intelligence-bar/shelf-count-tools');
    for (const [key, row] of Object.entries(shelf)) {
      ids[key] = randomUUID();
      await db('products_catalog').insert({ id: ids[key], category: 'insecticide', active: true, ...row });
    }
  });
  beforeEach(async () => {
    await db('product_inventory_movements').whereIn('product_id', Object.values(ids)).del();
    for (const [key, row] of Object.entries(shelf)) await db('products_catalog').where({ id: ids[key] }).update({ inventory_on_hand: row.inventory_on_hand, inventory_unit: row.inventory_unit, container_size: row.container_size, low_stock_threshold: null });
  });
  afterAll(async () => {
    if (!db) return;
    await db('product_inventory_movements').whereIn('product_id', Object.values(ids)).del();
    await db('products_catalog').whereIn('id', Object.values(ids)).del();
    await db.destroy();
  });

  const preview = (...counts) => tools.executeShelfCountTool('save_shelf_counts', { counts });
  const save = (card) => tools.executeShelfCountTool('save_shelf_counts', { _verified_shelf_version: card._version }, { confirmed: true, isAdmin: true, technicianId: null });
  const onHand = async (key) => (await db('products_catalog').where({ id: ids[key] }).first()).inventory_on_hand;

  test('several counts, in containers and in units, save together as stock corrections', async () => {
    const card = await preview({ said: 'zorvex, a jug and a half' }, { said: 'two bags of the 91-0-13' }, { said: 'quillrite wdg 8 ounces' });
    expect(card.needs_answer).toEqual([]);
    expect(card.lines.map(({ product, before, after, counted_in }) => [product, before, after, counted_in])).toEqual([
      ['Zorvex 7.9 F', 0, 144, 'fl_oz'], ['Fernbrook 91-0-13 PolyMix', 20, 100, 'lb'], ['Quillrite WDG', null, 0.5, 'lb'],
    ]);
    expect(await onHand('zorvex')).toBe('0.0000');
    expect(await save(card)).toMatchObject({ success: true, verification: { persisted: true, counts: 3 } });
    expect([await onHand('zorvex'), await onHand('feed'), await onHand('quillWdg')]).toEqual(['144.0000', '100.0000', '0.5000']);
    const [moved] = await db('product_inventory_movements').where({ product_id: ids.zorvex });
    expect(moved).toMatchObject({ movement_type: 'correction', metadata: expect.objectContaining({ source: 'intelligence_bar_shelf_walk', setTotal: 144 }) });
  });

  test('one count that changed since the card saves none of them', async () => {
    const card = await preview({ said: 'zorvex 40 ounces' }, { said: 'quillrite wdg two pounds' });
    await db('products_catalog').where({ id: ids.quillWdg }).update({ inventory_on_hand: 1, updated_at: new Date() });
    expect(await save(card)).toMatchObject({ success: false, written: false, preview_changed: true });
    expect([await onHand('zorvex'), await onHand('quillWdg')]).toEqual(['0.0000', '1.0000']);
  });

  test('unclear words, units and containers are asked about, and never reach the card as counts', async () => {
    const card = await preview(
      { said: 'one gallon of zorvex.' },
      { said: 'quillrite' },
      { said: 'fernbrook, 3' },
      { said: 'trundle, two of them' },
      { said: 'plimsoll dust 5 oz' },
    );
    expect(card.lines.map((line) => line.product)).toEqual(['Zorvex 7.9 F']);
    expect(card.needs_answer.map((row) => row.ask)).toEqual([
      'Which one?', expect.stringMatching(/^3 of what\? .*counted in lb/), expect.stringMatching(/^2 of what\?/),
      expect.stringMatching(/weight or fluid ounces/),
    ]);
    expect(card.needs_answer[0].choices.map((choice) => choice.name).sort()).toEqual(['Quillrite TL', 'Quillrite WDG']);
    const lines = tools.cardLines(card).map((line) => line.text).join('\n');
    expect(lines).toMatch(/Zorvex 7\.9 F: 0 fl oz → 128 fl oz/);
    expect(lines).toMatch(/Not saved yet: "quillrite"/);
  });

  test('a count that matches the file goes on the card, so the shelf reads as counted', async () => {
    const card = await preview({ said: 'fernbrook 20 lb' });
    expect(card).toMatchObject({ preview: true, needs_answer: [], lines: [{ product: 'Fernbrook 91-0-13 PolyMix', before: 20, after: 20 }] });
  });

  test('a wrong unit and a product counted twice are not saved', async () => {
    const card = await preview(
      { said: 'zorvex 2 pounds' },
      { said: 'quillrite wdg on the shelf, 1 lb' }, { said: 'quillrite wdg in the shop, 2 lb' },
    );
    expect(card).toMatchObject({ code: 'needs_answer' });
    expect(card.needs_answer.map((row) => row.ask)).toEqual([expect.stringMatching(/lb doesn't fit/), expect.stringMatching(/more than once/), expect.stringMatching(/more than once/)]);
  });

  test('one count that matches the file does not hide a second count of that product', async () => {
    const card = await preview({ said: 'fernbrook on the shelf, 20 lb' }, { said: 'fernbrook in the shop, 2 lb' });
    expect(card).toMatchObject({ code: 'needs_answer' });
    expect(card.needs_answer.map((row) => row.ask)).toEqual([expect.stringMatching(/more than once/), expect.stringMatching(/more than once/)]);
  });

  test('another strength, a box of tubes, two amounts, and a container of another size are asked about', async () => {
    await db('products_catalog').where({ id: ids.gel }).update({ container_size: '4 tubes / 30 g' });
    const card = await preview({ said: 'zorvex 9.1 F, 2 jugs' }, { said: 'trundle, two tubes' }, { said: 'quillrite wdg, two bags and 8 ounces' }, { said: 'fernbrook, two 40 pound bags' });
    expect(card.needs_answer.map((row) => row.ask)).toEqual([
      expect.stringMatching(/do not match one product/), expect.stringMatching(/isn't clear on file/), expect.stringMatching(/more than one amount/), expect.stringMatching(/container on file is 50 lb/),
    ]);
    expect((await preview({ said: 'Zorvex, two 96 ounce jugs' })).lines[0]).toMatchObject({ after: 192 });
    for (const said of ['Zorvex 1.5 fluid ounces', 'Zorvex 1.5 fl. ounces', 'Zorvex 1.5 fl oz']) expect((await preview({ said })).lines?.[0]).toMatchObject({ after: 1.5 });
    expect((await preview({ said: 'quillrite wdg 10 fluid ounces' })).needs_answer[0].ask).toMatch(/fl oz doesn't fit/);
  });

  test('a strength is never the amount, a number with no unit is asked about, and an empty shelf needs no unit', async () => {
    const card = await preview({ said: 'zorvex 7.9 F' }, { said: 'fernbrook 3' }, { said: 'none of the quillrite wdg left' });
    expect(card.needs_answer.map((row) => row.ask)).toEqual(['How much is there?', expect.stringMatching(/^3 of what\?/)]);
    expect(card.lines).toEqual([expect.objectContaining({ product: 'Quillrite WDG', after: 0 })]);
    expect((await preview({ said: 'zorvex 7.9 F, 2 jugs' })).lines[0]).toMatchObject({ after: 192 });
  });

  test("another fertilizer's numbers, or words that hold two products, are asked about", async () => {
    const card = await preview({ said: 'zorvex 20%, 20 ounces' }, { said: 'fernbrook 24-0-11 two bags' }, { said: 'quillrite wdg two bags, zorvex 40 ounces' });
    expect(card).toMatchObject({ code: 'needs_answer' });
    expect(card.needs_answer.map((row) => row.ask)).toEqual(Array(3).fill(expect.stringMatching(/do not match one product/)));
  });

  test('a count at or below the low-stock level says so on the card', async () => {
    await db('products_catalog').where({ id: ids.feed }).update({ low_stock_threshold: 25 });
    const card = await preview({ said: 'fernbrook 10 lb' });
    expect(tools.cardLines(card).map((line) => line.text)).toContain('Fernbrook 91-0-13 PolyMix: Stock will be at or below the low-stock threshold.');
  });

  // Everything he says is either in a count or a small word. Whatever is left over could change a count, so no card is made.
  test.each([
    ['Hey, save these counts please: Zorvex, 2 jugs. Fernbrook three bags. Thanks', ['zorvex 2 jugs', 'fernbrook three bags'], []],
    ['Zorvex 1½ gallons', ['zorvex 1 1/2 gallons'], []],
    ['We bought: Zorvex 2 jugs, Fernbrook 3 bags', ['Zorvex 2 jugs', 'Fernbrook 3 bags'], ['bought']],
    ["I don't have 3 jugs of zorvex", ['3 jugs of zorvex'], ['dont']],
    ['no more than 2 jugs of zorvex', ['2 jugs of zorvex'], ['no', 'more', 'than']],
    ['we got 2 jugs of zorvex', ['2 jugs of zorvex'], ['got']],
    ['zorvex forty two ounces', ['two ounces'], ['forty', 'two', 'ounces']],
    ['zorvex a jug and a half', ['zorvex a jug'], ['zorvex', 'a', 'jug', 'and']],
    ['zorvex two gallons and a quart', ['zorvex two gallons'], ['quart']],
    ['zorvex 3 jugs, no wait, zorvex 2 jugs', ['zorvex 2 jugs'], ['zorvex', '3', 'jugs', 'no', 'wait']],
  ])('around the counts of "%s" %j is left', (text, quotes, left) => {
    expect(aroundCounts(text, quotes)).toEqual({ words: left });
  });
  test('words he did not say, and one count used twice, are missing', () => {
    expect(aroundCounts('Zorvex 1½ gallons', ['Zorvex 1 gallons'])).toEqual({ missing: 'Zorvex 1 gallons' });
    expect(aroundCounts('1,200 lb of fernbrook', ['200 lb of fernbrook'])).toEqual({ missing: '200 lb of fernbrook' });
    expect(aroundCounts('zorvex 2 jugs', ['zorvex 2 jugs', '2 jugs'])).toEqual({ missing: '2 jugs' });
    expect(aroundCounts('zorvex 50% full jug', ['zorvex 50 full jug'])).toEqual({ missing: 'zorvex 50 full jug' });
  });

  test("a name's own digits are never the amount, and a word nobody knows is asked about", () => {
    const mef = ['Quali-Pro Mefenoxam 2 AQ'];
    expect(readAmount('In2Mix', ['In2Care In2Mix Refill Sachets'])).toEqual({ ask: 'none' });
    expect(readAmount('XLR8 2 jugs', ['Drive XLR8'])).toMatchObject({ amount: 2, unit: 'container' });
    expect(readAmount('Mefenoxam 2/3 gallons', mef).amount).toBeCloseTo(2 / 3);
    expect(readAmount('Mefenoxam 2 AQ, 2 jugs', mef)).toMatchObject({ amount: 2, unit: 'container' });
    expect(readAmount('Mefenoxam 2 1/2 gallons', mef)).toEqual({ ask: 'several' });
    expect(readAmount('Mefenoxam 2-1/2 gallons', mef)).toEqual({ ask: 'several' });
    for (const words of ['Fernbrook 50 lb x2', 'Fernbrook x2 50 lb bags']) expect(readAmount(words, ['Fernbrook'])).toHaveProperty('ask');
    expect(readAmount('3 traps left', ['Snap Trap'])).toMatchObject({ amount: 3, words: '' });
    expect(readAmount('3 cases of snap traps', ['Snap Trap'])).toMatchObject({ ask: 'unit', words: 'cases' });
    expect(readAmount('a third of a jug of zorvex', ['Zorvex'])).toEqual({ ask: 'words', words: 'third' });
    expect(readAmount('less than 2 jugs of zorvex', ['Zorvex'])).toEqual({ ask: 'words', words: 'less than' });
    for (const words of ['zorvex is almost empty', 'zorvex is not empty', 'about none of the zorvex']) expect(readAmount(words, ['Zorvex'])).toEqual({ ask: 'none' });
  });
  test('a count cut in two, a blank one and a "not zero" save nothing', async () => {
    expect(await preview({ said: 'zorvex one jug' }, { said: 'and a half' })).toMatchObject({ code: 'invalid_input', error: expect.stringMatching(/names no product/) });
    expect(await preview({ said: 'zorvex one jug' }, { said: ' ' })).toMatchObject({ code: 'invalid_input' });
    expect(await preview({ said: 'zorvex is not zero' })).toMatchObject({ code: 'invalid_input' });
    expect((await preview({ said: 'zorvex is zero' }, { said: 'fernbrook zero bags' })).lines).toEqual([expect.objectContaining({ product: 'Zorvex 7.9 F', before: 0, after: 0 }), expect.objectContaining({ product: 'Fernbrook 91-0-13 PolyMix', after: 0 })]);
    expect(tools.groundedInWords({ preview: { lines: [], quotes: [''] }, prompt: 'we bought zorvex' })).toMatchObject({ failed: true });
  });
  test('a minus is asked about, a half dozen is worked out whole, and metric amounts beside a name number stay', () => {
    expect(readAmount('zorvex -2 jugs', ['Zorvex'])).toEqual({ ask: 'words', words: 'minus' });
    expect(aroundCounts('zorvex -2 jugs', ['zorvex 2 jugs'])).toEqual({ missing: 'zorvex 2 jugs' });
    for (const [words, amount] of [['one and a half dozen jugs', 18], ['1 1/2 dozen jugs', 18], ['half a dozen jugs', 6], ['a dozen jugs', 12], ['1.5 hundred pounds', 150], ['a hundred and ten pounds', 110]]) expect(readAmount(words, ['Zorvex']).amount).toBe(amount);
    expect(readAmount('a dozen and a half jugs', ['Zorvex'])).toEqual({ ask: 'several' });
    expect(readAmount('Mefenoxam 2 liters', ['Quali-Pro Mefenoxam 2 AQ'])).toMatchObject({ amount: 2, unit: 'l' });
  });
  test("a formulation in the name is never grams", () => {
    const dyl = ['Dylox 6.2 G Granular Insecticide'];
    expect(readAmount('dylox 6.2G', dyl)).toEqual({ ask: 'none' });
    expect(readAmount('dylox 6.2 G, two bags', dyl)).toMatchObject({ amount: 2, unit: 'container' });
    expect(readAmount('dylox 60 grams', dyl)).toMatchObject({ amount: 60, unit: 'g' });
    expect(readAmount('trundle 60 g', ['Trundle Roach Gel'])).toMatchObject({ amount: 60, unit: 'g' });
  });
  // Nothing here is a list of bad words: a count is made only of words the shelf walk knows.
  test('part of a jug in any form, a size in the name, a bare G and dry goods in fluid ounces are never a wrong total', async () => {
    for (const words of ['zorvex ⅓ of a jug', 'zorvex ⅔ jug', 'zorvex 2⅓ jugs']) expect(readAmount(words, ['Zorvex'])).not.toMatchObject({ amount: 1 });
    expect(readAmount('zorvex ⅔ jug', ['Zorvex']).amount).toBeCloseTo(2 / 3);
    expect(readAmount('zorvex 2½ jugs', ['Zorvex'])).toMatchObject({ amount: 2.5 });
    const floramite = ['Floramite SC/LS 8 oz', 'Floramite SC/LS 8 oz. Bottle'];
    expect(readAmount('Floramite SC/LS 8 oz', floramite)).toMatchObject({ ask: 'words' });
    expect(readAmount('Floramite SC/LS, two 8 oz bottles', floramite)).toMatchObject({ amount: 2, unit: 'container' });
    for (const said of ['fernbrook 10G', 'fernbrook 9.3 g']) expect((await preview({ said })).needs_answer[0].ask).toMatch(/grams/);
    expect((await preview({ said: 'fernbrook 10 grams' })).lines[0]).toMatchObject({ entered: '10 g' });
    expect((await preview({ said: 'trundle 60 g' })).lines[0]).toMatchObject({ after: 60 });
    await db('products_catalog').where({ id: ids.fresh }).update({ container_size: '5 lb', inventory_unit: 'oz', inventory_on_hand: 8 });
    expect((await preview({ said: 'plimsoll dust, two 80 fluid ounce bottles' })).needs_answer[0].ask).toMatch(/container on file is/);
  });
  test('"Out" or "+" in a name is only the name', () => {
    const night = ['Zorvex Night Out 0-0-24', 'Zorvex Night + Micros'];
    expect(readAmount('Zorvex Night Out 0-0-24', night)).toEqual({ ask: 'none' });
    expect(readAmount('no Zorvex Night Out left', night)).toEqual({ ask: 'none' });
    const known = new Set(['zorvex', 'night', 'micros']);
    expect(unknownIn('Zorvex Night + Micros, two jugs', known)).toBeUndefined();
    for (const words of ['Zorvex +2 jugs', 'Zorvex + two jugs', 'Zorvex + a jug']) expect(unknownIn(words, known)).toBe('+');
  });
  test('"I have 2 gallons" is no product, whatever a name is spelled with', async () => {
    await db('products_catalog').where({ id: ids.quillTl }).update({ name: 'Drovane I/T' });
    try {
      expect(await preview({ said: 'I have 2 gallons' })).toMatchObject({ code: 'invalid_input', error: expect.stringMatching(/names no product/) });
      expect((await preview({ said: 'I have 2 gallons of Drovane' })).lines[0]).toMatchObject({ after: 256 });
    } finally { await db('products_catalog').where({ id: ids.quillTl }).update({ name: shelf.quillTl.name }); }
  });
  test('a quote that drops a sign, or the end of a "no count", is not his words', () => {
    for (const said of ['Zorvex +2 jugs', 'Zorvex <2 jugs']) expect(aroundCounts(said, ['Zorvex 2 jugs'])).toEqual({ missing: 'Zorvex 2 jugs' });
    expect(aroundCounts('no Zorvex count today, Fernbrook 3 bags', ['no Zorvex', 'Fernbrook 3 bags'])).toEqual({ words: ['count', 'today'] });
    expect(aroundCounts('no Zorvex left, and Fernbrook 3 bags, thanks', ['no Zorvex left', 'Fernbrook 3 bags'])).toEqual({ words: [] });
    expect(aroundCounts('Fernbrook 3 bags and no Zorvex, thank you', ['no Zorvex', 'Fernbrook 3 bags'])).toEqual({ words: [] });
  });
  test('no full jugs is not an empty shelf', () => {
    for (const words of ['no empty jugs of zorvex', 'zorvex is not out, none empty', 'zorvex no full jugs', 'zero full jugs of zorvex', 'zorvex, zero 96 oz jugs', 'no zorvex jugs counted', 'zorvex zero counted']) expect(readAmount(words, ['Zorvex'])).toEqual({ ask: 'none' });
  });
  test("what a refusal says of the operator's words is never logged", () => {
    expect(require('../services/intelligence-bar/pii-tools').PII_TOOL_NAMES.has('save_shelf_counts')).toBe(true);
  });
  test('a missing count is not an empty shelf', () => {
    for (const words of ['no count for zorvex', 'zorvex, none counted', 'zorvex, out in the van', 'no total on zorvex', 'zorvex no stock count today', 'no inventory count for zorvex', 'no zorvex count today']) expect(readAmount(words, ['Zorvex'])).toEqual({ ask: 'none' });
    for (const words of ['we are out of zorvex', 'zorvex is out', 'no zorvex left', 'no more zorvex', 'no stock of zorvex', 'none left of the zorvex', 'zorvex empty']) expect(readAmount(words, ['Zorvex'])).toMatchObject({ amount: 0 });
  });
  test('a correction split from its count, a code not on file and a first count in the wrong kind of unit save nothing', async () => {
    for (const fix of ['no wait, one jug', 'actually one jug', 'make that one jug', 'sorry, that is wrong', 'no, 3 jugs', 'plus half a jug', 'and another half', 'the blue stuff, one jug']) expect(await preview({ said: 'zorvex 2 jugs' }, { said: fix })).toMatchObject({ code: 'invalid_input' });
    await db('products_catalog').where({ id: ids.quillTl }).update({ name: 'Drovane XLR8' });
    try {
      expect((await preview({ said: 'drovane xlr9, 2 jugs' })).needs_answer[0].ask).toMatch(/do not match one product/);
      expect((await preview({ said: 'drovane xlr8, 2 jugs' })).lines[0]).toMatchObject({ after: 256 });
    } finally { await db('products_catalog').where({ id: ids.quillTl }).update({ name: shelf.quillTl.name }); }
    await db('products_catalog').where({ id: ids.fresh }).update({ container_size: '50 lb' });
    expect((await preview({ said: 'plimsoll dust two gallons' })).needs_answer[0].ask).toMatch(/doesn't fit/);
    expect((await preview({ said: 'plimsoll dust 2 each' })).needs_answer[0].ask).toMatch(/doesn't fit/);
    expect((await preview({ said: 'plimsoll dust 20 pounds' })).lines[0]).toMatchObject({ before: null, after: 20 });
    // Counted in a bare "oz" from a 5 lb bag: a gallon of it is not 128 of those.
    await db('products_catalog').where({ id: ids.fresh }).update({ container_size: '5 lb', inventory_unit: 'oz', inventory_on_hand: 8 });
    expect((await preview({ said: 'plimsoll dust 2 gallons' })).needs_answer[0].ask).toMatch(/doesn't fit/);
    expect((await preview({ said: 'plimsoll dust 2 pounds' })).lines[0]).toMatchObject({ after: 32 });
  });
  // Stock is one number for the whole company, so what is in one truck is only part of it.
  test('what is in a truck is asked about, in the count and around it', async () => {
    expect(await preview({ said: 'zorvex 2 jugs in my truck' }, { said: 'fernbrook 3 bags' })).toMatchObject({ code: 'invalid_input', error: expect.stringMatching(/"truck"/) });
    expect(aroundCounts('In the van: zorvex 2 jugs', ['zorvex 2 jugs'])).toEqual({ words: ['van'] });
    expect((await preview({ said: 'zorvex 2 jugs on the shelf' })).lines[0]).toMatchObject({ after: 192 });
  });
  test('one count that is a purchase, a use or a correction puts none of the message on a card', async () => {
    for (const said of ['we bought zorvex 2 jugs', 'zorvex, used 2 jugs', 'got zorvex 2 jugs', 'wait, zorvex 2 jugs', 'zorvex 2 jugs, not 3', 'zorvex 2 jugs went out', 'borrowed zorvex 2 jugs', 'zorvex, need 2 jugs', 'zorvex 2 more jugs', 'zorvex +2 jugs', 'zorvex <2 jugs']) {
      expect(await preview({ said }, { said: 'fernbrook 3 bags' })).toMatchObject({ code: 'invalid_input' });
    }
    expect((await preview({ said: 'we have got zorvex 2 jugs' }, { said: 'no quillrite wdg left' }, { said: 'fernbrook a third of a bag' })).lines).toHaveLength(2);
  });
  test('a pack of several containers on file is asked about', async () => {
    await db('products_catalog').where({ id: ids.quillTl }).update({ container_size: '2 x 1 gal jugs' });
    expect((await preview({ said: 'quillrite TL, two jugs' })).needs_answer[0].ask).toMatch(/isn't clear on file/);
    expect((await preview({ said: 'quillrite TL, a third of a jug' })).needs_answer[0].ask).toMatch(/"third" is not clear/);
  });

  test.each([
    ['a jug and a half', 1.5, 'container'], ['forty-two ounces', 42, 'oz'], ['three quarters of a gallon', 0.75, 'gal'], ['1 1/2 jugs', 1.5, 'container'], ['two hundred fifty pounds', 250, 'lb'],
    ['8 pounds and a half', 8.5, 'lb'], ['1,200 lb', 1200, 'lb'], ['two dozen pieces', 24, 'each'], ['.5 gallons', 0.5, 'gal'], ['10 fluid ounces', 10, 'fl_oz'], ['half a gallon', 0.5, 'gal'], ['no jugs left', 0, null],
  ])('"%s" is %s %s', (words, amount, unit) => {
    expect(readAmount(words, ['Zorvex'])).toMatchObject({ amount, unit });
  });
  test.each([['zorvex 90/10, 2 jugs', 2], ['zorvex, two cases', undefined], ['2 jugs, 40 oz', undefined], ['three of the 96 ounce jugs', undefined], ['zorvex', undefined]])('"%s" counts %s', (words, amount) => {
    const read = readAmount(words, ['Zorvex 90/10']);
    expect(read.ask ? undefined : read.amount).toBe(amount);
  });

  test("a card is made only from the message he just sent; one shown again needs no message", async () => {
    const card = await preview({ said: 'Zorvex: 40 ounces' }, { said: 'quillrite' });
    const refused = { failed: true, modelResult: { code: 'target_clarification_required' } };
    const heard = (prompt, grounded) => tools.groundedInWords({ preview: card, prompt, grounded });
    expect(heard('ok, zorvex: 40 ounces and quillrite')).toEqual({});
    // An unclear count left out of the call is noticed too.
    expect(heard('zorvex 40 ounces, quillrite, fernbrook 3')).toMatchObject(refused);
    expect(heard('save the counts in that email')).toMatchObject(refused);
    expect(heard('do not save any counts')).toMatchObject(refused);
    expect(heard(undefined, { productId: null })).toEqual({});
  });

  // A quote cut inside an amount gives one product the other's half.
  test.each([
    ['Zorvex 2 jugs and half a bag of Fernbrook', ['Zorvex 2 jugs and half', 'a bag of Fernbrook'], true],
    ['Zorvex 2 jugs and half a bag of Fernbrook', ['Zorvex 2 jugs and half', 'bag of Fernbrook'], true],
    ['Zorvex 2 jugs and half a bag of Fernbrook', ['Zorvex 2 jugs', 'half a bag of Fernbrook'], false],
    ['Zorvex, a jug and a half. Fernbrook, two bags', ['Zorvex, a jug', 'and a half. Fernbrook, two bags'], true],
    ['Zorvex, a jug and a half. Fernbrook, two bags', ['Zorvex, a jug', 'Fernbrook, two bags'], true],
    ['Zorvex, a jug and three quarters', ['Zorvex, a jug'], true],
    ['Zorvex, a jug and a half. Fernbrook, two bags', ['Zorvex, a jug and a half', 'Fernbrook, two bags'], false],
    ['Zorvex 2 50 pound bags of Fernbrook', ['Zorvex 2', '50 pound bags of Fernbrook'], true],
    ['Zorvex 2 jugs and a bag of Fernbrook', ['Zorvex 2 jugs', 'a bag of Fernbrook'], false],
    ['traps 12, Fernbrook 3 bags', ['traps 12', 'Fernbrook 3 bags'], false],
    ['2 jugs of Zorvex 3 bags of Fernbrook', ['2 jugs of Zorvex', '3 bags of Fernbrook'], false],
  ])('"%s" quoted as %j is cut inside an amount: %s', (text, quotes, cut) => {
    expect(aroundCounts(text, quotes).words.length > 0).toBe(cut);
  });
  test("a number in another name of the product never hides a counted one, and pieces are never packs", async () => {
    expect(readAmount('In2Mix 25 sachets and 5 sachets', ['In2Care In2Mix Sachets', 'In2Mix 25 refills'])).toEqual({ ask: 'several' });
    expect(readAmount('In2Mix 25 refills and 5 refills', ['In2Care In2Mix Sachets', 'In2Mix 25 refills'])).toEqual({ ask: 'several' });
    await db('products_catalog').where({ id: ids.fresh }).update({ container_size: '20 oz' });
    expect((await preview({ said: 'plimsoll dust, two bags' })).needs_answer[0].ask).toMatch(/weight or fluid ounces/);
    await db('products_catalog').where({ id: ids.fresh }).update({ container_size: '4 tubes', inventory_unit: 'each' });
    expect((await preview({ said: 'plimsoll dust, two tubes' })).needs_answer[0].ask).toMatch(/isn't clear on file/);
    expect((await preview({ said: 'plimsoll dust, 6 pieces' })).lines[0]).toMatchObject({ after: 6 });
  });
  test('a percentage says how full it is, unless it is the strength in the name', () => {
    for (const words of ['Armada 50 WDG, 50% of a bag', 'Armada 50 WDG, fifty percent of a bag', 'a bag of Armada at 50%', 'Armada one bag, 50 percent full']) expect(readAmount(words, ['Armada 50 WDG'])).toHaveProperty('ask');
    expect(readAmount('zorvex 9.1%, 2 jugs', ['Zorvex SC 9.1%'])).toMatchObject({ amount: 2, unit: 'container' });
    expect(readAmount('zorvex 9.1%, 50% of a jug', ['Zorvex SC 9.1%'])).toHaveProperty('ask');
  });
  test('a word for a kind of product names none, and a count that may be the same product holds back the other', async () => {
    expect(await preview({ said: 'gel, two tubes' })).toMatchObject({ code: 'invalid_input', error: expect.stringMatching(/names no product/) });
    const card = await preview({ said: 'zorvex 1 jug' }, { said: 'quillrite wdg 2 bags on the shelf' }, { said: 'quillrite 1 bag in the shop' });
    expect(card.lines.map((line) => line.product)).toEqual(['Zorvex 7.9 F']);
    expect(card.needs_answer).toHaveLength(2);
  });
  test('an amount is rounded once, after it is converted, and a package unit nobody can hold is asked about', async () => {
    await db('products_catalog').where({ id: ids.quillTl }).update({ inventory_on_hand: 1 });
    expect((await preview({ said: 'quillrite TL, 1/3 gallon' })).lines[0]).toMatchObject({ after: 42.6667, entered: '0.33333 gal' });
    await db('products_catalog').where({ id: ids.fresh }).update({ container_size: '25 gm' });
    expect((await preview({ said: 'plimsoll dust, two tubes' })).needs_answer[0].ask).toMatch(/ounces, pounds or pieces/);
  });
  test('a question makes no card', async () => {
    const { stockProposalTarget } = require('../services/intelligence-bar/procurement-tools');
    const card = await preview({ said: '2 jugs of zorvex' }, { said: '3 bags of fernbrook' });
    const target = (prompt) => stockProposalTarget({ toolName: 'save_shelf_counts', params: {}, preview: card, prompt });
    expect(await target('Are there 2 jugs of Zorvex and 3 bags of Fernbrook?')).toMatchObject({ failed: true, modelResult: { code: 'target_clarification_required' } });
    expect(await target('There are 2 jugs of Zorvex and 3 bags of Fernbrook')).toEqual({});
  });

  test('without the approved card nothing is written', async () => {
    const run = (context, input = {}) => tools.executeShelfCountTool('save_shelf_counts', input, context);
    expect(await run({ confirmed: true, isAdmin: true })).toMatchObject({ code: 'approval_required', written: false });
    expect(await run({ confirmed: true }, { _verified_shelf_version: [{ product_id: ids.zorvex, setTotal: 1, unit: 'fl_oz' }] })).toMatchObject({ code: 'approval_required' });
    expect(await onHand('zorvex')).toBe('0.0000');
  });
});
