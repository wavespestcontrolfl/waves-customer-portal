// One application-method normalizer for /complete, the reports, voice fill and the client forms.
// The client copy once lacked Bora-Care's methods and saved a wood injection as a palm trunk injection.
const { APPLICATION_METHODS, normalizeApplicationMethod } = require('../../shared/application-method.cjs');
const { inferServiceReportApplicationMethod } = require('../services/complete-scheduled-service');

const METHODS = [
  'perimeter_spray', 'broadcast_spray', 'spot_treatment', 'granular_broadcast', 'soil_drench', 'bait_placement', 'station_check',
  'fog_ulv', 'foliar_spray', 'trunk_injection', 'pin_stream', 'wood_spray', 'brush_roller', 'wood_injection', 'foam',
];

test('the known methods are these fifteen', () => {
  expect([...APPLICATION_METHODS].sort()).toEqual([...METHODS].sort());
});

test.each(METHODS)('%s is stored as itself, from its key or its label, by /complete too', (method) => {
  const label = method.charAt(0).toUpperCase() + method.slice(1).replace(/_/g, ' ');
  expect(normalizeApplicationMethod(method)).toBe(method);
  expect(normalizeApplicationMethod(label)).toBe(method);
  expect(inferServiceReportApplicationMethod({}, { applicationMethod: label }, 'termite')).toBe(method);
});

test.each([
  ['Trunk Injection', 'trunk_injection'], ['Root injection', 'trunk_injection'], ['Foliar', 'foliar_spray'], ['Pin-stream', 'pin_stream'],
  ['Granular', 'granular_broadcast'], ['Bait gel', 'bait_placement'], ['Glue board', 'bait_placement'], ['Station', 'station_check'],
  ['ULV', 'fog_ulv'], ['Spot spray', 'spot_treatment'], ['Broadcast', 'broadcast_spray'], ['perimeter band', 'perimeter_spray'],
  ['Granular bait', 'granular_broadcast'], ['  Hand -- wipe ', 'hand_wipe'], ['', ''], ['  ', ''], [null, ''], [undefined, ''],
])('%p reads as %p', (value, expected) => {
  expect(normalizeApplicationMethod(value)).toBe(expected);
});
