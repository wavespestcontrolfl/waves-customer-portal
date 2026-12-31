// Which spray a mosquito plan visit gets (owner 2026-12-25), from the products logged at the home.
const PROTOCOLS = require('../config/protocols.json');
const { CARD_KEYS, bookedCard, bookedCardKey, mosquitoMixFor, rotationNote, rotationStep, rotationVisit } = require('../services/mosquito-rotation');
const { matchServiceProtocol, followupVisitMatch } = require('../services/protocol-matcher');

const VISIT_DAY = '2027-03-31';
const ago = (days) => new Date(Date.parse(`${VISIT_DAY}T00:00:00Z`) - days * 86400000).toISOString().slice(0, 10);
const poly = (days, mosquito = true) => ({ day: ago(days), product: 'polyzone', mosquito });
const bif = (days, mosquito = true) => ({ day: ago(days), product: 'bifenthrin', mosquito });
const step = (history, callback = false) => rotationStep({ history, visitDay: VISIT_DAY, callback });

describe('a plan visit', () => {
  test.each([
    ['a home with no history starts on PolyZone with Tekko Pro', [], 'start'],
    ['bifenthrin from a pest visit does not block the first visit', [bif(5, false)], 'start'],
    ['PolyZone last time: bifenthrin', [poly(30)], 'bifenthrin'],
    ['bifenthrin last time: PolyZone', [bif(30), poly(60)], 'polyzone'],
    ['bifenthrin 27 days ago from a pest visit: PolyZone instead', [poly(30), bif(27, false)], 'polyzone'],
    ['bifenthrin 28 days ago has cleared', [poly(30), bif(28, false)], 'bifenthrin'],
    ['a PolyZone callback 20 days ago sends the PolyZone visit to bifenthrin', [bif(30), poly(20)], 'bifenthrin'],
    ['PolyZone 21 days ago has cleared', [poly(21), bif(10, false)], 'polyzone'],
    ['neither fits: no spray', [poly(20), bif(27, false)], 'none'],
    ['the same day counts', [poly(30), bif(0, false)], 'polyzone'],
  ])('%s', (_name, history, expected) => expect(step(history)).toBe(expected));
});

describe('a callback', () => {
  test.each([
    ['after a PolyZone visit keeps the callback card', [poly(10)], 'callback'],
    ['27 days after bifenthrin is PolyZone alone', [bif(27), poly(57)], 'polyzone'],
    ['28 days after bifenthrin keeps the callback card', [bif(28)], 'callback'],
    ['with both inside their intervals is no spray', [bif(14), poly(20)], 'none'],
  ])('%s', (_name, history, expected) => expect(step(history, true)).toBe(expected));
});

