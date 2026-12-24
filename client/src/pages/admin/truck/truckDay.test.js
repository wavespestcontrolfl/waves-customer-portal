import { describe, expect, it } from 'vitest';
import { amountText, buildTruckRows } from './truckDay';

const visit = (id, over = {}) => ({ id, technicianId: 't1', technicianName: 'Sam', status: 'confirmed', serviceType: 'Lawn', windowStart: '08:00:00', customerId: `c-${id}`, ...over });
const check = (over = {}) => ({ checkedAt: 'now', issues: [], stock: [], products: [{ productId: 'p1', name: 'Product A', need: 0.6, unit: 'oz' }], ordersReadAt: 'read', ...over });
const truck = (over = {}) => ({ id: 'v1', name: 'Truck A', technicianId: 't1', technicianName: 'Sam', toolsListed: true, missingTools: [], ...over });
const row = (services, visits, truckDay = { trucks: [truck()] }) => buildTruckRows({ services, visits, truckDay })[0];

describe('truck day', () => {
  it('counts each short product, missing tool and gate code once, and names their stops', () => {
    const hold = { productId: 'p1', name: 'Product A', status: 'hold', share: 0, note: 'Out of stock' };
    const sam = row([visit('a'), visit('b')], { a: check({ stock: [hold] }), b: check({ stock: [{ ...hold }] }) },
      { trucks: [truck({ missingTools: [{ serviceId: 'a', tools: ['Ladder'] }, { serviceId: 'b', tools: ['Ladder'] }] })], missingGateCodes: ['b'] });
    expect(sam).toMatchObject({ short: 3, state: 'short', tools: [{ tool: 'Ladder', stops: [1, 2] }] });
    expect(sam.products).toEqual([{ productId: 'p1', name: 'Product A', unit: 'oz', need: 1.2, stops: [1, 2] }]);
    expect(sam.stops.map((stop) => stop.short)).toEqual([2, 3]);
    expect(sam.stock).toEqual([{ ...hold, ordersReadAt: 'read' }]);
  });

  it('names each tool to bring once with its stops, and leaves one the truck is known to lack under Missing', () => {
    const sprayer = { key: 'bg_sprayer', name: 'B&G sprayer', checklist: 'B&G 1 gal sprayer' };
    const light = { key: 'flashlight', name: 'Flashlight', checklist: 'Flashlight' };
    const sam = row([visit('a'), visit('b')], { a: check({ gear: [sprayer, light] }), b: check({ gear: [sprayer] }) },
      { trucks: [truck({ missingTools: [{ serviceId: 'a', tools: ['Flashlight'] }] })], gearPhotos: { bg_sprayer: 'photo' } });
    expect(sam.bring).toEqual([{ key: 'bg_sprayer', name: 'B&G sprayer', photo: 'photo', stops: [expect.objectContaining({ number: 1 }), expect.objectContaining({ number: 2 })] }]);
    expect(sam.tools).toEqual([{ tool: 'Flashlight', stops: [1] }]);
    expect(row([visit('a')], { a: check({ gear: null }) }).bring).toEqual([]);
  });

  it('stops on the way for low gas and for what a store sells that a visit is short of, before the first stop that needs it', () => {
    const store = { name: 'SiteOne', website: null };
    const hold = (productId, name, over) => ({ productId, name, status: 'hold', store, ...over });
    const visits = { a: check(), b: check({ stock: [hold('p1', 'Product A'), hold('p2', 'Product B'), hold('p3', 'Shipped', { store: null }), hold('p4', 'Low', { status: 'low' })] }) };
    const errands = (percent) => row([visit('a'), visit('b')], visits, { trucks: [truck()], gas: { t1: { percent } } }).errands;
    expect(errands(25)).toEqual([
      { key: 'gas', gas: 25, before: expect.objectContaining({ number: 1 }) },
      { key: 'SiteOne', store, products: ['Product A', 'Product B'], before: expect.objectContaining({ number: 2 }) },
    ]);
    expect(errands(26).map((errand) => errand.key)).toEqual(['SiteOne']);
    // No reading, or no stops left: nothing is guessed.
    expect(row([visit('a')], { a: check() }).errands).toEqual([]);
    expect(row([], {}, { trucks: [truck()], gas: { t1: { percent: 5 } } }).errands).toEqual([]);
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
      truckDay: { trucks: [truck(), truck({ id: 'v2', technicianId: 't2', technicianName: 'Alex' }), truck({ id: 'v3', technicianId: null })], gas: { t2: { percent: 40 } } } });
    expect(rows.map((r) => [r.name, r.stops.map((stop) => stop.number), r.gas?.percent])).toEqual([['Alex', [], 40], ['Sam', [2], undefined]]);
  });

  it('adds amounts only when every visit states one in the same unit', () => {
    const need = (b) => row([visit('a'), visit('b')], { a: check(), b: check({ products: [{ productId: 'p1', name: 'Product A', ...b }] }) }).products[0].need;
    expect(need({ need: 1, unit: 'oz' })).toBe(1.6);
    expect(need({ need: 1, unit: 'lb' })).toBeNull();
    expect(need({ need: null, unit: 'oz' })).toBeNull();
    expect(amountText({ need: 4, unit: 'each' })).toBe('4');
  });
});
