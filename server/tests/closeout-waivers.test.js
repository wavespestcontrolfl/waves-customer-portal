const { closeoutWaivers, reportWords } = require('../services/closeout-waivers');

const STATION = { findingsType: 'termite_bait_station' };
const waivers = (over = {}) => closeoutWaivers({
  body: { stationRosterSeen: [] }, visitOutcome: 'inspection_only', completionProfile: STATION, issuedInvoiceCloseout: null, systemQuietCloseout: false, ...over,
});

describe('a bait station visit closed as an inspection only', () => {
  test('never mints, and still owes its findings form', () => {
    expect(waivers()).toEqual({ bannedReportWords: expect.any(Function), unsentReport: {}, deliveryMode: undefined, findingsWaived: false, formOwed: 'termite_bait_station', formlessCloseout: false, neverMints: true });
    expect(waivers({ completionProfile: { findingsType: 'rodent_bait_station' } }).neverMints).toBe(true);
  });

  test('the full form (no sheet marker) and a visit with a companion form are the same', () => {
    expect(waivers({ body: {} }).neverMints).toBe(true);
    expect(waivers({ body: {}, completionProfile: { ...STATION, companions: [{ type: 'pest_inspection' }] } }).neverMints).toBe(true);
  });

  test.each([
    ['a completed visit', { visitOutcome: 'completed' }],
    ['a visit that is not a bait station visit', { completionProfile: { findingsType: 'pest_inspection' } }],
    ['a trap check', { completionProfile: { findingsType: 'rodent_trapping' } }],
    ['a visit with no profile', { completionProfile: null }],
  ])('%s bills as before', (_name, over) => {
    expect(waivers(over).neverMints).toBe(false);
  });
});

describe('what a visit report says after No treatment needed', () => {
  const words = (body, over = {}) => reportWords({ body: { noTreatmentNeeded: true, ...body }, visitOutcome: 'inspection_only', serviceType: 'Lawn Care', ...over });

  test('the words the tech wrote, and its email goes as usual', () => {
    expect(words({ customerRecap: 'Your lawn needs plugs first.' })).toEqual({ customerWords: 'Your lawn needs plugs first.', unsentReport: {} });
  });

  test.each([['nothing', undefined], ['only spaces', '  ']])('with %s written: one fixed sentence, and no report email', (_name, customerRecap) => {
    expect(words({ customerRecap })).toMatchObject({ customerWords: 'We inspected your lawn today and did not apply a treatment.', unsentReport: { serviceReportV1EmailStatus: 'skipped' } });
    expect(words({ customerRecap }, { serviceType: 'Quarterly Pest Control' }).customerWords).toBe('We inspected your property today and did not apply a treatment.');
  });

  test('every other closeout keeps its own recap and email', () => {
    expect(words({}, { visitOutcome: 'completed' })).toEqual({ customerWords: undefined, unsentReport: {} });
    expect(words({ noTreatmentNeeded: undefined })).toEqual({ customerWords: undefined, unsentReport: {} });
  });
});

describe('an old visit closed with its details not recorded', () => {
  const PROFILE = { findingsType: 'rodent_trapping', deliveryMode: 'auto_send' };
  const old = (over = {}) => closeoutWaivers({ body: { detailsNotRecorded: true }, visitOutcome: 'completed', completionProfile: PROFILE, isBackfill: true, ...over });

  test('owes no form, sends no report, keeps the marker, and still bills', () => {
    expect(old()).toMatchObject({ findingsWaived: true, formOwed: null, formlessCloseout: true, deliveryMode: 'disabled', unsentReport: { detailsNotRecorded: true }, neverMints: false });
  });

  test.each([
    ['a visit that is not backdated', { isBackfill: false }],
    ['an inspection only', { visitOutcome: 'inspection_only' }],
    ['a declined visit', { visitOutcome: 'customer_declined' }],
    ['a flag that is not exactly true', { body: { detailsNotRecorded: 'true' } }],
    ['a backdated closeout without the flag', { body: {} }],
  ])('%s still owes its form and keeps its report', (_name, over) => {
    expect(old(over)).toMatchObject({ findingsWaived: false, formOwed: 'rodent_trapping', formlessCloseout: false, deliveryMode: 'auto_send', unsentReport: {} });
  });
});
