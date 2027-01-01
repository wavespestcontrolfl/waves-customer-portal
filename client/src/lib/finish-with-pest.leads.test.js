import { describe, expect, test } from 'vitest';
import { alsoFinishFields, visitsBeside } from './finish-with-pest';
import { fastCompleteSheetFor } from './dispatchCompletionRouting';

const OPTIONS = { stationSheetOn: true };
const STOP = { customerId: 'c1', technicianId: 't1', scheduledDate: '2027-01-04', propertyId: 'p1', status: 'confirmed' };
// The flags as the schedule sends them (admin-schedule.js): a typed visit has no `fastCompleteReportEnabled`; the categories are the catalog's seeds.
const typed = (id, serviceType, findingsType, profile) => ({
  ...STOP, id, serviceType, typedReportFlowEnabled: true, findingsSchema: { type: findingsType }, completionProfile: { findingsType, ...profile },
});
const lane = (id, serviceType, serviceKey) => ({
  ...STOP, id, serviceType, fastCompleteReportEnabled: true, laneVoiceFillEnabled: true, completionProfile: { serviceKey, category: 'specialty' },
});
const station = (id, serviceType, findingsType) => ({
  ...typed(id, serviceType, findingsType, { serviceKey: id, category: 'rodent' }), stationFastCompleteEnabled: true, finishWithPestEnabled: true,
});
const PEST = { ...STOP, id: 'pest', serviceType: 'Quarterly Pest Control', fastCompleteReportEnabled: true, completionProfile: { serviceKey: 'pest_general_quarterly', category: 'pest_control' } };
const ROACH = typed('roach', 'Cockroach Control', 'cockroach', { serviceKey: 'cockroach_control', category: 'pest_control' });
const FLEA = typed('flea', 'Flea Treatment', 'flea', { serviceKey: 'flea_tick', category: 'pest_control' });
const EXCLUSION = typed('exclusion', 'Rodent Exclusion', 'rodent_exclusion', { serviceKey: 'rodent_exclusion', category: 'rodent' });
const INSPECTION = typed('inspection', 'Rodent Inspection', 'rodent_inspection', { serviceKey: 'rodent_inspection', category: 'inspection' });
const BEE = lane('bee', 'Bee & Wasp Removal', 'bee_wasp_removal');
const BED_BUG = lane('bedbug', 'Bed Bug Treatment', 'bed_bug_treatment');
const BORA = { ...STOP, id: 'bora', serviceType: 'Bora-Care Treatment', fastCompleteReportEnabled: true, boraCareFastCompleteEnabled: true, completionProfile: { serviceKey: 'bora_care', category: 'termite' } };
const RODENT = station('rodent', 'Rodent Bait Stations', 'rodent_bait_station');
const TERMITE = station('termite', 'Termite Bait Stations', 'termite_bait_station');
const LAWN = { ...STOP, id: 'lawn', serviceType: 'Lawn Care', lawnFastCompleteEnabled: true, completionProfile: { serviceKey: 'lawn_care_recurring', category: 'lawn_care' } };
const TREE = { ...STOP, id: 'ts', serviceType: 'Tree & Shrub Program', completionProfile: { findingsType: 'tree_shrub' } };
const TRAPPING = { ...STOP, id: 'trapping', serviceType: 'Rodent Trapping', completionProfile: { serviceKey: 'rodent_trapping', findingsType: 'rodent_trapping' } };
const WDO = { ...STOP, id: 'wdo', serviceType: 'WDO Inspection', completionProfile: { serviceKey: 'wdo_inspection', category: 'inspection', projectBacked: true, requiresProject: true } };

// What Dispatch gives each visit's sheet: { the visit that leads: the visits on its other pages }.
const leadsOf = (...rows) => Object.fromEntries(rows.map((row) => {
  const beside = fastCompleteSheetFor(row, OPTIONS) === 'pest' ? alsoFinishFields : visitsBeside;
  return [row.id, (beside(row, rows, OPTIONS).alsoFinish || []).map(({ id }) => id)];
}).filter(([, others]) => others.length));

describe('a visit that opens the pest sheet leads a stop with no plain pest visit', () => {
  test.each([
    ['cockroach', ROACH, LAWN], ['flea', FLEA, LAWN], ['bee and wasp', BEE, LAWN], ['bed bug', BED_BUG, LAWN], ['Bora-Care', BORA, LAWN],
    ['rodent inspection', INSPECTION, TRAPPING], ['rodent exclusion', EXCLUSION, TRAPPING], ['rodent bait stations', RODENT, LAWN],
    ['rodent bait stations', RODENT, TRAPPING], ['termite bait stations', TERMITE, LAWN], ['cockroach', ROACH, TREE],
  ])('%s, wherever it is on the schedule', (_, lead, other) => {
    expect(leadsOf(lead, other)).toEqual({ [lead.id]: [other.id] });
    expect(leadsOf(other, lead)).toEqual({ [lead.id]: [other.id] });
  });
  test('the pages keep their order, the lawn last', () => expect(leadsOf(LAWN, TREE, ROACH, TRAPPING)).toEqual({ roach: ['trapping', 'ts', 'lawn'] }));
  test('alone at its stop, or beside another stop’s visit, it opens as it did', () => {
    expect(alsoFinishFields(ROACH, [ROACH], OPTIONS)).toEqual({});
    expect(leadsOf(ROACH, { ...LAWN, customerId: 'c2' })).toEqual({});
  });
});

describe('one visit leads, every other opens alone', () => {
  test('the plain pest visit comes first, also after another on the schedule', () => {
    expect(leadsOf(ROACH, LAWN, PEST)).toEqual({ pest: ['lawn'] });
    expect(leadsOf(ROACH, LAWN, RODENT, PEST)).toEqual({ pest: ['rodent', 'lawn'] });
  });
  test('of two that open the pest sheet, the first on the schedule', () => {
    expect(leadsOf(ROACH, FLEA, LAWN)).toEqual({ roach: ['lawn'] });
    expect(leadsOf(FLEA, LAWN, ROACH)).toEqual({ flea: ['lawn'] });
    expect(leadsOf(PEST, { ...PEST, id: 'pest-2' }, LAWN)).toEqual({ pest: ['lawn'] });
    expect(leadsOf(PEST, { ...PEST, id: 'pest-2' }, RODENT)).toEqual({ pest: ['rodent'] });
  });
  test('only a plain pest visit takes a bait station visit', () => expect(leadsOf(ROACH, RODENT, LAWN)).toEqual({ roach: ['lawn'] }));
  test('once the first is finished, the next leads what is left', () => expect(leadsOf({ ...ROACH, status: 'completed' }, FLEA, LAWN)).toEqual({ flea: ['lawn'] }));
  test('a visit with a signed form of its own neither leads nor is a page', () => {
    expect(leadsOf(WDO, LAWN)).toEqual({});
    expect(leadsOf(WDO, ROACH, LAWN)).toEqual({ roach: ['lawn'] });
  });
});
