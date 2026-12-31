'use strict';
// One wind limit for mosquito spraying (owner 2026-12-29): 15 mph, which the label of every spray in the program allows.
const { mosquito } = require('../config/protocols.json');
const RULES = require('../config/reschedule-rules');
const { LABEL_RAIN_RULES } = require('../config/label-rain-rules');

const LIMIT = 15;
const rates = mosquito.visits.flatMap(({ mixRates }) => mixRates || []);
const mphIn = (text) => [...text.matchAll(/(\d+) mph/g)].map(([, mph]) => Number(mph));

test('every place that says a wind limit for mosquito spraying says the same one', () => {
  const said = mphIn(JSON.stringify(mosquito));
  expect(said.length).toBeGreaterThan(4);
  expect([...new Set(said)]).toEqual([LIMIT]);
  expect(RULES.serviceSensitivity.mosquito.max_wind_mph).toBe(LIMIT);
});

test('no spray in the program has a label that stops sooner', () => {
  const sprayed = [...new Set(rates.map(({ epa }) => epa))].map((epa) => LABEL_RAIN_RULES[epa]).filter((rule) => rule?.wind);
  expect(sprayed.map(({ product }) => product).sort()).toEqual(['LESCO Crosscheck Plus', 'Suspend Polyzone', 'Tekko Pro IGR']);
  for (const { product, wind } of sprayed) {
    const line = [].concat(wind).find(({ services }) => !services || services.test('Mosquito Barrier Treatment'));
    expect([product, line.mph >= LIMIT]).toEqual([product, true]);
  }
});
