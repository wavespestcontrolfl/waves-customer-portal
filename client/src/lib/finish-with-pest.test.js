import { describe, expect, test } from 'vitest';
import { alsoFinishFields, baitVisitsFor, formVisitsFor, isStationProduct, lawnBesideTreeShrub, noteNamesVisit, splitBothBodies, stationObservations } from './finish-with-pest';

const OPTIONS = { stationSheetOn: true };
const STOP = { customerId: 'c1', technicianId: 't1', scheduledDate: '2026-12-24', propertyId: 'p1', status: 'confirmed' };
const PEST = {
  ...STOP, id: 'pest', serviceType: 'Quarterly Pest Control', fastCompleteReportEnabled: true,
  completionProfile: { serviceKey: 'pest_general_quarterly', category: 'pest_control' },
};
const BAIT = {
  ...STOP, id: 'bait', serviceType: 'Rodent Bait Stations', finishWithPestEnabled: true,
  typedReportFlowEnabled: true, stationFastCompleteEnabled: true, findingsSchema: { type: 'rodent_bait_station' },
  completionProfile: { serviceKey: 'rodent_bait_quarterly', findingsType: 'rodent_bait_station' },
};
const TERMITE = {
  ...BAIT, id: 'termite', serviceType: 'Termite Bait Stations', findingsSchema: { type: 'termite_bait_station' },
  completionProfile: { serviceKey: 'termite_active_bait_quarterly', findingsType: 'termite_bait_station' },
};
const idsOf = (row, rows) => baitVisitsFor(row, rows, OPTIONS).map(({ id }) => id);
const found = (bait = {}, pest = {}) => idsOf({ ...PEST, ...pest }, [{ ...PEST, ...pest }, { ...BAIT, ...bait }])[0] ?? null;

describe('baitVisitsFor', () => {
  test('finds the same stop’s open bait station visit', () => expect(found()).toBe('bait'));
  test.each([
    ['the gate off', { finishWithPestEnabled: false }],
    ['another customer', { customerId: 'c2' }],
    ['another technician', { technicianId: 't2' }],
    ['another day', { scheduledDate: '2026-12-25' }],
    ['another address', { propertyId: 'p2' }],
    ['a finished visit', { status: 'completed' }],
    ['a completion already waiting to send', { activeStagedHold: { id: 'h' } }],
    ['stations its own sheet cannot take', { stationFastCompleteEnabled: false }],
  ])('not with %s', (_, bait) => expect(found(bait)).toBeNull());
  test('not with nobody assigned to either', () => expect(found({ technicianId: null }, { technicianId: null })).toBeNull());
  test('two bait station visits at the stop: neither is guessed', () => {
    expect(idsOf(PEST, [BAIT, { ...BAIT, id: 'bait-2' }])).toEqual([]);
    expect(idsOf(PEST, [BAIT, { ...BAIT, id: 'bait-2' }, TERMITE])).toEqual(['termite']);
  });
  test('a termite visit alone, or beside the rodent one', () => {
    expect(idsOf(PEST, [TERMITE])).toEqual(['termite']);
    expect(idsOf(PEST, [TERMITE, BAIT])).toEqual(['bait', 'termite']);
    expect(idsOf(PEST, [{ ...TERMITE, finishWithPestEnabled: false }, BAIT])).toEqual(['bait']);
  });
  test('only from the pest visit', () => expect(idsOf(BAIT, [PEST, BAIT])).toEqual([]));
});

test('the sheet gets the bait station visit with its own form, stations and address check', () => {
  expect(alsoFinishFields(PEST, [PEST, BAIT], OPTIONS).alsoFinish).toMatchObject([{
    id: 'bait', serviceType: 'Rodent Bait Stations', reportFlow: true, typedFlow: true, typedType: 'rodent_bait_station', stationsFlow: true,
    routedCustomerId: 'c1', routedPropertyId: 'p1', routedScheduledDate: '2026-12-24', routedServiceKey: 'rodent_bait_quarterly',
  }]);
  expect(alsoFinishFields(PEST, [PEST], OPTIONS)).toEqual({});
});

test('with both kinds on the sheet, each card says which', () => {
  const titles = alsoFinishFields(PEST, [PEST, BAIT, TERMITE], OPTIONS).alsoFinish.map((visit) => [visit.typedType, visit.stationsTitle, visit.baitTitle]);
  expect(titles).toEqual([
    ['rodent_bait_station', 'Rodent bait stations', 'Rodent bait used'],
    ['termite_bait_station', 'Termite bait stations', 'Termite bait used'],
  ]);
});

