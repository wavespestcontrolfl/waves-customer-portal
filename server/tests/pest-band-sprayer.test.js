jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn() }));

const { pestBandForVisit, bandFromTest, bandMixRow, withPestBand, readTest } = require('../services/pest-band-sprayer');
const protocols = require('../config/protocols.json');

const test1 = (extra) => ({ equipment_system_id: 'sys-2', system_name: 'FlowZone #2', technician_id: null, gal_per_1000: '1.400', ...extra });
const dbWith = (rows) => () => ({ join: () => ({ where: () => ({ select: async () => rows }) }) });
const bandFor = (rows, visit = {}) => pestBandForVisit({ id: 'v1', technician_id: 'tech-1', ...visit }, dbWith(rows));
const crosscheckRow = protocols.pest.visits[0].mixRates.find((row) => row.product === 'LESCO Crosscheck Plus');

describe('the Crosscheck mix at a tested output', () => {
  test('never puts more than 1 fl oz on 1,000 sq ft, and never goes over the house mix', () => {
    for (let gal = 0.05; gal <= 10; gal += 0.013) {
      const { crosscheckPerGal } = bandFromTest(test1({ gal_per_1000: gal }));
      expect(crosscheckPerGal * gal).toBeLessThanOrEqual(1 + 1e-9);
      expect(crosscheckPerGal).toBeLessThanOrEqual(0.625);
    }
  });

  test('at 2.0 gal it drops to 2 fl oz per 4 gal and says why; at 1.6 the full mix still fits', () => {
    expect(bandFromTest(test1({ gal_per_1000: '2.000' }))).toEqual({
      status: 'tested', equipmentSystemId: 'sys-2', galPer1000: 2, crosscheckPerGal: 0.5, lowered: true,
      note: 'Crosscheck is mixed weaker: 2 fl oz per 4 gal, not 2.5. FlowZone #2 puts down 2 gal per 1,000 sq ft, and the label allows 1 fl oz there.',
    });
    expect(bandFromTest(test1({ gal_per_1000: '1.600' }))).toMatchObject({ crosscheckPerGal: 0.625, lowered: false });
  });
});

describe('which test a visit uses', () => {
  test('none on file: the 1.5 gal target at the house mix, marked not tested', async () => {
    expect(await bandFor([])).toMatchObject({ status: 'target', galPer1000: 1.5, crosscheckPerGal: 0.625, lowered: false, note: expect.stringMatching(/target.*has not been tested/) });
  });

  test("the technician's own before everyone's, and never another technician's", async () => {
    const everyone = test1({ gal_per_1000: '2.000' });
    const own = test1({ technician_id: 'tech-1', gal_per_1000: '1.400' });
    const other = test1({ technician_id: 'tech-9', gal_per_1000: '3.000' });
    expect((await bandFor([everyone, own, other])).galPer1000).toBe(1.4);
    expect((await bandFor([everyone, other])).galPer1000).toBe(2);
    expect((await bandFor([other])).status).toBe('target');
  });

  test("the visit's assigned sprayer first; of its nozzles and pressures, the highest output", async () => {
    const rows = [test1({ equipment_system_id: 'sys-3', gal_per_1000: '2.500' }), test1({ gal_per_1000: '1.200' }), test1({ gal_per_1000: '1.900' })];
    expect((await bandFor(rows, { assigned_equipment_system_id: 'sys-2' })).galPer1000).toBe(1.9);
    expect((await bandFor(rows)).galPer1000).toBe(2.5);
  });

  test('a failed read says so', async () => {
    expect(await pestBandForVisit({ id: 'v1' }, () => { throw new Error('down'); })).toMatchObject({ status: 'unread', note: expect.stringMatching(/could not be read/) });
  });
});

describe('the visit card and the close-out', () => {
  const band = bandFromTest(test1({ gal_per_1000: '2.000' }));

  test("the general pest Crosscheck row takes the tested mix and drops the sprayer's general warning", () => {
    const row = bandMixRow({ ...crosscheckRow, calibrationWarnings: ['old'] }, band);
    expect(row).toMatchObject({ perGallon: { amount: 0.5, unit: 'fl oz' }, sprayVolume: '2 gal per 1,000 sq ft (tested)', note: expect.stringMatching(/mixed weaker/) });
    expect(row.calibrationWarnings).toBeUndefined();
    expect(crosscheckRow.perGallon.amount).toBe(0.625);
  });

  test('other products, Crosscheck at another job\'s rate, and an untested sprayer are unchanged', () => {
    const tick = { ...crosscheckRow, perGallon: { amount: 1, unit: 'fl oz' } };
    const navigator = protocols.pest.visits[0].mixRates.find((row) => row.product === 'Navigator SC');
    expect(bandMixRow(tick, band)).toBe(tick);
    expect(bandMixRow(navigator, band)).toBe(navigator);
    expect(bandMixRow(crosscheckRow, { status: 'target' })).toBe(crosscheckRow);
    expect(bandMixRow(crosscheckRow, undefined)).toBe(crosscheckRow);
    expect(bandMixRow(crosscheckRow, { status: 'unread', note: 'why' })).toEqual({ ...crosscheckRow, note: 'why' });
  });

  test('the close-out gets the band only when its card sprays Crosscheck there', async () => {
    const at = (programKey, visit) => withPestBand({ programKey, matchedVisit: { visit } }, { id: 'v1' }, dbWith([test1({ gal_per_1000: '2.000' })]));
    expect(await at('pest', 1)).toMatchObject({ pestBand: { crosscheckPerGal: 0.5 } });
    expect(await at('cockroach', 2)).toMatchObject({ pestBand: { crosscheckPerGal: 0.5 } });
    // Ticks mix it at their own 1 fl oz per gallon; a visit with no card, or another program, has no band.
    for (const other of [['pest', 4], ['pest', null], ['lawn', 1], [null, null]]) expect(await at(...other)).not.toHaveProperty('pestBand');
  });
});

describe('recording a test', () => {
  const body = { test_area_sqft: '1000', captured_gallons: '1.5', nozzle_name: ' Yellow fan ', pressure_setting: '3', technician_id: '' };

  test('works out the gallons per 1,000 sq ft and keeps the setup it was tested with', () => {
    expect(readTest(body)).toEqual({
      errors: [],
      key: { application_method: 'pest_band', nozzle_name: 'Yellow fan', pressure_setting: '3', technician_id: null },
      values: { test_area_sqft: 1000, captured_gallons: 1.5, gal_per_1000: 1.5, notes: null },
    });
  });

  test('names what is missing or out of range', () => {
    expect(readTest({}).errors).toHaveLength(4);
    expect(readTest({ ...body, captured_gallons: '50' }).errors).toEqual(['The result must be 0.05 to 10 gal per 1,000 sq ft']);
  });
});
