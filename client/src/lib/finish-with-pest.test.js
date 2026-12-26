import { describe, expect, test } from 'vitest';
import { alsoFinishFields, baitVisitsFor, isStationProduct, splitBothBodies, stationObservations } from './finish-with-pest';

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
    id: 'bait', serviceType: 'Rodent Bait Stations', outcomeTitle: 'Bait station visit', reportFlow: true, typedFlow: true, typedType: 'rodent_bait_station', stationsFlow: true,
    routedCustomerId: 'c1', routedPropertyId: 'p1', routedScheduledDate: '2026-12-24', routedServiceKey: 'rodent_bait_quarterly',
  }]);
  expect(alsoFinishFields(PEST, [PEST], OPTIONS)).toEqual({});
});

test('with both kinds on the sheet, each card says which', () => {
  const titles = alsoFinishFields(PEST, [PEST, BAIT, TERMITE], OPTIONS).alsoFinish.map((visit) => [visit.typedType, visit.outcomeTitle, visit.stationsTitle, visit.baitTitle]);
  expect(titles).toEqual([
    ['rodent_bait_station', 'Rodent bait station visit', 'Rodent bait stations', 'Rodent bait used'],
    ['termite_bait_station', 'Termite bait station visit', 'Termite bait stations', 'Termite bait used'],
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
  const visit = { id: 'bait', canSkipCard: true, visitIdentity: null, baitIds: ['contrac'], noPesticide: {}, fields: {}, outcomeTextFields: {} };
  const alsoFinish = { hostId: 'pest', canSkipCard: true, visits: [visit] };
  const splitOne = (sent) => { const { own, baits: [bait] } = splitBothBodies(sent); return { own, bait }; };
  test('a sheet with one visit sends its body as it was', () => expect(splitBothBodies(body)).toEqual({ own: body, baits: [] }));
  test('each visit gets its own product, and a text turned off is off for both', () => {
    const { own, bait } = splitOne({ ...body, alsoFinish });
    expect(own.products).toEqual([{ productId: 'taurus' }]);
    expect(own).not.toHaveProperty('alsoFinish');
    expect(bait).toMatchObject({ products: [{ productId: 'contrac' }], sendCompletionSms: false, finishedWith: 'pest', requestReview: false });
  });
  test('three visits: each product goes to its own, and one declined leaves the other joined', () => {
    const { own, baits } = splitBothBodies({
      ...body, products: [...body.products, { productId: 'trelona' }],
      alsoFinish: { ...alsoFinish, visits: [visit, { ...visit, id: 'termite', baitIds: ['trelona'], fields: { visitOutcome: 'customer_declined' } }] },
    });
    expect([own, ...baits].map((one) => one.products.map(({ productId }) => productId))).toEqual([['taurus'], ['contrac'], ['trelona']]);
    expect(baits.map((bait) => bait.finishedWith)).toEqual(['pest', undefined]);
  });
  test('a re-service sends no pay link of its own, whatever the bait station visit does', () => {
    const { own, bait } = splitOne({ ...body, includePayLink: true, alsoFinish: { ...alsoFinish, hostPayLinkOff: true } });
    expect([own.includePayLink, bait.includePayLink]).toEqual([false, true]);
  });
  test('a declined check does not join the pest report', () => {
    const { bait } = splitOne({ ...body, alsoFinish: { ...alsoFinish, visits: [{ ...visit, fields: { visitOutcome: 'customer_declined' } }] } });
    expect(bait.visitOutcome).toBe('customer_declined');
    expect(bait).not.toHaveProperty('finishedWith');
  });
  test.each([
    ['both cards', { own: true, bait: true }, {}, ['check', 'check']],
    ['the pest visit alone', { own: true, bait: false }, {}, ['check', undefined]],
    ['the bait station visit alone', { own: false, bait: true }, {}, [undefined, 'check']],
    ['no declined check', { own: true, bait: true }, { visitOutcome: 'customer_declined' }, ['check', undefined]],
  ])('payment by check skips the saved card on %s', (_, canSkipCard, fields, expected) => {
    const { own, bait } = splitOne({ ...body, skipCardCharge: 'check', includePayLink: false, alsoFinish: { ...alsoFinish, canSkipCard: canSkipCard.own, visits: [{ ...visit, canSkipCard: canSkipCard.bait, fields }] } });
    expect([own.skipCardCharge, bait.skipCardCharge]).toEqual(expected);
    expect(bait.includePayLink).toBe(false);
  });
});
