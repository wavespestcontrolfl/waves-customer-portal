// The rodent card's close-out actions (owner 2026-11-23/25, protocols page D9 + D15a/b): only placing a rodenticide is a treatment. An
// inspection, a trap, a check, a seal, a non-toxic block or a re-inspection records no treatment, so no re-entry advisory follows it.
const protocols = require('../config/protocols.json');
const { parseProtocolLines } = require('../services/waveguard-plan-engine');
const { _internals: { buildCompletionActions } } = require('../routes/admin-protocols');

const PRODUCTS = [
  { id: 'victor', name: 'Victor Expanded Trigger Rat Snap Trap', active: true, category: 'rodent_trap', default_unit: 'each' },
  { id: 'tomcat', name: 'Tomcat Bait Chunx with Bromethalin', active: true, category: 'rodenticide', epa_reg_number: '12455-132' },
  { id: 'blox', name: 'Contrac Blox', active: true, category: 'rodenticide', epa_reg_number: '12455-79' },
];
const actionsOf = (programKey, visit) => buildCompletionActions({
  lines: [...parseProtocolLines(visit.primary, 'base'), ...parseProtocolLines(visit.secondary, 'conditional')], products: PRODUCTS, programKey, visit,
});

describe('rodent card close-out actions', () => {
  test('only the bait placements on the bait-station card are treatments, each with its own product and never selected base work', () => {
    const treated = [];
    for (const visit of protocols.rodent.visits) {
      for (const action of actionsOf('rodent', visit)) if (action.treatmentApplied) treated.push([visit.visit, action.product?.id, action.conditional, action.product?.method]);
    }
    expect(treated.sort()).toEqual([[5, 'blox', true, 'bait_placement'], [5, 'tomcat', true, 'bait_placement']]);
  });

  test('every rodent step fits the 240 characters a closeout can submit', () => {
    const long = protocols.rodent.visits.flatMap((visit) => [visit.primary, visit.secondary].flatMap((text) => String(text || '').split('\n')))
      .filter((line) => line.length > 240);
    expect(long).toEqual([]);
  });

  test('a customer who buys trapping without sealing still gets the traps out, and is told the entries are open (owner 2026-12-26)', () => {
    const check = protocols.rodent.visits.find((v) => v.visit === 4);
    const last = check.primary.split('\n').find((line) => line.startsWith('Last check'));
    expect(last).toMatch(/if sealing was sold, every entry sealed/);
    expect(last).not.toMatch(/and the entries are sealed/);
    expect(check.secondary).toMatch(/Trapping only, sealing declined: note in writing that the entries are still open/);
  });

  test('the pest program keeps no rodent card of its own: rodent work is the rodent program\'s', () => {
    expect(protocols.pest.visits.every((v) => !/rodent|rat|mice|bait station/i.test(String(v.visit_type || '')))).toBe(true);
    expect(protocols.pest.visits.find((v) => v.visit === 5)?.visit_type).toBe('Fire Ant Yard Treatment');
    expect(JSON.stringify(protocols.pest)).not.toMatch(/Contrac|Tomcat|bromethalin/i);
  });

  test('no rodent card lists the snap trap as a product line, keyed or legacy', () => {
    for (const visit of protocols.rodent.visits) {
      for (const action of actionsOf('rodent', visit)) expect([visit.visit, action.product?.id]).not.toEqual([visit.visit, 'victor']);
    }
  });

  test('every exclusion card checks for bats and live animals in the steps, before sealing or a repair', () => {
    for (const n of [3, 6, 7]) {
      const steps = protocols.rodent.visits.find((v) => v.visit === n).primary.split('\n');
      const bats = steps.findIndex((line) => /^Check for bats/.test(line));
      const seal = steps.findIndex((line) => /^Seal each numbered entry|^Failed seal/.test(line));
      expect([n, bats >= 0, bats < seal]).toEqual([n, true, true]);
    }
  });

  test('both trap setup cards ask about peanut allergies before the bait step', () => {
    for (const n of [2, 6]) {
      const steps = protocols.rodent.visits.find((v) => v.visit === n).primary.split('\n');
      const ask = steps.findIndex((line) => /peanut allergies/.test(line));
      const bait = steps.findIndex((line) => /pea-size/.test(line));
      expect([n, ask >= 0, ask < bait]).toEqual([n, true, true]);
    }
  });
});
