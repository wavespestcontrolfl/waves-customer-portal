'use strict';
// The bait station card with no home behind it, and what it does when a home cannot be read. The home's own facts are read for real in
// visit-sop-postgres.test.js.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../models/db', () => jest.fn(() => { throw new Error('down'); }));
const logger = require('../services/logger');
const { attachBaitCards, withBaitCard } = require('../services/termite-bait-card');
const { termite } = require('../config/protocols.json');

const label = { label_url: 'https://example.com/trelona.pdf' };
const tables = (rows) => Object.assign((table) => {
  if (!(table in rows)) return { where: () => { throw new Error('down'); }, leftJoin: () => { throw new Error('down'); }, join: () => { throw new Error('down'); } };
  const q = { where: () => q, whereNotNull: () => q, first: async () => rows[table] };
  return q;
}, { raw: (sql) => sql });
const sop = { available: true, service: { programKey: 'termite', visitNumber: 2 } };

test('the library card has the label, every picture, and nothing about a home', async () => {
  const { baitStations: card } = await withBaitCard(sop, tables({ products_catalog: label }));
  expect(card.labelUrl).toBe(label.label_url);
  expect([card.station.picture, card.cartridge.picture, ...Object.values(card.gear).map(({ photo }) => photo)].every(Boolean)).toBe(true);
  for (const fact of ['stations', 'coverage', 'quoted']) expect(card).not.toHaveProperty(fact);
});

test('a home that cannot be read still has the card, and says neither no stations nor no bond', async () => {
  const procedure = { programKey: 'termite', visitNumber: '2' };
  await attachBaitCards([procedure, null], 'v1', tables({ products_catalog: label, scheduled_services: { id: 'v1', customer_id: 'c1', scheduled_date: '2026-06-10' } }));
  expect(procedure.baitStations.station.name).toBe('Trelona ATBS Bait Station');
  expect([procedure.baitStations.stations, procedure.baitStations.coverage]).toEqual([undefined, undefined]);
  expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('[termite-bait-card] bond of v1 not read'));
});

test('only the bait station visit gets the card', async () => {
  const others = [{ programKey: 'termite', visitNumber: 3 }, { programKey: 'rodent', visitNumber: 2 }];
  await attachBaitCards(others, 'v1', tables({}));
  expect(others.map(({ baitStations }) => baitStations)).toEqual([undefined, undefined]);
  for (const other of [{ ...sop, service: { programKey: 'termite', visitNumber: 7 } }, { available: false }, null]) expect(await withBaitCard(other, tables({}), 'v1')).toBe(other);
});

// Owner 2026-12-28: Trelona is the go-to station, HexPro the backup, and a quote that says Advance still gets Advance.
test('the written steps put in Trelona, and name another station only in the go-to rule', () => {
  const { primary, secondary, notes } = termite.visits.find(({ visit }) => visit === 2);
  const named = `${primary}\n${secondary}\n${notes}`.split('\n').filter((line) => /Advance|HexPro/.test(line));
  expect(named).toEqual(['Install Trelona stations per label and site plan, unless the quote says Advance. HexPro is the backup']);
});
