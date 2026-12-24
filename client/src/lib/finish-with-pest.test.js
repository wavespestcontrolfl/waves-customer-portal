import { describe, expect, test } from 'vitest';
import { alsoFinishFields, baitVisitFor, isRodentBait, splitBothBodies, stationObservations } from './finish-with-pest';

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
const found = (bait = {}, pest = {}) => baitVisitFor({ ...PEST, ...pest }, [{ ...PEST, ...pest }, { ...BAIT, ...bait }], OPTIONS)?.id ?? null;

describe('baitVisitFor', () => {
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
    expect(baitVisitFor(PEST, [BAIT, { ...BAIT, id: 'bait-2' }], OPTIONS)).toBeNull();
  });
  test('only from the pest visit', () => expect(baitVisitFor(BAIT, [PEST, BAIT], OPTIONS)).toBeNull());
});

test('the sheet gets the bait station visit with its own form, stations and address check', () => {
  expect(alsoFinishFields(PEST, [PEST, BAIT], OPTIONS).alsoFinish).toMatchObject({
    id: 'bait', serviceType: 'Rodent Bait Stations', outcomeTitle: 'Bait station visit', reportFlow: true, typedFlow: true, typedType: 'rodent_bait_station', stationsFlow: true,
    routedCustomerId: 'c1', routedPropertyId: 'p1', routedScheduledDate: '2026-12-24', routedServiceKey: 'rodent_bait_quarterly',
  });
  expect(alsoFinishFields(PEST, [PEST], OPTIONS)).toEqual({});
});

test('rodent bait is told by its category', () => {
  expect(isRodentBait({ category: 'Rodenticide' })).toBe(true);
  expect(isRodentBait({ category: 'termite bait' })).toBe(false);
  expect(isRodentBait(null)).toBe(false);
});

test('stationObservations says what was flagged and how many were fine', () => {
  expect(stationObservations([{ number: 3, status: 'serviced' }], 5))
    .toEqual(['Rodent bait station 3: serviced', '4 other rodent bait stations checked and OK']);
  expect(stationObservations([], 1)).toEqual(['1 rodent bait station checked and OK']);
  expect(stationObservations(null, 5)).toEqual([]);
});

describe('splitBothBodies', () => {
  const body = { technicianNotes: 'Report.', products: [{ productId: 'taurus' }, { productId: 'contrac' }], sendCompletionSms: false, visitOutcome: 'completed' };
  const alsoFinish = { id: 'bait', hostId: 'pest', visitIdentity: null, baitIds: ['contrac'], noPesticide: {}, fields: {}, outcomeTextFields: {} };
  test('a sheet with one visit sends its body as it was', () => expect(splitBothBodies(body)).toEqual({ own: body, bait: null }));
  test('each visit gets its own product, and a text turned off is off for both', () => {
    const { own, bait } = splitBothBodies({ ...body, alsoFinish });
    expect(own.products).toEqual([{ productId: 'taurus' }]);
    expect(own).not.toHaveProperty('alsoFinish');
    expect(bait.body).toMatchObject({ products: [{ productId: 'contrac' }], sendCompletionSms: false, finishedWith: 'pest', requestReview: false });
  });
  test('a declined check does not join the pest report', () => {
    const { bait } = splitBothBodies({ ...body, alsoFinish: { ...alsoFinish, fields: { visitOutcome: 'customer_declined' } } });
    expect(bait.body.visitOutcome).toBe('customer_declined');
    expect(bait.body).not.toHaveProperty('finishedWith');
  });
});
