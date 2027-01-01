'use strict';
// What the termite bond and renewal card is given, and which visits show it.
const { attachStepCards, withStepCard } = require('../services/step-cards');
const { matchServiceProtocol } = require('../services/protocol-matcher');
const protocols = require('../config/protocols.json');

// The home's own bond, or none: every other read is empty.
const connWith = (bond, signed) => {
  const answers = { scheduled_services: { id: 'v1', customer_id: 'c1', scheduled_date: '2027-02-27' }, 'termite_bonds as b': bond, customer_contracts: signed, customer_properties: { id: 'home1' } };
  const conn = (table) => {
    conn.read.push(table);
    const query = new Proxy({}, { get: (_, method) => {
      if (method === 'first') return async () => answers[table];
      if (method === 'then') return (resolve) => resolve([]);
      return () => query;
    } });
    return query;
  };
  conn.raw = (sql) => sql;
  conn.read = [];
  return conn;
};
const attach = async (visits, bond, signed) => {
  const entries = visits.map((visitNumber) => ({ procedure: { programKey: 'termite', visitNumber } }));
  await attachStepCards(entries, { visitId: 'v1', conn: connWith(bond, signed) });
  return entries.map(({ procedure }) => procedure);
};
const BOND = { term_years: 5, ends: '2030-06-01' };

test('all three bonds and the yearly renewal are the visit the card is for', () => {
  for (const serviceKey of ['termite_renewal', 'termite_bond_1yr', 'termite_bond_5yr', 'termite_bond_10yr']) {
    const match = matchServiceProtocol(protocols, serviceKey, { serviceKey });
    expect([match.programKey, Number(match.matchedVisit.visit)]).toEqual(['termite', 6]);
  }
});

test('the card has its steps, and the bond of the home', async () => {
  const [{ termiteBond: card }] = await attach([6], BOND);
  expect(card.parts).toEqual(['Explain', 'Offer', 'Renew', 'Terms']);
  expect(card.coverage).toEqual({ kind: 'bond', years: 5, ends: '2030-06-01', repairs: false });
});

test('a bond pays for repairs only when the signed agreement says so', async () => {
  const { _copy } = require('../models/migrations/20261231150000_termite_bond_covers_repair');
  const repairs = async (text) => (await attach([6], BOND, text && { contract_text_snapshot: text }))[0].termiteBond.coverage.repairs;
  expect(await repairs(_copy.BODY)).toBe(true);
  expect(await repairs('This agreement is for retreatment only.')).toBe(false);
  expect(await repairs(null)).toBe(false);
});

test('a bond that ended before the visit is not shown as covering the home', async () => {
  const [{ termiteBond: card }] = await attach([6], { ...BOND, ends: '2027-01-01' });
  expect(card.coverage).toBeFalsy();
});

test('a bond added to a bait station visit shows both cards, each on its own service', async () => {
  const [stations, bond] = await attach([2, 6], BOND);
  expect([Boolean(stations.baitStations), Boolean(stations.termiteBond)]).toEqual([true, false]);
  expect([Boolean(bond.baitStations), Boolean(bond.termiteBond)]).toEqual([false, true]);
});

test('both termite cards on a stop share one read of the visit, the bond and the agreement', async () => {
  const conn = connWith(BOND);
  const entries = [2, 6].map((visitNumber) => ({ procedure: { programKey: 'termite', visitNumber } }));
  await attachStepCards(entries, { visitId: 'v1', conn });
  for (const table of ['scheduled_services', 'termite_bonds as b', 'customer_contracts']) expect(conn.read.filter((name) => name === table)).toHaveLength(1);
  expect(entries[0].procedure.baitStations.coverage).toEqual(entries[1].procedure.termiteBond.coverage);
});

test('the SOP shows the card with no home on it, and any other SOP stays as it is', async () => {
  const sop = { available: true, service: { programKey: 'termite', visitNumber: 6 } };
  expect((await withStepCard(sop, null)).termiteBond.coverage).toBeNull();
  const other = { ...sop, service: { programKey: 'rodent', visitNumber: 6 } };
  expect((await withStepCard(other, null)).termiteBond).toBeUndefined();
});
