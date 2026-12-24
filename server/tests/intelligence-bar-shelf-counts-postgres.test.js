/**
 * save_shelf_counts (one card for a whole shelf walk) on real PostgreSQL: what each spoken count becomes, what is asked
 * instead of guessed, and that the counts save together or not at all. Synthetic products only.
 */
const { randomUUID } = require('crypto');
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
    const card = await preview({ said: 'zorvex, a jug and a half', amount: 1.5, unit: 'container' }, { said: 'two bags of the 91-0-13', amount: 2, unit: 'container' }, { said: 'quillrite wdg', said_amount: '8 ounces', amount: 8, unit: 'oz' });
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
    const card = await preview({ said: 'zorvex 40 ounces', amount: 40, unit: 'fl_oz' }, { said: 'quillrite wdg two pounds', amount: 2, unit: 'lb' });
    await db('products_catalog').where({ id: ids.quillWdg }).update({ inventory_on_hand: 1, updated_at: new Date() });
    expect(await save(card)).toMatchObject({ success: false, written: false, preview_changed: true });
    expect([await onHand('zorvex'), await onHand('quillWdg')]).toEqual(['0.0000', '1.0000']);
  });

  test('unclear words, units and containers are asked about, and never reach the card as counts', async () => {
    const card = await preview(
      { said: 'one gallon of zorvex.', amount: 1, unit: 'gal' },
      { said: 'quillrite', amount: 2, unit: 'container' },
      { said: 'fernbrook, 3', amount: 3 },
      { said: 'trundle, two of them', amount: 2, unit: 'container' },
      { said: 'plimsoll dust 5 oz', amount: 5, unit: 'oz' },
      { said: 'the blue stuff', amount: 1, unit: 'gal' },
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
      { said: 'zorvex 2 pounds', amount: 2, unit: 'lb' }, { said: 'fernbrook 20 lb', amount: 20, unit: 'lb' },
      { said: 'quillrite wdg on the shelf, 1 lb', amount: 1, unit: 'lb' }, { said: 'quillrite wdg in the truck, 2 lb', amount: 2, unit: 'lb' },
    );
    expect(card).toMatchObject({ code: 'needs_answer', already_right: ['Fernbrook 91-0-13 PolyMix'] });
    expect(card.needs_answer.map((row) => row.ask)).toEqual([expect.stringMatching(/lb doesn't fit/), expect.stringMatching(/more than once/), expect.stringMatching(/more than once/)]);
  });

  test('one count that matches the file does not hide a second count of that product', async () => {
    const card = await preview({ said: 'fernbrook on the shelf, 20 lb', amount: 20, unit: 'lb' }, { said: 'fernbrook in the truck, 2 lb', amount: 2, unit: 'lb' });
    expect(card).toMatchObject({ code: 'needs_answer', already_right: [] });
    expect(card.needs_answer.map((row) => row.ask)).toEqual([expect.stringMatching(/more than once/), expect.stringMatching(/more than once/)]);
  });

  test('another strength, an amount or unit never said, and a box of tubes are asked about', async () => {
    await db('products_catalog').where({ id: ids.gel }).update({ container_size: '4 tubes / 30 g' });
    const card = await preview(
      { said: 'zorvex 9.1 F, 2 jugs', amount: 2, unit: 'container' }, { said: 'fernbrook 4 lb', amount: 40, unit: 'lb' },
      { said: 'quillrite wdg, 3 bags', amount: 3, unit: 'lb' }, { said: 'trundle, two tubes', amount: 2, unit: 'container' },
    );
    expect(card.needs_answer.map((row) => row.ask)).toEqual([
      expect.stringMatching(/do not match one product/), "Those words don't say 40 lb. How much is there?", "Those words don't say 3 lb. How much is there?", expect.stringMatching(/isn't clear on file/),
    ]);
  });

  test('a strength is never the amount, a number with no unit is asked about, and an empty shelf needs no unit', async () => {
    const card = await preview(
      { said: 'zorvex 7.9 F, 2 jugs', amount: 7.9, unit: 'container' }, { said: 'fernbrook 3', amount: 3, unit: 'container' }, { said: 'none of the quillrite wdg left', amount: 0 },
    );
    expect(card.needs_answer.map((row) => row.ask)).toEqual([expect.stringMatching(/^Those words don't say 7\.9/), expect.stringMatching(/^3 of what\?/)]);
    expect(card.lines).toEqual([expect.objectContaining({ product: 'Quillrite WDG', after: 0 })]);
    expect((await preview({ said: 'zorvex 7.9 F, 2 jugs', amount: 2, unit: 'container' })).lines[0]).toMatchObject({ after: 192 });
  });

  test("another fertilizer's numbers, or words that hold two products, are asked about", async () => {
    const card = await preview({ said: 'zorvex 20%, 20 ounces', amount: 20, unit: 'oz' }, { said: 'fernbrook 24-0-11 two bags', amount: 2, unit: 'container' }, { said: 'quillrite wdg two bags, zorvex 40 ounces', amount: 40, unit: 'oz' });
    expect(card).toMatchObject({ code: 'needs_answer' });
    expect(card.needs_answer.map((row) => row.ask)).toEqual(Array(3).fill(expect.stringMatching(/do not match one product/)));
  });

  test('a pick between two products needs his reply, and amounts given later cannot trade places', async () => {
    const pick = { said: 'quillrite 2 lb', amount: 2, unit: 'lb', product_id: ids.quillWdg };
    expect((await preview(pick)).needs_answer[0].ask).toBe('Which one?');
    const heard = (card, ...turns) => {
      jest.spyOn(require('../services/intelligence-bar/threads'), 'recentOperatorTurns').mockResolvedValue(turns.slice(1));
      return tools.groundedInWords({ preview: card, prompt: turns[0], actorId: null, threadId: 't', threadSeq: 3 });
    };
    const picked = await preview({ ...pick, said_pick: 'the wdg' });
    expect(await heard(picked, 'the wdg', 'quillrite 2 lb')).toEqual({});
    expect(await heard(picked, 'quillrite 2 lb, not the wdg')).toMatchObject({ failed: true });
    const later = (a, b) => preview({ said: 'zorvex', said_amount: a, amount: Number(/\d+/.exec(a)[0]), unit: 'oz' }, { said: 'fernbrook', said_amount: b, amount: Number(/\d+/.exec(b)[0]), unit: 'lb' });
    expect(await heard(await later('zorvex 40 oz', 'fernbrook 10 lb'), 'zorvex 40 oz, fernbrook 10 lb', 'zorvex and fernbrook')).toEqual({});
    expect(await heard(await later('40 oz', '10 lb'), '40 oz and 10 lb', 'zorvex and fernbrook')).toMatchObject({ failed: true });
    const one = await preview({ said: 'zorvex', said_amount: '40 oz', amount: 40, unit: 'oz' });
    expect(await heard(one, '40 oz', 'count the zorvex')).toEqual({});
    expect(await heard(one, '40 oz of something else', 'count the zorvex')).toMatchObject({ failed: true });
  });

  test('a count at or below the low-stock level says so on the card', async () => {
    await db('products_catalog').where({ id: ids.feed }).update({ low_stock_threshold: 25 });
    const card = await preview({ said: 'fernbrook 10 lb', amount: 10, unit: 'lb' });
    expect(tools.cardLines(card).map((line) => line.text)).toContain('Fernbrook 91-0-13 PolyMix: Stock will be at or below the low-stock threshold.');
  });

  test.each([['a jug and a half', 1.5], ['forty two ounces', 42], ['three quarters of a gallon', 0.75], ['1 1/2 jugs', 1.5], ['two hundred fifty', 250],
    ['8 pounds and a half', 8.5], ['1,200 lb', 1200], ['two dozen', 24], ['none left', 0], ['.5 gallons', 0.5]])('"%s" holds %s', (words, amount) => {
    const { amountsSaid } = require('../services/intelligence-bar/shelf-count-words');
    expect(amountsSaid(words).has(amount)).toBe(true);
    expect(amountsSaid('.5 gallons').has(5)).toBe(false);
  });

  test("a line whose words are not the operator's own makes no card", async () => {
    const card = await preview({ said: 'Zorvex: 40 ounces', amount: 40, unit: 'fl_oz' });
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
