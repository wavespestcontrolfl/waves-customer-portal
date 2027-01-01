// What a stop's shared note says of its termite treatment: whether it was done, and what goes on its record.
import { describe, expect, test } from 'vitest';
import { noteNamesVisit } from './finish-with-pest';
import { readStopTermiteNote } from './termite-short-form';

const named = (type) => (note) => noteNamesVisit(type, note);

describe('the note names the termite treatment', () => {
  test.each([
    'Trenched around the whole house.', 'Trenched and rodded the foundation for subterranean termites.', 'Foamed the wall void for drywood termites.',
    'Drilled the slab and injected for termites.', 'Sprayed for ants outside and foamed the garage wall for termites.', 'Did the termite treatment.',
    'Termite trenching complete.', 'Trenched the house for termites and will return next month.', 'Trenched the back, checked the rodent stations.',
  ])('"%s"', (note) => expect(named('termite_treatment')(note)).toBe(true));

  test.each([
    // The pest visit's own work.
    'Foamed the wall void for ants.', 'Foamed the wall void.', 'Drilled the block wall and dusted for roaches.', 'Spot treated the kitchen.',
    'Foamed the wall void for ants and termites.', 'Foamed the wall void for ants, no termites.', 'Foamed the wall void and saw termites.', 'Treated for termites.',
    // The stations'.
    'Termites in station 3.', 'Station 2 had termites, added Trelona.', 'Drilled for a new termite station.', 'Trenched in termite station 4.',
    // Seen, or not done today.
    'Termites.', 'Found live termites in the garage.', 'Checked for termites.', 'No termites.', 'Did not do the termite treatment.', 'Did the termite treatment inspection.',
    'Did not trench today.', 'No trenching done today, will trench next week.', 'Recommend trenching for termites.', 'Customer asked about termite treatment.',
    'Need to come back for the termite treatment.', 'Last year they trenched the house.', 'The house was trenched by the builder.', 'Customer trenched the yard for irrigation.',
    'Found drilled holes in the slab.', 'Trenched around the palms.', 'Skipped the trenching.', 'Never trenched or rodded.',
  ])('not "%s"', (note) => expect(named('termite_treatment')(note)).toBe(false));
});

describe('the termite bait station visit beside it', () => {
  test.each([
    ['Termites.', true], ['Found termites in the garage.', true], ['Station 3 had termites.', true], ['Trenched the house and checked the termite stations.', true],
    ['Trenched the house for termites, added Trelona.', true], ['Trenched the house for termites.', false], ['Foamed the wall for termites.', false], ['Did the termite treatment.', false],
  ])('"%s": %s', (note, done) => expect(named('termite_bait_station')(note)).toBe(done));
});

describe('the record reads only what is about the treatment', () => {
  test.each([
    // How it was done decides which answers the record needs, so the pest visit's words never change it.
    ['Foamed the wall void for ants.', { work: '', areas: [], evidence: [], termite: '' }],
    ['Spot treated the garage.', { work: '', areas: [] }],
    ['Station 3 had live termites.', { evidence: [] }],
    ['Treated the attic for roaches, trenched the foundation for subterranean termites.', { work: 'trench', areas: ['Foundation perimeter'], termite: 'Subterranean termites' }],
    ['Sprayed the garage and foamed the wall void for drywood termites.', { work: 'foam', areas: ['Wall void'], termite: 'Drywood termites' }],
    ['Trenched the foundation, the garage and the crawlspace.', { work: 'trench', areas: ['Foundation perimeter', 'Garage / slab edge', 'Crawlspace'] }],
    ['No ants, live termites or frass.', { evidence: [] }],
    ['Foamed the bath trap for termites.', { work: 'foam', areas: ['Plumbing penetrations'] }],
  ])('"%s"', (note, read) => expect(readStopTermiteNote(note)).toMatchObject(read));
});
