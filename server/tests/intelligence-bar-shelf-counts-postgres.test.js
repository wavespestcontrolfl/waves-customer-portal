/**
 * save_shelf_counts (one card for a whole shelf walk) on real PostgreSQL: what each spoken count becomes, what is asked
 * instead of guessed, and that the counts save together or not at all. Synthetic products only.
 */
const { randomUUID } = require('crypto');
const { quotedIn, readAmount } = require('../services/shelf-count-words');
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
    const card = await preview({ said: 'zorvex, a jug and a half' }, { said: 'two bags of the 91-0-13' }, { said: 'quillrite wdg', said_amount: '8 ounces' });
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
      { said: 'the blue stuff' },
    );
    expect(card.lines.map((line) => line.product)).toEqual(['Zorvex 7.9 F']);
    expect(card.needs_answer.map((row) => row.ask)).toEqual([
      'Which one?', expect.stringMatching(/^3 of what\? .*counted in lb/), expect.stringMatching(/^2 of what\?/),
      expect.stringMatching(/weight or fluid ounces/), expect.stringMatching(/No product on file/),
    ]);
    expect(card.needs_answer[0].choices.map((choice) => choice.name).sort()).toEqual(['Quillrite TL', 'Quillrite WDG']);
    const lines = tools.cardLines(card).map((line) => line.text).join('\n');
    expect(lines).toMatch(/Zorvex 7\.9 F: 0 fl oz → 128 fl oz/);
    expect(lines).toMatch(/Not saved yet: "quillrite"/);
  });

  test('a wrong unit, a product counted twice and a count already on file are not saved', async () => {
    const card = await preview(
      { said: 'zorvex 2 pounds' }, { said: 'fernbrook 20 lb' },
      { said: 'quillrite wdg on the shelf, 1 lb' }, { said: 'quillrite wdg in the truck, 2 lb' },
    );
    expect(card).toMatchObject({ code: 'needs_answer', already_right: ['Fernbrook 91-0-13 PolyMix'] });
    expect(card.needs_answer.map((row) => row.ask)).toEqual([expect.stringMatching(/lb doesn't fit/), expect.stringMatching(/more than once/), expect.stringMatching(/more than once/)]);
  });

  test('one count that matches the file does not hide a second count of that product', async () => {
    const card = await preview({ said: 'fernbrook on the shelf, 20 lb' }, { said: 'fernbrook in the truck, 2 lb' });
    expect(card).toMatchObject({ code: 'needs_answer', already_right: [] });
    expect(card.needs_answer.map((row) => row.ask)).toEqual([expect.stringMatching(/more than once/), expect.stringMatching(/more than once/)]);
  });

  test('another strength, a box of tubes, two amounts, and a container of another size are asked about', async () => {
    await db('products_catalog').where({ id: ids.gel }).update({ container_size: '4 tubes / 30 g' });
    const card = await preview({ said: 'zorvex 9.1 F, 2 jugs' }, { said: 'trundle, two tubes' }, { said: 'quillrite wdg, two bags and 8 ounces' }, { said: 'fernbrook, two 40 pound bags' });
    expect(card.needs_answer.map((row) => row.ask)).toEqual([
      expect.stringMatching(/do not match one product/), expect.stringMatching(/isn't clear on file/), expect.stringMatching(/more than one amount/), expect.stringMatching(/container on file is 50 lb/),
    ]);
    expect((await preview({ said: 'Zorvex, two 96 ounce jugs' })).lines[0]).toMatchObject({ after: 192 });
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

  test('his reply picks the product, and amounts given later cannot trade places', async () => {
    const heard = (card, ...turns) => {
      jest.spyOn(require('../services/intelligence-bar/threads'), 'recentOperatorTurns').mockResolvedValue(turns.slice(1));
      return tools.groundedInWords({ preview: card, prompt: turns[0], actorId: null, threadId: 't', threadSeq: 3 });
    };
    const picked = await preview({ said: 'quillrite 2 gallons', said_pick: 'the TL' });
    expect(picked.lines[0]).toMatchObject({ product: 'Quillrite TL', after: 256 });
    expect(await heard(picked, 'the TL', 'quillrite 2 gallons')).toEqual({});
    expect(await heard(picked, 'quillrite 2 gallons, not the TL')).toMatchObject({ failed: true });
    expect((await preview({ said: 'quillrite 2 lb', said_pick: 'the first one' })).needs_answer[0].ask).toBe('Which one?');

    const later = (a, b) => preview({ said: 'zorvex', said_amount: a }, { said: 'fernbrook', said_amount: b });
    expect(await heard(await later('zorvex 40 oz', 'fernbrook 10 lb'), 'zorvex 40 oz, fernbrook 10 lb', 'zorvex and fernbrook')).toEqual({});
    expect(await heard(await later('40 oz', '10 lb'), '40 oz and 10 lb', 'zorvex and fernbrook')).toMatchObject({ failed: true });
    expect((await later('fernbrook 10 lb', 'zorvex 40 oz')).needs_answer.map((row) => row.ask)).toEqual([expect.stringMatching(/names another product/), expect.stringMatching(/names another product/)]);
    const one = await preview({ said: 'zorvex', said_amount: '40 oz' });
    expect(await heard(one, '40 oz', 'count the zorvex')).toEqual({});
    expect(await heard(one, '40 oz of something else', 'count the zorvex')).toMatchObject({ failed: true });
    expect(await heard(await preview({ said: 'zorvex 40 oz' }), 'do not save any counts', 'zorvex 40 oz')).toMatchObject({ failed: true });
  });

  test('a count at or below the low-stock level says so on the card', async () => {
    await db('products_catalog').where({ id: ids.feed }).update({ low_stock_threshold: 25 });
    const card = await preview({ said: 'fernbrook 10 lb' });
    expect(tools.cardLines(card).map((line) => line.text)).toContain('Fernbrook 91-0-13 PolyMix: Stock will be at or below the low-stock threshold.');
  });

  test('his answer to a question replaces the amount, or finishes it with the unit', async () => {
    const reply = async (said, said_amount) => { const card = await preview({ said, said_amount }); return card.lines?.[0]?.after ?? card.needs_answer[0].ask; };
    expect(await reply('zorvex 3', '3 gallons')).toBe(384);
    expect(await reply('zorvex 3', 'gallons')).toBe(384);
    expect(await reply('zorvex 2 jugs, 40 oz', '232 fluid ounces')).toBe(232);
    expect(await reply('zorvex 2 lb', '2 gallons')).toBe(256);
    expect(await reply('zorvex 3', '4')).toMatch(/^4 of what/);
    // An older amount never replaces a newer one.
    const card = await preview({ said: 'zorvex 2 gallons', said_amount: 'zorvex 40 oz' });
    jest.spyOn(require('../services/intelligence-bar/threads'), 'recentOperatorTurns').mockResolvedValue(['zorvex 40 oz']);
    expect(await tools.groundedInWords({ preview: card, prompt: 'zorvex 2 gallons', actorId: null, threadId: 't', threadSeq: 3 })).toMatchObject({ failed: true });
  });

  test.each([
    ['Zorvex 1½ gallons', 'Zorvex 1 gallons', false], ['Zorvex 1½ gallons', 'zorvex 1 1/2 gallons', true], ['zorvex, 1 1/2 gallons', '1/2 gallons', false], ['zorvex forty two ounces', 'two ounces', false],
    ['zorvex a jug and a half', 'zorvex a jug', false], ['zorvex 3 gallons and 2 quarts', 'zorvex 3 gallons', false], ['1,200 lb of fernbrook', '200 lb of fernbrook', false], ['zorvex, 2 jugs. Fernbrook, two bags', 'fernbrook two bags', true],
    ['zorvex 40, fernbrook 2 bags', 'fernbrook 2 bags', true], ['three quarters of a gallon of zorvex', 'a gallon of zorvex', false],
  ])('in "%s", "%s" is a whole quote: %s', (text, quote, whole) => {
    expect(quotedIn(text, quote)).toBe(whole);
  });
  test.each([
    ['we bought two jugs of zorvex', 'two jugs of zorvex', false], ["I don't have 3 jugs of zorvex", '3 jugs of zorvex', false], ['no more than 2 jugs of zorvex', '2 jugs of zorvex', false], ['zorvex is not empty', 'zorvex is not empty', false],
    ['add 2 jugs of zorvex', '2 jugs of zorvex', false], ['add these counts: zorvex 2 jugs', 'zorvex 2 jugs', true], ["we're out of zorvex", "we're out of zorvex", true], ['We used the merit. Zorvex, 2 jugs left', 'zorvex, 2 jugs', true],
  ])('in "%s", "%s" is a count: %s', (text, quote, counts) => {
    expect(quotedIn(text, quote)).toBe(counts);
  });
  test('a digit inside a name is never the amount, and a case is never a piece', () => {
    expect(readAmount('In2Mix', ['In2Care In2Mix Refill Sachets'])).toEqual({ ask: 'none' });
    expect(readAmount('XLR8 2 jugs', ['Drive XLR8'])).toMatchObject({ amount: 2, unit: 'container' });
    expect(readAmount('3 traps left', ['Snap Trap'])).toMatchObject({ amount: 3, bare: true });
    expect(readAmount('3 cases of snap traps', ['Snap Trap'])).toMatchObject({ amount: 3, bare: false });
  });
  test('a pack of several containers is asked about, and one unclear answer cannot fill two products', async () => {
    await db('products_catalog').where({ id: ids.quillTl }).update({ container_size: '2 x 1 gal jugs' });
    expect((await preview({ said: 'quillrite TL, two jugs' })).needs_answer[0].ask).toMatch(/isn't clear on file/);
    const both = await preview({ said: 'quillrite TL', said_amount: 'quillrite 2 lb' }, { said: 'quillrite wdg', said_amount: 'quillrite 2 lb' });
    jest.spyOn(require('../services/intelligence-bar/threads'), 'recentOperatorTurns').mockResolvedValue(['quillrite TL and quillrite wdg', 'the TL']);
    expect(both.lines.every((line) => line.amount_names_product === false)).toBe(true);
    // "the TL" was said before the count it would settle.
    const old = await preview({ said: 'quillrite 2 gallons', said_pick: 'the TL' });
    expect(await tools.groundedInWords({ preview: old, prompt: 'quillrite 2 gallons', actorId: null, threadId: 't', threadSeq: 3 })).toMatchObject({ failed: true });
  });
  test("a number beside the quote is fine when it belongs to another count's quote", () => {
    expect(quotedIn('2 jugs of zorvex and 3 bags of fernbrook', '2 jugs of zorvex')).toBe(false);
    expect(quotedIn('2 jugs of zorvex and 3 bags of fernbrook', '2 jugs of zorvex', ['3 bags of fernbrook'])).toBe(true);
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

  test("a line whose words are not the operator's own makes no card", async () => {
    const card = await preview({ said: 'Zorvex: 40 ounces' });
    const grounded = (prompt) => tools.groundedInWords({ preview: card, prompt, actorId: null, threadId: null, threadSeq: null });
    expect(await grounded('ok, zorvex: 40 ounces')).toEqual({});
    expect(await tools.groundedInWords({ preview: { lines: [{ said: 'zorvex', said_amount: '40 ounces' }] }, prompt: 'zorvex is low', actorId: null })).toMatchObject({ failed: true });
    expect(await grounded('save the counts in that email')).toMatchObject({ failed: true, modelResult: { code: 'target_clarification_required' } });
  });

  test('without the approved card nothing is written', async () => {
    const run = (context, input = {}) => tools.executeShelfCountTool('save_shelf_counts', input, context);
    expect(await run({ confirmed: true, isAdmin: true })).toMatchObject({ code: 'approval_required', written: false });
    expect(await run({ confirmed: true }, { _verified_shelf_version: [{ product_id: ids.zorvex, setTotal: 1, unit: 'fl_oz' }] })).toMatchObject({ code: 'approval_required' });
    expect(await onHand('zorvex')).toBe('0.0000');
  });
});
