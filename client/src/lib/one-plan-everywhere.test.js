// The Complete sheet keeps some strengths of its own. The Brief, the SOPs and the stock check read server/config/protocols.json. These
// hold the two together (owner 2026-12-29): change a product or a rate in one place only, and this fails.
import { describe, expect, test } from 'vitest';
import protocols from '../../../server/config/protocols.json';
import register from '../../../server/services/email-division/fact-register-data.js';
import { insideSprayRows } from './pest-sheet-rows';
import { PER_GALLON } from './pest-tanks';
import { CARDS } from './protocol-sheet-rows';
import { ANTAPEX_LEVELS } from './roach-sheet-rows';

const mixOf = (program, visit) => protocols[program].visits.find((step) => step.visit === visit).mixRates;
const planned = (program, visit, name) => mixOf(program, visit).find(({ product }) => name.test(product))?.perGallon;
const products = [...new Set(Object.values(protocols).flatMap(({ visits = [] }) => visits.flatMap(({ mixRates = [] }) => mixRates.map(({ product }) => product))))];

describe('a product on the Complete sheet is on the plan, at the same rate', () => {
  test('a regular pest visit, inside', () => {
    const rows = insideSprayRows(products.map((name) => ({ name })), ({ name }) => ({ name }));
    expect(rows.map(({ name, mixRate, amountUnit }) => [name, Number(mixRate), amountUnit.replace('_', ' ')]))
      .toEqual(mixOf('pest', 1).filter(({ where }) => where.startsWith('Inside')).map(({ product, perGallon }) => [product, perGallon.amount, perGallon.unit]));
  });

  test.each([['taurus', /^navigator/i], ['crosscheck', /crosscheck/i], ['surfactant', /surfactant/i]])('a regular pest visit, outside: %s', (key, name) => {
    expect(planned('pest', 1, name)?.amount).toBe(PER_GALLON[key]);
  });

  test.each([['flea_service', 'flea', 1], ['flea_followup', 'flea', 2], ['bed_bug_treatment', 'bed_bug', 2], ['bed_bug_followup', 'bed_bug', 3]])('%s', (card, program, visit) => {
    for (const [name, strength] of CARDS[card].strengths) expect([String(name), planned(program, visit, name)?.amount]).toEqual([String(name), strength]);
  });

  test('cockroach strengths', () => {
    expect(planned('cockroach', 1, /antapex/i)).toMatchObject({ amount: ANTAPEX_LEVELS[0], amountMax: ANTAPEX_LEVELS.at(-1) });
  });
});

test('the knowledge base says Waves applies only a product that is on the plan', () => {
  const said = register.FACTS.flatMap(({ slug, content }) => [...content.matchAll(/([A-Z][^.;(]*?) \([^)]*\) is the \w+ product Waves applies/g)].map(([, name]) => [slug, name]));
  expect(said.map(([slug]) => slug)).toContain('fact-gentrol-igr-hydroprene');
  for (const [slug, name] of said) expect([slug, products.some((product) => name.startsWith(product))]).toEqual([slug, true]);
});

test('wherever Gentrol IGR is on the plan, a gallon covers its label\'s 1,500 sq ft, and in the Antapex tank it says so', () => {
  const rows = Object.values(protocols).flatMap(({ visits = [] }) => visits.flatMap(({ mixRates = [] }) => mixRates.filter(({ product }) => product === 'Gentrol IGR')));
  expect(rows.map(({ sprayVolume }) => sprayVolume)).toEqual(rows.map(() => '1 gal per 1,500 sq ft'));
  const shared = rows.filter(({ limit }) => limit.startsWith('Same tank as the Antapex'));
  expect(shared).toHaveLength(2);
  for (const { limit } of shared) expect(limit).toContain('a gallon covers at least 1,500 sq ft');
});
