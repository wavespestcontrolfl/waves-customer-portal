// What a visit booked on the bed bug heat row gets: its own prep guide and card, and everything else as the bed bug row does.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const protocols = require('../config/protocols.json');
const { followupVisitMatch, matchServiceProtocol } = require('../services/protocol-matcher');
const { isLaterPackageVisit } = require('../services/protocol-package-stage');
const { soldBedBugHeatKey } = require('../utils/bed-bug-heat-service');

const CHEMICAL = { serviceKey: 'bed_bug_treatment', name: 'Bed Bug Treatment Service' };
const HEAT = { serviceKey: 'bed_bug_heat_treatment', name: 'Bed Bug Heat Treatment Service' };
const card = ({ serviceKey, name }, isFollowup = false) => followupVisitMatch(matchServiceProtocol(protocols, name, { serviceKey }), isFollowup).reason;

describe('soldBedBugHeatKey', () => {
  test.each([
    [{ service: 'bed_bug', method: 'HEAT', name: 'Renamed' }],
    [{ service: 'bed_bug', method: 'HYBRID' }],
    [{ service: 'bed_bug', name: 'Bed Bug Heat Treatment — 1 room(s) — INHOUSE' }],
    [{ service: 'bed_bug', name: 'Bed Bug Hybrid Heat + Residual Program — 2 room(s)' }],
    [{ service: 'bed_bug_heat', name: 'Bed Bug (Heat)' }],
    [{ name: 'Bed Bug Heat' }],
    [{ service: 'bed_bug', name: 'Renamed', catalogServiceKey: 'bed_bug_heat_treatment' }],
  ])('heat or hybrid: %j', (line) => expect(soldBedBugHeatKey(line)).toBe('bed_bug_heat_treatment'));

  test.each([
    [{ service: 'bed_bug', method: 'CHEMICAL', name: 'Bed Bug Chemical/IPM Program' }],
    [{ service: 'bed_bug_chemical', name: 'Bed Bug (Chemical)' }],
    [{ service: 'bed_bug', name: 'Bed Bug Service' }],
    [{ service: 'powderpost_beetle', name: 'Heat treatment' }],
    [{ name: 'Heat treatment' }],
    [null],
  ])('not heat, or not said: %j', (line) => expect(soldBedBugHeatKey(line)).toBeNull());
});

test('the engine marks heat and hybrid lines and leaves a chemical line as it was', () => {
  const { priceBedBug } = require('../services/pricing-engine/service-pricing');
  expect(['HEAT', 'HYBRID'].map((method) => priceBedBug(1, method).catalogServiceKey)).toEqual([HEAT.serviceKey, HEAT.serviceKey]);
  expect(priceBedBug(1, 'CHEMICAL')).not.toHaveProperty('catalogServiceKey');
});

test('a heat visit takes the heat prep guide, a chemical visit the chemical one', async () => {
  const tagger = require('../services/appointment-tagger');
  const prep = jest.spyOn(tagger, 'triggerPestPrep').mockResolvedValue();
  const guide = async (serviceType) => {
    prep.mockClear();
    const { tag } = tagger.classifyAppointmentType(serviceType);
    await tagger.sendPrepFor({ service_type: serviceType }, tag);
    return prep.mock.calls.map(([, pestType]) => pestType);
  };
  expect(await guide(HEAT.name)).toEqual(['bed_bug_heat']);
  expect(await guide(CHEMICAL.name)).toEqual(['bed_bug']);
});

test('visit 1 of a heat job shows the heat card, even renamed; visit 2 shows the follow-up card, as for chemical', () => {
  expect(card(HEAT)).toBe('bed_bug_heat_scope_review');
  expect(card({ ...HEAT, name: 'Office name' })).toBe('bed_bug_heat_scope_review');
  expect(card(CHEMICAL)).toBe('bed_bug_treatment');
  expect([card(HEAT, true), card(CHEMICAL, true)]).toEqual(['bed_bug_followup', 'bed_bug_followup']);
});

test.each([[HEAT], [CHEMICAL]])('the later visit of a booked series is a later package visit: %j', async ({ serviceKey, name }) => {
  const row = (id, day) => ({ id, status: 'confirmed', scheduled_date: day, service_type: name, recurring_ongoing: false, service_key_snapshot: serviceKey });
  const query = { leftJoin: () => query, where: () => query, select: async () => [row('a', '2027-03-01'), row('b', '2027-03-15')] };
  const later = (id, parent) => isLaterPackageVisit(() => query, { id, recurring_parent_id: parent, recurring_ongoing: false }, { protocols });
  expect([await later('a', null), await later('b', 'a')]).toEqual([false, true]);
});

test('every rule keyed to the bed bug row reads the heat row the same way', () => {
  const read = (serviceKey) => {
    const { resolveTraceEligibility } = require('../services/service-report/trace-eligibility');
    const { tipsForVisit } = require('../services/service-report/tip-library');
    const { specialtyServiceKey } = require('../../shared/specialty-service-closeouts');
    return {
      twoTreatments: require('../services/package-followup-booking').isPackageFollowUpServiceKey(serviceKey),
      trace: resolveTraceEligibility({ serviceKey }),
      tips: tipsForVisit({ serviceLine: 'pest', serviceKey, date: new Date('2027-03-01T17:00:00Z') }),
      closeout: specialtyServiceKey({ serviceKey }),
    };
  };
  expect(read(HEAT.serviceKey)).toEqual(read(CHEMICAL.serviceKey));
  expect(read(HEAT.serviceKey).twoTreatments).toBe(true);
});
