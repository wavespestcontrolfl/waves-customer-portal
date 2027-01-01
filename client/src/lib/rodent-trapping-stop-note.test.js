import { describe, expect, test } from 'vitest';
import { noteNamesVisit } from './finish-with-pest';
import { readTrappingStopNote } from './rodent-trapping-short-form';

const TRAPPING = 'rodent_trapping';
const BAIT = 'rodent_bait_station';
const TERMITE = 'termite_bait_station';

describe('a stop’s note names the trapping visit', () => {
  test.each([
    'Checked 6 traps.', 'Reset the snap traps in the attic.', 'Set 8 rat traps and will check them next week.', 'Trapped 2 rats.',
    'Set glue traps for roaches and checked the rat traps.', 'Ghost ants in the kitchen, checked the traps.', 'Set traps to be checked next week.', 'Checked the traps, will be back next week.',
    'Checked the traps we set last week.', 'Checked traps from last visit.', 'Checked last week’s traps.', 'Traps were empty and will be checked next week.', 'Skipped the back yard. Moved 2 traps.',
  ])('%s', (note) => expect(noteNamesVisit(TRAPPING, note)).toBe(true));

  test.each([
    'Set glue traps behind the fridge.', 'Put out roach traps.', 'Sticky traps in the garage.', 'Set traps for ants.', 'Mosquito traps by the pool.', 'Leak at the p-trap.',
    'Checked 4 rodent stations, light feeding on the Contrac.', 'Rats fed on station 3.', 'Trapped moisture in the wall.',
    'Skipped the traps, too hot up there.', 'Didn’t check the traps.', 'Did not set any traps.', 'Couldn\'t get to the traps.', 'Traps not checked.', 'No traps set.', 'No time for the traps.',
    'Recommend rat traps in the attic.', 'Will check the traps next week.', 'Customer has traps in the garage.',
    'Traps will be checked next week.', 'Traps were checked last week.', 'Checked the traps last week.', 'Last week checked the traps.', 'Next week, check the traps.', 'Traps need to be checked.',
    'Traps to be checked tomorrow.', 'Trapped 2 rats last week.', 'Going to set traps in the attic.', 'No access to the attic traps.', 'Follow up in one week to check traps.', 'Ran out of time for traps.', 'Customer declined traps.',
  ])('not: %s', (note) => expect(noteNamesVisit(TRAPPING, note)).toBe(false));
});

describe('a note about traps names no bait station visit', () => {
  test.each(['Reset 6 rat traps.', 'Caught 2 rats in the attic.', 'Glue traps for mice in the garage.'])('%s', (note) => {
    expect(noteNamesVisit(BAIT, note)).toBe(false);
    expect(noteNamesVisit(TERMITE, note)).toBe(false);
  });
  test.each(['Checked the rat traps and the bait stations.', 'Reset the traps, fresh Contrac in the boxes.', 'Reset 6 traps. Rats fed on 2 boxes.'])('both: %s', (note) => {
    expect(noteNamesVisit(BAIT, note)).toBe(true);
    expect(noteNamesVisit(TRAPPING, note)).toBe(true);
  });
});

test('the trapping record leaves out what the note says of the other visits', () => {
  const heard = readTrappingStopNote('Roach droppings in the kitchen. Found a wasp nest. Station 3 had activity. Recommend cutting the palms back. Roof rat droppings in the attic. Moved 2 traps. Recommend sealing the roof gap.');
  expect(heard).toMatchObject({
    rodents: ['Roof rat'], evidence: ['Droppings'], work: ['Traps moved'],
    found: ['Roof rat droppings in the attic.', 'Moved 2 traps.'], advice: ['Recommend sealing the roof gap.'],
  });
});

describe('one sentence about two visits gives the trapping report only its own part', () => {
  test.each([
    ['Roach droppings in the kitchen, set two rat traps in the attic.', { evidence: [], found: ['Set two rat traps in the attic.'] }],
    ['Sprayed the kitchen for ants and found rat droppings in the attic.', { evidence: ['Droppings'], found: ['Found rat droppings in the attic.'] }],
    ['No ants inside, found rat droppings in the attic.', { evidence: ['Droppings'], found: ['Found rat droppings in the attic.'] }],
    ['Rat droppings near the trees, sprayed for spiders.', { evidence: ['Droppings'], found: ['Rat droppings near the trees.'] }],
    ['Set two rat traps in the attic, recommend trimming the trees.', { advice: ['Recommend trimming the trees.'] }],
  ])('"%s"', (note, read) => expect(readTrappingStopNote(note)).toMatchObject(read));
});
