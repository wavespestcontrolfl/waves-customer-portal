import { describe, expect, it } from 'vitest';
import { amountText, buildTruckRows, tankAmount } from './truckDay';

const visit = (id, over = {}) => ({ id, technicianId: 't1', technicianName: 'Sam', status: 'confirmed', serviceType: 'Lawn', windowStart: '08:00:00', customerId: `c-${id}`, ...over });
const check = (over = {}) => ({ checkedAt: 'now', issues: [], stock: [], products: [{ productId: 'p1', name: 'Product A', need: 0.6, unit: 'oz' }], ordersReadAt: 'read', ...over });
const truck = (over = {}) => ({ id: 'v1', name: 'Truck A', technicianId: 't1', technicianName: 'Sam', toolsListed: true, missingTools: [], ...over });
const row = (services, visits, truckDay = { trucks: [truck()] }) => buildTruckRows({ services, visits, truckDay })[0];

describe('truck day', () => {
  it('counts each short product, missing tool and gate code once, across stops', () => {
    const hold = { productId: 'p1', name: 'Product A', status: 'hold', share: 0, note: 'Out of stock' };
    const sam = row([visit('a'), visit('b')], { a: check({ stock: [hold] }), b: check({ stock: [{ ...hold }] }) },
      { trucks: [truck({ missingTools: [{ serviceId: 'a', tools: ['Ladder'] }, { serviceId: 'b', tools: ['Ladder'] }] })], missingGateCodes: ['b'] });
    expect(sam).toMatchObject({ short: 3, state: 'short', tools: ['Ladder'] });
    expect(sam.products).toEqual([{ productId: 'p1', name: 'Product A', unit: 'oz', need: 1.2 }]);
    expect(sam.stops.map((stop) => stop.short)).toEqual([2, 3]);
    expect(sam.stock).toEqual([{ ...hold, ordersReadAt: 'read' }]);
  });

  it('names each tool to bring once, and leaves one the truck is known to lack under Missing', () => {
    const sprayer = { key: 'bg_sprayer', name: 'B&G sprayer', checklist: 'B&G 1 gal sprayer', flow: '8.9 oz/min' };
    const light = { key: 'flashlight', name: 'Flashlight', checklist: 'Flashlight' };
    const sam = row([visit('a'), visit('b')], { a: check({ gear: [sprayer, light] }), b: check({ gear: [sprayer] }) },
      { trucks: [truck({ missingTools: [{ serviceId: 'a', tools: ['Flashlight'] }] })], gearPhotos: { bg_sprayer: 'photo' } });
    expect(sam.bring).toEqual([{ key: 'bg_sprayer', name: 'B&G sprayer', flow: '8.9 oz/min', photo: 'photo' }]);
    expect(sam.tools).toEqual(['Flashlight']);
    // What it is for stays only when every stop that brings it says the same.
    const gloves = (note) => check({ gear: [{ key: 'nitrile_gloves_14', name: '14 mil nitrile gloves', checklist: null, note }] });
    const noteOf = (...notes) => row(notes.map((_, i) => visit(`v${i}`)), Object.fromEntries(notes.map((note, i) => [`v${i}`, gloves(note)]))).bring[0].note;
    expect(noteOf('For Taurus SC', 'For Taurus SC')).toBe('For Taurus SC');
    expect(noteOf('For Taurus SC', 'For Certainty', 'For Certainty')).toBeUndefined();
    expect(row([visit('a')], { a: check({ gear: null }) }).bring).toEqual([]);
  });

  it('lawns with the same mix share one tank, another strength is its own, and the tip no longer says the water', () => {
    const mix = (gallons, perGallon = 3) => check({ tanks: [{ gallons, products: [{ productId: 'n', name: 'Micros', perGallon, unit: 'fl oz' }] }], gear: [{ key: 'lawn_gun_tip', name: 'Tip', checklist: null }] });
    const truckDay = { trucks: [truck()], water: { t1: { gallons: { lawn_gun_tip: 40 }, lawnsNotMeasured: 1 } } };
    const sam = row([visit('a'), visit('b'), visit('c'), visit('d', { status: 'completed' })], { a: mix(15), b: mix(10), c: mix(8, 1), d: mix(99) }, truckDay);
    expect(sam.tanks.map(({ gallons, products }) => [gallons, products[0].perGallon])).toEqual([[25, 3], [8, 1]]);
    expect(sam.bring[0]).toMatchObject({ gallons: undefined, lawnsNotMeasured: undefined });
    expect(sam.lawnsNotMeasured).toBe(1);
    expect(row([visit('a')], { a: check({ gear: [{ key: 'lawn_gun_tip', name: 'Tip', checklist: null }] }) }, truckDay).bring[0]).toMatchObject({ gallons: 40, lawnsNotMeasured: 1 });
  });

  it('a tank amount follows the water, and a gallon or more is said both ways', () => {
    const micros = { perGallon: 3, unit: 'fl oz' };
    expect([110, 40, 0, NaN].map((water) => tankAmount(micros, water))).toEqual(['2.58 gal (330 fl oz)', '120 fl oz', '', '']);
    expect(tankAmount({ perGallon: 0.25, unit: 'fl oz' }, 110)).toBe('27.5 fl oz');
  });

  it('stops on the way for low gas and for a store with an order waiting, not for what is only short', () => {
    const store = { name: 'SiteOne', website: null, stopKey: 'siteone:9' };
    const visits = { a: check({ stock: [{ productId: 'p1', name: 'Product A', status: 'hold' }] }) };
    const errands = (percent, pickups) => row([visit('a')], visits, { trucks: [truck()], gas: { t1: { percent } }, pickups }).errands;
    expect(errands(25, [store])).toMatchObject([{ key: 'gas', gas: 25 }, { key: 'siteone:9', store }]);
    expect(errands(26, [])).toEqual([]);
    // No reading, or no stops left: nothing is guessed.
    expect(row([visit('a')], visits).errands).toEqual([]);
    expect(row([], {}, { trucks: [truck()], gas: { t1: { percent: 5 } }, pickups: [store] }).errands).toEqual([]);
  });

  it('a stop someone added: mine says when, a store taken by someone else says who, and a finished one is gone', () => {
    const store = { name: 'SiteOne', website: null, stopKey: 'siteone:9' };
    const errands = (addedStops, more = {}) => row([visit('a')], {}, { trucks: [truck()], pickups: [store], addedStops, ...more }).errands;
    const mine = { stopKey: 'siteone:9', technicianId: 't1', technicianName: 'Sam', status: 'active', id: 'r1', time: '10:05' };
    expect(errands([mine])).toMatchObject([{ key: 'siteone:9', added: { id: 'r1', time: '10:05' }, takenBy: null }]);
    expect(errands([{ ...mine, technicianId: 't2', technicianName: 'Alex' }])).toMatchObject([{ added: null, takenBy: 'Alex' }]);
    expect(errands([{ ...mine, technicianId: 't2', status: 'completed' }])).toEqual([]);
    // The last visit is done and the stop is still ahead.
    expect(row([visit('a', { status: 'completed' })], {}, { trucks: [truck()], pickups: [store], addedStops: [mine] }).errands).toMatchObject([{ key: 'siteone:9', added: { id: 'r1' } }]);
    // Added on a later day, where nothing else says to stop.
    expect(errands([{ ...mine, stopKey: 'gas', title: 'Get gas' }], { pickups: [] })).toMatchObject([{ key: 'gas', title: 'Get gas', added: { id: 'r1' } }]);
  });

  it('an order that is ready is a card of its own until it is picked up: two at one branch, no visits left, a stop done before it was ready', () => {
    const ready = (number) => ({ name: 'SiteOne', website: null, stopKey: 'siteone:9', branch: 'Sarasota', ready: { number, by: '2099-01-09', products: [] } });
    const day = { trucks: [truck()], gas: { t1: { percent: 5 } }, pickups: [ready('M900000001'), ready('M900000002')] };
    const cards = (visits, more) => row(visits, {}, { ...day, ...more }).errands;
    expect(cards([visit('a')]).map(({ key }) => key)).toEqual(['gas', 'M900000001', 'M900000002']);
    expect(cards([visit('a', { status: 'completed' })]).map(({ key }) => key)).toEqual(['M900000001', 'M900000002']);
    const stop = { stopKey: 'siteone:9', technicianId: 't1', status: 'completed', id: 'r1' };
    expect(cards([visit('a')], { gas: {}, addedStops: [stop] })).toMatchObject([{ key: 'M900000001', added: null }, { key: 'M900000002', added: null }]);
    expect(cards([visit('a')], { gas: {}, addedStops: [{ ...stop, status: 'active' }] })).toMatchObject([{ added: { id: 'r1' } }, { added: { id: 'r1' } }]);
  });

  it('two orders still being made at one branch are two cards, on a day with visits left', () => {
    const order = (number) => ({ name: 'SiteOne', website: null, stopKey: 'siteone:9', branch: 'Sarasota', order: { number, products: [] } });
    const keys = (visits) => row(visits, {}, { trucks: [truck()], pickups: [order('M900000001'), order('M900000002')] }).errands.map(({ key }) => key);
    expect(keys([visit('a')])).toEqual(['M900000001', 'M900000002']);
    expect(keys([visit('a', { status: 'completed' })])).toEqual([]);
  });

  it('low stock is not short', () => {
    expect(row([visit('a')], { a: check({ stock: [{ productId: 'p1', status: 'low' }] }) })).toMatchObject({ short: 0, state: 'ready' });
  });

  it('says Ready only when every check answered and the truck has a tool list', () => {
    const state = (visits, day) => row([visit('a')], visits, day).state;
    expect(state({ a: check() })).toBe('ready');
    expect(state({ a: { pending: true, issues: [] } })).toBe('checking');
    expect(state({ a: { checkedAt: null, issues: [] } })).toBe('open');
    expect(state(null)).toBe('open');
    expect(state({ a: check({ products: [] }) })).toBe('open');
    expect(state({ a: check({ issues: [{ kind: 'stock', status: 'unknown' }] }) })).toBe('open');
    expect(state({ a: check() }, { trucks: [truck({ toolsListed: false })] })).toBe('open');
    expect(state({ a: check() }, { trucks: [] })).toBe('open');
  });

  it('leaves out finished stops, keeps the day’s numbers, and lists a truck with no stops', () => {
    const rows = buildTruckRows({ services: [visit('a', { status: 'completed' }), visit('b'), visit('c', { technicianId: null })], visits: { b: check() },
      truckDay: { trucks: [truck(), truck({ id: 'v2', technicianId: 't2', technicianName: 'Alex' }), truck({ id: 'v3', technicianId: null })] } });
    expect(rows.map((r) => [r.name, r.stops.map((stop) => stop.number)])).toEqual([['Alex', []], ['Sam', [2]]]);
  });

  it('adds amounts only when every visit states one in the same unit', () => {
    const need = (b) => row([visit('a'), visit('b')], { a: check(), b: check({ products: [{ productId: 'p1', name: 'Product A', ...b }] }) }).products[0].need;
    expect(need({ need: 1, unit: 'oz' })).toBe(1.6);
    expect(need({ need: 1, unit: 'lb' })).toBeNull();
    expect(need({ need: null, unit: 'oz' })).toBeNull();
    expect(amountText({ need: 4, unit: 'each' })).toBe('4');
    expect(amountText({ need: 0.003125, unit: 'gal' })).toBe('0.003 gal');
    expect(amountText({ need: 0, unit: 'gal' })).toBe('0 gal');
  });

  it('loads only what the truck does not already have, and the whole amount when it was never counted', () => {
    const load = (stock, over) => row([visit('a')], { a: check(over) }, { trucks: [truck()], stock }).load.map((product) => product.need);
    const has = (amount, unit = 'oz') => ({ t1: [{ productId: 'p1', name: 'Product A', amount, unit }] });
    expect(load(has(0.6))).toEqual([]);
    expect(load(has(0.4))).toEqual([0.2]);
    expect(load(has(0), { products: [{ productId: 'p1', name: 'Product A', need: 0.003125, unit: 'oz' }] })).toEqual([0.003125]);
    expect(load(has(0))).toEqual([0.6]);
    expect(load({})).toEqual([0.6]);
    expect(load(null)).toEqual([0.6]);
    expect(load(has(9, 'lb'))).toEqual([0.6]);
    expect(load(has(9), { products: [{ productId: 'p1', name: 'Product A', need: null, unit: 'oz' }] })).toEqual([null]);
    // What is low is under Low, not here.
    expect(load({}, { stock: [{ productId: 'p1', name: 'Product A', status: 'hold' }] })).toEqual([]);
  });

  it('has nothing to count against when the read failed or the technician has no truck', () => {
    const onTruck = (truckDay) => row([visit('a')], { a: check() }, truckDay).onTruck;
    expect(onTruck({ trucks: [truck()], stock: {} })).toEqual([]);
    expect(onTruck({ trucks: [truck()], stock: null })).toBeNull();
    expect(onTruck({ trucks: [], stock: {} })).toBeNull();
  });
});
