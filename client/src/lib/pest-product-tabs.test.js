import { describe, expect, it } from 'vitest';
import { boxedSurfactant, openingTab, pestCards, pestTabOf, tabsShown } from './pest-product-tabs';

const product = (id, name, more = {}) => ({ id, name, category: 'insecticide', inventory_on_hand: 5, service_lines: ['pest'], ...more });
const rowOf = (item, more = {}) => ({ productId: item.id, name: item.name, product: item, active: true, ...more });

describe('pestTabOf', () => {
  it.each([
    ['Taurus SC', 'SC', 'Spray'], ['Atticus Antapex WSG', 'WSG', 'Spray'], ['Advion WDG', 'water dispersible granule', 'Spray'],
    ['Advion Ant Bait Gel', 'gel bait', 'Bait'], ['Advion Fire Ant Bait', 'granular', 'Bait'],
    ['Talstar XTRA', 'granular', 'Granules'], ['Delta Dust', 'dust', 'Dust'], ['CimeXa', 'powder', 'Dust'],
  ])('%s (%s) is under %s', (name, formulation, tab) => expect(pestTabOf({ name, formulation, category: 'insecticide' })).toBe(tab));
});

describe('pestCards', () => {
  const taurus = product('t', 'Taurus SC');
  const cross = product('c', 'LESCO Crosscheck Plus');
  const surfactant = product('s', 'LESCO 90/10 Nonionic Surfactant', { category: 'Adjuvant' });
  const tekko = product('k', 'Tekko Pro');
  const adjourn = product('a', 'Adjourn SC');
  const demand = product('d', 'Demand CS', { inventory_on_hand: 0 });
  const catalog = [taurus, cross, surfactant, tekko, demand, adjourn,
    product('u', 'Cyzmic CS', { inventory_on_hand: null }), product('l', 'Celsius WG', { category: 'herbicide', service_lines: ['lawn'] })];
  const names = (rows) => pestCards({ rows, catalog, tab: 'Spray' }).more.map((row) => row.name);

  it('keeps what the visit opened with first, then A to Z, and what is out last', () => {
    const rows = [rowOf(taurus), rowOf(cross), rowOf(surfactant)];
    const { planned, more } = pestCards({ rows, catalog, tab: 'Spray' });
    expect(planned.map((row) => row.name)).toEqual(['Taurus SC', 'LESCO Crosscheck Plus']);
    expect(more.map((row) => row.name)).toEqual(['Adjourn SC', 'Tekko Pro', 'Demand CS']);
  });

  it('offers only what is tagged for pest, and keeps what the visit brought', () => {
    const crossfire = product('x', 'MGK Crossfire', { service_lines: null });
    const shelf = [tekko, crossfire, product('v', 'Conserve SC', { service_lines: ['tree_shrub', 'palm'] })];
    expect(pestCards({ rows: [], catalog: shelf, tab: 'Spray' }).more.map((row) => row.name)).toEqual(['Tekko Pro']);
    expect(pestCards({ rows: [rowOf(crossfire)], catalog: shelf, tab: 'Spray' }).planned.map((row) => row.name)).toEqual(['MGK Crossfire']);
  });

  it('on a one-pest visit offers only what is rated for that pest, and keeps what the visit brought', () => {
    const { planned, more } = pestCards({ rows: [rowOf(taurus)], catalog, tab: 'Spray', picks: [cross], rated: ['a', 'u'] });
    expect(planned.map((row) => row.name)).toEqual(['Taurus SC', 'LESCO Crosscheck Plus']);
    expect(more.map((row) => row.name)).toEqual(['Adjourn SC']);
    expect(pestCards({ rows: [rowOf(taurus)], catalog, tab: 'Spray', rated: [] }).more).toEqual([]);
  });

  it('on a one-pest visit shows no tab with nothing in it, until a product is added to it', () => {
    const dust = product('cx', 'CimeXa');
    const sheet = { rows: [rowOf(taurus)], catalog: [...catalog, dust] };
    expect(tabsShown(sheet)).toEqual(['Spray', 'Bait', 'Granules', 'Dust']);
    expect(tabsShown({ ...sheet, rated: ['a'] })).toEqual(['Spray']);
    expect(tabsShown({ ...sheet, rated: ['a', 'cx'] })).toEqual(['Spray', 'Dust']);
    expect(tabsShown({ rows: [...sheet.rows, rowOf(product('g', 'Advion Gel Bait'), { added: true })], catalog, rated: [] })).toEqual(['Spray', 'Bait']);
  });

  it('leaves a product where it stands once it is added', () => {
    expect(names([rowOf(taurus), rowOf(tekko, { added: true })])).toEqual(['Adjourn SC', 'LESCO Crosscheck Plus', 'Tekko Pro', 'Demand CS']);
  });

  it('gives the surfactant its own card where there is no Crosscheck to hold its box', () => {
    const alone = rowOf(surfactant);
    expect(boxedSurfactant([alone])).toBeNull();
    expect(pestCards({ rows: [alone], catalog, tab: 'Spray' }).planned).toEqual([alone]);
  });

  it('opens on the first product of the visit', () => {
    expect(openingTab([rowOf(taurus, { active: false }), rowOf(product('g', 'Advion Gel Bait'))])).toBe('Bait');
    expect(openingTab([])).toBe('Spray');
  });
});