describe('the booked visit', () => {
  const visit = { id: 'v1', customer_id: 'c1', property_id: null, scheduled_date: VISIT_DAY, service_type: 'Monthly Mosquito Control Service', followup_source_service_id: null };
  const dbWith = (rows) => ({ raw: jest.fn().mockResolvedValue({ rows }) });

  test('a plan visit takes the rotation card, and a callback booked from it follows the callback rule', async () => {
    await expect(bookedCardKey(dbWith([poly(30)]), visit, 'mosquito_monthly')).resolves.toBe(CARD_KEYS.bifenthrin);
    await expect(bookedCardKey(dbWith([poly(10)]), { ...visit, followup_source_service_id: 'v0' }, 'mosquito_monthly')).resolves.toBe(CARD_KEYS.callback);
    await expect(bookedCardKey(dbWith([bif(10)]), { ...visit, is_callback: true }, 'mosquito_seasonal')).resolves.toBe(CARD_KEYS.polyzone);
  });

  test('a one-time spray and every other service keep their own card and read no history', async () => {
    const db = dbWith([poly(30)]);
    for (const key of ['mosquito_one_time', 'mosquito_misting_service', 'pest_general_quarterly', null]) {
      await expect(bookedCardKey(db, visit, key)).resolves.toBe(key);
    }
    expect(db.raw).not.toHaveBeenCalled();
  });

  test('the tech is told what went down too recently, and the first day it may again', async () => {
    expect(rotationNote({ history: [bif(28), poly(21)], visitDay: VISIT_DAY })).toBeNull();
    expect(rotationNote({ history: [bif(27), poly(20)], visitDay: VISIT_DAY }))
      .toBe('Bifenthrin went down here on Mar 4, so none before Apr 1. PolyZone went down here on Mar 11, so none before Apr 1.');
    await expect(bookedCard(dbWith([poly(30), bif(10, false)]), visit, 'mosquito_monthly')).resolves
      .toEqual({ cardKey: CARD_KEYS.polyzone, cardNote: 'Bifenthrin went down here on Mar 21, so none before Apr 18.' });
  });

  test('a history that cannot be read is an error on the card and no spray on the form, never a guess', async () => {
    const down = { raw: jest.fn().mockRejectedValue(new Error('down')) };
    await expect(bookedCardKey(down, visit, 'mosquito_monthly')).rejects.toThrow('down');
    await expect(mosquitoMixFor(down, visit, { serviceKey: 'mosquito_monthly' })).resolves.toMatchObject({ mix: 'none', mixNote: expect.stringContaining('didn’t load') });
    await expect(mosquitoMixFor(down, visit, { serviceKey: 'mosquito_one_time' })).resolves.toEqual({});
  });
});

describe('the cards', () => {
  const card = (key, isFollowup = false) => followupVisitMatch(matchServiceProtocol(PROTOCOLS, 'Monthly Mosquito Control Service', { serviceKey: key }), isFollowup).matchedVisit;

  test.each([
    ['bifenthrin', 'LESCO Crosscheck Plus', 1, '10404-120'],
    ['polyzone', 'Suspend Polyzone', 0.75, '101563-143'],
  ])('%s: one product, at one gallon per 1,000 sq ft', (name, product, amount, epa) => {
    const visit = card(CARD_KEYS[name]);
    expect(visit.completionDefaultProducts).toEqual([product]);
    expect(visit.mixRates[0]).toMatchObject({ product, perGallon: { amount, unit: 'fl oz' }, sprayVolume: '1 gal per 1,000 sq ft', epa });
    expect(`${visit.primary}\n${visit.secondary}`).not.toMatch(/tekko/i);
  });

  test('no spray lists larvicide only and prefills nothing', () => {
    const visit = card(CARD_KEYS.none);
    expect(visit.completionDefaultProducts).toBeUndefined();
    expect(JSON.stringify([visit.primary, visit.secondary, visit.lineMeta, visit.mixRates])).not.toMatch(/crosscheck|tekko|fl oz/i);
  });

  test('a callback sent to PolyZone keeps that card, and the plan key alone is still the first-visit card', () => {
    expect(card(CARD_KEYS.polyzone, true).visit).toBe(7);
    expect(card(CARD_KEYS.callback).visit).toBe(4);
    expect(card('mosquito_monthly').completionDefaultProducts).toEqual(['Suspend Polyzone', 'Tekko Pro IGR']);
    expect(card('mosquito_monthly', true).visit).toBe(4);
  });
});

test('only a plan visit can ask for the SOP of a rotation step, and each is the step its card key claims', () => {
  const { mosquito } = require('../config/protocols.json');
  const { matchServiceProtocol } = require('../services/protocol-matcher');
  for (const serviceKey of Object.values(CARD_KEYS)) {
    const { matchedVisit } = matchServiceProtocol({ mosquito }, 'Monthly Mosquito', { serviceKey });
    expect(rotationVisit(mosquito, 'mosquito_monthly', String(matchedVisit.visit))).toBe(matchedVisit);
    expect(rotationVisit(mosquito, 'mosquito_barrier', matchedVisit.visit)).toBeUndefined();
  }
  expect(rotationVisit(mosquito, 'mosquito_monthly', 5)).toBeUndefined();
});
