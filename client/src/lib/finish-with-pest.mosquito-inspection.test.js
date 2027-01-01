// Which notes finish a stop's mosquito visit or termite inspection: work said to be done today, never a sighting or a plan.
import { describe, expect, test } from 'vitest';
import { noteNamesVisit } from './finish-with-pest';
import { readMosquitoStopNote } from './mosquito-short-form';
import { readInspectionNote, readStopInspectionNote } from './termite-short-form';

describe('the mosquito visit', () => {
  test.each([
    'Sprayed for mosquitoes.', 'Sprayed the shrubs and under the deck for mosquitos', 'Treated the yard for fleas and mosquitoes.',
    'Did pest, lawn and mosquito.', 'Did pest control and mosquitoes today.', 'Did the mosquito spray.', 'Mosquito treatment in the back yard.',
    'Mosquito and lawn done.', 'Put two dunks in the pond.', '2 dunks in the bird bath', 'Used larvicide in the drain.',
    'Mosquitoes were bad in the back yard, sprayed for mosquitoes.', 'No ants inside. Customer wasn’t home, fogged the hedges for mosquitoes.',
    'Sprayed for mosquitoes, will be back next month.', 'Sprayed for mosquitoes but not the front yard.', 'Mosquitoes were bad. Mosquito barrier done.',
  ])('is named by "%s"', (note) => expect(noteNamesVisit('mosquito', note)).toBe(true));
  test.each([
    'Mosquitoes were bad in the back yard.', 'Lots of mosquitoes by the pool.', 'Customer asked about mosquitoes.', 'Sprayed for ants, mosquitoes were bad out back.',
    'Sprayed for ants and mosquitoes were bad.', 'Did pest, mosquitoes bad out back.', 'Recommend a mosquito treatment.', 'Needs lawn and mosquito service.', 'Mosquito service is due next week.',
    'Did not do the mosquito treatment.', 'Didn’t spray for mosquitoes, too windy.', 'No mosquito treatment today.', 'Skipped the mosquito spray.', 'Mosquito spray was not done.',
    'Mosquito treatment last month helped.', 'Neighbor sprayed for mosquitoes.', 'Customer has dunks in the pond.', 'Did everything but the mosquito treatment.', 'Sprayed the eaves for spiders.',
    'Sprayed for ants, saw mosquitoes.', 'Customer wants us to come back for mosquito service.', 'Could not get to the mosquito visit.', 'Sprayed for mosquitoes last week.',
  ])('is not by "%s"', (note) => expect(noteNamesVisit('mosquito', note)).toBe(false));
});

describe('the termite inspection', () => {
  test.each([
    'Did the termite inspection.', 'Termite inspection, no activity.', 'Annual termite inspection done. Checked everywhere.', 'Inspected for termites.',
    'Inspected the garage and the attic for live termites.', 'Customer wasn’t home, did the termite inspection outside.', 'Did pest and termite inspection.',
  ])('is named by "%s"', (note) => {
    expect(noteNamesVisit('termite_inspection', note)).toBe(true);
    // Nor does it finish the same stop's bait stations.
    expect(noteNamesVisit('termite_bait_station', note)).toBe(false);
  });
  test.each([
    'Termite stations all clear.', 'Inspected the termite stations for termites.', 'Termite inspection of the bait stations, all intact.', 'Checked Trelona, termite inspection good.',
    'Recommend a termite inspection.', 'Customer asked about a termite inspection.', 'Did not do the termite inspection.', 'No termite inspection today.', 'Termite inspection is due next month.',
    'Termite inspection wasn’t done.', 'Needs a termite inspection.', 'No termites.', 'Saw termite damage by the door.', 'Inspected the kitchen for roaches.', 'Skipped the termite inspection.',
    'Termite inspection last year was clear.', 'Customer wants a pest and termite inspection.',
  ])('is not by "%s"', (note) => expect(noteNamesVisit('termite_inspection', note)).toBe(false));
  test('a bait station note still names the bait stations', () => {
    expect(noteNamesVisit('termite_bait_station', 'Termite inspection of the bait stations, all intact.')).toBe(true);
    expect(noteNamesVisit('termite_bait_station', 'Did the termite inspection. Checked the termite stations.')).toBe(true);
  });
});

test('a long note with no full stops is read at once', () => {
  const note = 'sprayed the shrubs and the fence and then for ants, spiders, ants and '.repeat(60);
  const started = performance.now();
  noteNamesVisit('mosquito', note);
  noteNamesVisit('termite_inspection', note);
  expect(performance.now() - started).toBeLessThan(200);
});

test.each([
  ['termite_inspection', 'Termite inspection will be done next week.'], ['termite_inspection', 'Termite inspection to be scheduled.'],
  ['mosquito', 'Mosquito treatment will be done next week.'], ['mosquito', 'Mosquito service to be scheduled.'], ['mosquito', 'Dunks will go in next visit.'],
  ...['rescheduled', 'postponed', 'cancelled', 'couldn\u2019t be done', 'for next week'].map((off) => ['termite_inspection', `Termite inspection ${off}.`]),
  ['mosquito', 'Mosquito treatment rescheduled due to rain.'], ['mosquito', 'Too windy for mosquito treatment.'], ['tree_shrub', 'Tree and shrub treatment rescheduled.'],
  ['tree_shrub', 'Recommend fertilizing the palms.'], ['tree_shrub', 'Trees and shrubs will be fed next week.'], ['tree_shrub', 'Customer asked about trees and shrubs.'],
])('work still to come does not finish the %s visit: "%s"', (type, note) => expect(noteNamesVisit(type, note)).toBe(false));

