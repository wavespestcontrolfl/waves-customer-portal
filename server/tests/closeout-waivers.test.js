const { closeoutWaivers } = require('../services/closeout-waivers');

const STATION = { findingsType: 'termite_bait_station' };
const waivers = (over = {}) => closeoutWaivers({
  body: { stationRosterSeen: [] }, visitOutcome: 'inspection_only', completionProfile: STATION, issuedInvoiceCloseout: null, systemQuietCloseout: false, ...over,
});

describe('a bait station visit closed as an inspection only', () => {
  test('never mints, and still owes its findings form', () => {
    expect(waivers()).toEqual({ findingsWaived: false, formlessCloseout: false, neverMints: true });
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
