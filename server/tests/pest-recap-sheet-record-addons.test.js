// The lane the Fast Complete sheet reads for an area add-on visit: the add-on that IS the visit has one; a visit with
// another add-on attached has none (its product and area go on the full form), whatever the phone's schedule row said.
jest.mock('../models/db', () => jest.fn(() => ({ where: () => ({ first: async () => null }) })));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { sheetRecordFor } = require('../services/pest-recap');

const knex = () => {
  const chain = new Proxy({}, { get: (_t, key) => (key === 'then' ? (resolve) => resolve(undefined) : () => chain) });
  return chain;
};
const profile = { serviceKey: 'area_addon_fire_ant_yard', category: 'lawn_care', companions: [] };

describe('sheetRecordFor on an area add-on visit', () => {
  const saved = { report: process.env.GATE_FAST_COMPLETE_REPORT, lane: process.env.GATE_LANE_VOICE_FILL };
  beforeEach(() => { process.env.GATE_FAST_COMPLETE_REPORT = 'true'; process.env.GATE_LANE_VOICE_FILL = 'true'; });
  afterAll(() => {
    for (const [key, value] of [['GATE_FAST_COMPLETE_REPORT', saved.report], ['GATE_LANE_VOICE_FILL', saved.lane]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });

  test('the add-on that is the visit reads as its own lane', async () => {
    expect(await sheetRecordFor(profile, { id: 'v1', service_type: 'Fire Ant Yard Treatment', hasAreaAddOnRows: false }, knex)).toMatchObject({ lane: 'area_addon_fire_ant_yard' });
  });

  test('with another add-on attached there is no lane, so the sheet sends the tech to the full form', async () => {
    expect(await sheetRecordFor(profile, { id: 'v1', service_type: 'Fire Ant Yard Treatment', hasAreaAddOnRows: true }, knex)).toMatchObject({ lane: null, hasSheetRecord: false });
    expect(await sheetRecordFor({ serviceKey: 'bed_bug_treatment' }, { id: 'v2', hasAreaAddOnRows: true }, knex)).toMatchObject({ lane: null });
  });
});