describe('a mosquito record takes no place treated for another visit', () => {
  test.each([
    ['Sprayed the lanai for ants. Sprayed the fence line for mosquitoes.', ['Fence lines']],
    // One sentence can be about two visits.
    ['Sprayed the lanai for ants, and sprayed the fence line for mosquitoes.', ['Fence lines']],
    ['Sprayed the fence line for mosquitoes and treated the lanai for spiders.', ['Fence lines']],
    ['Treated the shrubs for whiteflies, sprayed the patio for mosquitoes.', ['Patio / outdoor furniture areas']],
    ['Sprayed the lanai for ants, sprayed the shrubs, fence line and back yard for mosquitoes.', ['Shrubs & ornamentals', 'Fence lines']],
    ['Sprayed the shrubs, the fence, and treated the lanai for ants and mosquitoes.', ['Shrubs & ornamentals', 'Fence lines', 'Lanai exterior']],
    ['Treated the patio for fleas and mosquitoes.', ['Patio / outdoor furniture areas']],
    ['No ants inside, fogged the fence line for mosquitoes.', ['Fence lines']],
    // Whose the patio is cannot be told, so it stays out.
    ['Sprayed the lanai for ants, sprayed the patio, sprayed the fence line for mosquitoes.', ['Fence lines']],
    ['Next week spray for ants and treated the fence line for mosquitoes.', ['Fence lines']],
  ])('"%s"', (note, zones) => expect(readMosquitoStopNote(note).zones).toEqual(zones));
  test('water dumped between two visits\u2019 work still counts', () => {
    expect(readMosquitoStopNote('Sprayed the fence line for mosquitoes, dumped two buckets of water, and sprayed the lanai for ants.'))
      .toMatchObject({ zones: ['Fence lines'], sources: ['Buckets'], water: 'dumped' });
  });
});

describe('a termite inspection reads only its own part of a stop\u2019s note', () => {
  const NONE = { result: 'No activity', notChecked: 'None' };
  test.each([
    ['Old damage from rats in the attic. Completed termite inspection. No termites. Checked everywhere.', NONE],
    ['Checked the rodent stations. No activity. Checked everywhere.', { result: '', notChecked: '' }],
    ['Sprayed for ants. Did the termite inspection. No activity. Checked everywhere.', NONE],
    ['No rats, no termites. Checked everywhere.', NONE],
    ['Termite inspection, no termites. Roach droppings in the kitchen. Checked everywhere.', { result: 'No activity', notChecked: '' }],
    // A sign of termites, or a part not checked, is kept whatever came before it.
    ['Sprayed for ants. Old damage in the garage. Checked everywhere for termites.', { result: 'Old / inactive damage', notChecked: 'None' }],
    ['Sprayed for ants. Couldn\u2019t check the attic, no access. No termites.', { result: 'No activity', notChecked: 'Couldn\u2019t check the attic, no access.' }],
    ['No termites. Couldn\u2019t check the north wall, blocked by hedges.', { notChecked: 'Couldn\u2019t check the north wall, blocked by hedges.' }],
    ['Ants in the kitchen and live termites in the garage.', { result: 'Active infestation', found: ['Live termites in the garage.'] }],
    ['Live termites in the garage, ants in the kitchen.', { result: 'Active infestation', found: ['Live termites in the garage.'] }],
    ['Termites in station 3.', { result: '' }],
    ['Live termites in the tree stump. No termites in the house. Checked everywhere.', { result: 'Active infestation' }],
    // No clean result where a sign was seen, or where the words may be about another visit.
    ['Found frass on the windowsill and ants in the kitchen. No live termites.', { result: '' }],
    ['Swarmers in the lanai light, sprayed for ants. No live termites.', { result: '' }],
    ['Mud tubes on the garage wall next to the rat trap. No live termites.', { result: '' }],
    ['Checked the rodent stations, no activity, and did the termite inspection.', { result: '' }],
    ['Quarterly pest and termite inspection. Treated exterior perimeter, swept eaves. No activity.', { result: '' }],
    ['Sprayed the perimeter. No activity inside. Checked everywhere.', { result: '', notChecked: '' }],
    ['No activity.', { result: '' }],
    ['Couldn\u2019t check behind the shed, fire ants. No termites. Checked everywhere else.', { notChecked: 'Couldn\u2019t check behind the shed, fire ants.' }],
    ['Couldn\u2019t check the attic for rats. No termites.', { notChecked: 'Couldn\u2019t check the attic for rats.' }],
    ['Couldn\u2019t get to rodent station 3. No termites. Checked everywhere.', NONE],
    ['Checked everywhere. No termites.', NONE],
  ])('"%s"', (note, read) => expect(readStopInspectionNote(note)).toMatchObject(read));
});

test('a sign "next to" something is today\u2019s, on the visit\u2019s own sheet too', () => {
  expect(readInspectionNote('Mud tubes next to the water heater. No live termites.').result).toBe('');
});
