'use strict';
// What the termite bond and renewal card is given, and which visits show it.
const { attachStepCards, withStepCard } = require('../services/step-cards');
const { matchServiceProtocol } = require('../services/protocol-matcher');
const protocols = require('../config/protocols.json');

// The home's own bond, or none: every other read is empty.
const connWith = (bond) => {
  const answers = { scheduled_services: { id: 'v1', customer_id: 'c1', scheduled_date: '2027-02-27' }, 'termite_bonds as b': bond };
  const conn = (table) => {
    const query = new Proxy({}, { get: (_, method) => {
      if (method === 'first') return async () => answers[table];
      if (method === 'then') return (resolve) => resolve([]);
      return () => query;
    } });
    return query;
  };
  conn.raw = (sql) => sql;
  return conn;
};
const attach = async (visits, bond) => {
  const entries = visits.map((visitNumber) => ({ procedure: { programKey: 'termite', visitNumber } }));
  await attachStepCards(entries, { visitId: 'v1', conn: connWith(bond) });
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
  expect(card.coverage).toEqual({ kind: 'bond', years: 5, ends: '2030-06-01' });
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

test('the SOP shows the card with no home on it, and any other SOP stays as it is', async () => {
  const sop = { available: true, service: { programKey: 'termite', visitNumber: 6 } };
  expect((await withStepCard(sop, null)).termiteBond.coverage).toBeNull();
  const other = { ...sop, service: { programKey: 'rodent', visitNumber: 6 } };
  expect((await withStepCard(other, null)).termiteBond).toBeUndefined();
});