test.each([
  [{ category: 'Rodenticide', name: 'Contrac Blox' }, true, false],
  [{ category: 'termite bait', name: 'Trelona ATBS' }, false, true],
  [{ category: 'termiticide', name: 'Advance Termite Bait Station' }, false, true],
  [{ category: 'termiticide', name: 'Termidor SC' }, false, false],
  [{ category: 'Insecticide', name: 'Advion Ant Bait' }, false, false],
  [null, false, false],
])('whose product %o is', (product, rodent, termite) => {
  expect([isStationProduct('rodent_bait_station', product), isStationProduct('termite_bait_station', product)]).toEqual([rodent, termite]);
});

test('stationObservations says what was flagged and how many were fine', () => {
  expect(stationObservations([{ number: 3, status: 'serviced' }], 5))
    .toEqual(['Rodent bait station 3: serviced', '4 other rodent bait stations checked and OK']);
  expect(stationObservations([], 1)).toEqual(['1 rodent bait station checked and OK']);
  expect(stationObservations(null, 5)).toEqual([]);
  expect(stationObservations([{ number: 3, status: 'activity' }], 2, false, 'termite')).toEqual(['Termite bait station 3: activity', '1 other termite bait station checked and OK']);
});

describe('splitBothBodies', () => {
  const body = { technicianNotes: 'Report.', products: [{ productId: 'taurus' }, { productId: 'contrac' }], sendCompletionSms: false, visitOutcome: 'completed' };
  const visit = { id: 'bait', canSkipCard: true, visitIdentity: null, baitIds: ['contrac'], noPesticide: {}, fields: {} };
  const alsoFinish = { hostId: 'pest', canSkipCard: true, visits: [visit] };
  const splitOne = (sent) => { const { own, baits: [bait] } = splitBothBodies(sent); return { own, bait }; };
  test('a sheet with one visit sends its body as it was', () => expect(splitBothBodies(body)).toEqual({ own: body, baits: [], forms: {} }));
  test('each visit gets its own product, and a text turned off is off for both', () => {
    const { own, bait } = splitOne({ ...body, alsoFinish });
    expect(own.products).toEqual([{ productId: 'taurus' }]);
    expect(own).not.toHaveProperty('alsoFinish');
    expect(bait).toMatchObject({ products: [{ productId: 'contrac' }], sendCompletionSms: false, finishedWith: 'pest', requestReview: false });
  });
  test('three visits: each product goes to its own, and both join the pest report', () => {
    const { own, baits } = splitBothBodies({
      ...body, products: [...body.products, { productId: 'trelona' }],
      alsoFinish: { ...alsoFinish, visits: [visit, { ...visit, id: 'termite', baitIds: ['trelona'] }] },
    });
    expect([own, ...baits].map((one) => one.products.map(({ productId }) => productId))).toEqual([['taurus'], ['contrac'], ['trelona']]);
    expect(baits.map((bait) => bait.finishedWith)).toEqual(['pest', 'pest']);
  });
  test('a re-service sends no pay link of its own, whatever the bait station visit does', () => {
    const { own, bait } = splitOne({ ...body, includePayLink: true, alsoFinish: { ...alsoFinish, hostPayLinkOff: true } });
    expect([own.includePayLink, bait.includePayLink]).toEqual([false, true]);
  });
  test.each([
    ['both cards', { own: true, bait: true }, ['check', 'check']],
    ['the pest visit alone', { own: true, bait: false }, ['check', undefined]],
    ['the bait station visit alone', { own: false, bait: true }, [undefined, 'check']],
  ])('payment by check skips the saved card on %s', (_, canSkipCard, expected) => {
    const { own, bait } = splitOne({ ...body, skipCardCharge: 'check', includePayLink: false, alsoFinish: { ...alsoFinish, canSkipCard: canSkipCard.own, visits: [{ ...visit, canSkipCard: canSkipCard.bait }] } });
    expect([own.skipCardCharge, bait.skipCardCharge]).toEqual(expected);
    expect(bait.includePayLink).toBe(false);
  });
});

