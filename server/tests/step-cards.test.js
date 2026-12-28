'use strict';
// The one list of step cards: what it holds is on the screen's list too, and never in a saved SOP.
const fs = require('fs');
const path = require('path');
const { stepCardOf, withoutStepCard } = require('../services/step-cards');

const source = fs.readFileSync(path.join(__dirname, '../../client/src/components/protocols/StepCard.jsx'), 'utf8');
const onScreen = [...source.match(/const CARDS = \{([\s\S]*?)\};/)[1].matchAll(/^\s*(\w+): \w+,$/gm)].map(([, key]) => key);

test('every card the screen can show is taken out of a saved SOP, and its steps can be reported', () => {
  expect(onScreen.length).toBeGreaterThan(2);
  for (const key of onScreen) {
    const card = { parts: ['Bring'] };
    expect(withoutStepCard({ revision: 'r', primaryLines: ['Fixture step'], [key]: card })).toEqual({ revision: 'r', primaryLines: ['Fixture step'] });
    expect(stepCardOf({ [key]: card })).toBe(card);
  }
});

test('an SOP without a card keeps all its words', () => {
  const sop = { revision: 'r', gear: [], notes: ['Fixture note'] };
  expect(stepCardOf(sop)).toBeUndefined();
  expect(withoutStepCard(sop)).toEqual(sop);
});