describe('the same stop’s tree and shrub visit', () => {
  const TREE = { ...STOP, id: 'ts', serviceType: 'Tree & Shrub Program', completionProfile: { findingsType: 'tree_shrub' } };
  const LAWN = { ...STOP, id: 'lawn', serviceType: 'Every 6 Weeks Lawn Care Service', lawnFastCompleteEnabled: true, completionProfile: { serviceKey: 'lawn_care_recurring', category: 'lawn_care' } };
  test('goes to the sheet before the lawn, which comes last', () => {
    expect(alsoFinishFields(PEST, [PEST, LAWN, TREE, BAIT], OPTIONS).alsoFinish.map(({ id, typedType }) => [id, typedType])).toEqual([['bait', 'rodent_bait_station'], ['ts', 'tree_shrub'], ['lawn', 'lawn']]);
  });
  test('leads the stop’s lawn when there is no pest visit; with one, that sheet has both', () => {
    const beside = (...rows) => (lawnBesideTreeShrub(TREE, [TREE, LAWN, ...rows], OPTIONS).alsoFinish || []).map(({ id, typedType }) => [id, typedType]);
    expect(beside()).toEqual([['lawn', 'lawn']]);
    expect(beside(PEST)).toEqual([]);
    expect(beside({ ...LAWN, id: 'lawn-2' })).toEqual([]);
    expect(beside({ ...TREE, id: 'ts-2' })).toEqual([]);
  });
  test('two of them: neither is guessed', () => expect(formVisitsFor(PEST, [PEST, TREE, { ...TREE, id: 'ts-2' }], OPTIONS)).toEqual([]));
});

describe('the same stop’s lawn visit', () => {
  const LAWN = { ...STOP, id: 'lawn', serviceType: 'Every 6 Weeks Lawn Care Service', lawnFastCompleteEnabled: true, completionProfile: { serviceKey: 'lawn_care_recurring', category: 'lawn_care' } };
  const lawnOf = (lawn = {}, more = []) => formVisitsFor(PEST, [PEST, { ...LAWN, ...lawn }, ...more], OPTIONS)[0]?.visit.id ?? null;
  test('is found, and goes to the sheet after the bait stations', () => {
    expect(lawnOf()).toBe('lawn');
    expect(alsoFinishFields(PEST, [PEST, LAWN, BAIT], OPTIONS).alsoFinish.map(({ id, typedType }) => [id, typedType])).toEqual([['bait', 'rodent_bait_station'], ['lawn', 'lawn']]);
  });
  test.each([['another customer', { customerId: 'c2' }], ['another technician', { technicianId: 't2' }], ['another address', { propertyId: 'p2' }], ['a finished visit', { status: 'completed' }]])(
    'not %s', (_, lawn) => expect(lawnOf(lawn)).toBeNull(),
  );
  test('two lawn visits: neither is guessed', () => expect(lawnOf({}, [{ ...LAWN, id: 'lawn-2' }])).toBeNull());

  // One text choice covers the stop, and the customer is asked for a review and given a tip once.
  test('its completion follows the stop’s text, pay link and card choices', () => {
    const { own, baits, forms: { lawn } } = splitBothBodies({
      technicianNotes: 'Report.', products: [{ productId: 'taurus' }], sendCompletionSms: false, includePayLink: false, requestReview: true, skipCardCharge: 'check', customerInteraction: 'spoke_with_customer',
      alsoFinish: {
        hostId: 'pest', canSkipCard: false, visits: [],
        forms: { lawn: { canSkipCard: true, body: { customerInteraction: 'not_home_full_access', products: [{ productId: 'celsius' }], sendCompletionSms: true, includePayLink: true, requestReview: true, reviewTiming: 'auto', techTips: { ids: ['x'] } } } },
      },
    });
    expect(baits).toEqual([]);
    expect([own.requestReview, own.skipCardCharge, own.products]).toEqual([true, undefined, [{ productId: 'taurus' }]]);
    expect(lawn).toEqual({ customerInteraction: 'spoke_with_customer', products: [{ productId: 'celsius' }], sendCompletionSms: false, includePayLink: false, requestReview: false, skipCardCharge: 'check' });
  });
});

test.each([
  ['lawn', 'Fed the lawn and spot sprayed sedge.', true],
  ['lawn', 'Station 3 had light feeding.', false],
  ['lawn', 'Skipped the lawn, too wet.', false],
  ['lawn', 'Fertilized the palms.', false],
  ['tree_shrub', 'Fertilized the palms.', true],
  ['tree_shrub', 'Did the trees and shrubs.', true],
  ['tree_shrub', 'Ghost ants on the palm by the door.', false],
  ['tree_shrub', 'Skipped the trees and shrubs, too windy.', false],
  ['rodent_bait_station', 'Station 3 had light feeding.', true],
])('%s, from "%s": %s', (type, note, named) => expect(noteNamesVisit(type, note)).toBe(named));
