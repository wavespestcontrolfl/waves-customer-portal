import { describe, expect, test } from 'vitest';
import { countText, expectedTrapVisit, readTrappingNote, trappingFindings, workFor } from './rodent-trapping-short-form';

const read = (note) => { const { evidence, work } = readTrappingNote(note); return [...evidence, ...work]; };

describe('reading the trapping note', () => {
  test.each([
    ['Droppings and gnaw marks in the attic by the AC. Set traps in the attic and garage.', ['Droppings', 'Gnaw marks']],
    ['Checked the attic and found droppings.', ['Droppings']],
    ['Reset and rebaited the attic traps.', ['Traps reset', 'Bait/lure refreshed']],
    ['Moved two traps to the garage, replaced a broken trap, added 2 more traps.', ['Traps moved', 'Traps replaced', 'New traps added', 'Damaged or missing traps found']],
    ['Traps were moved to the garage.', ['Traps moved']],
    ['Moved a box to reach the wall.', []],
    ['Moved one box.', []],
    ['Reset the garage door.', []],
    ['Reset the garage door, checked 8 traps.', []],
    ['The breaker was reset. Moved them out of the way.', []],
    ['Caught two and reset.', ['Traps reset']],
    ['Checked all traps, reset them.', ['Traps reset']],
    ['Traps were reset.', ['Traps reset']],
    ['Reset 8 traps, moved two to the garage.', ['Traps reset', 'Traps moved']],
    ['Did not reset the traps.', []],
    ['Replaced the bait in the traps.', ['Bait/lure refreshed']],
    ['Walked the exterior. Nest in the insulation, bad smell.', ['Nesting material', 'Odor', 'Exterior inspection completed']],
    ['Insulation is torn and urine on the decking.', ['Urine staining', 'Damaged insulation / wiring / stored items']],
    // Denied, planned, only looked for, or from another day.
    ['No droppings, gnaw marks or nesting.', []],
    ['Did not find droppings.', []],
    ['Never found droppings.', []],
    ['Looked for droppings.', []],
    ['Will reset the traps next week.', []],
    ['Traps need to be reset.', []],
    ['Recommend adding 2 traps. Might be droppings.', []],
    ['Customer reported droppings.', []],
    ['', []],
  ])('%s', (note, names) => { expect(read(note)).toEqual(names); });

  test.each([
    ['Two caught in the attic, garage was quiet. Recommend sealing the roof gap.', ['Two caught in the attic, garage was quiet.'], ['Recommend sealing the roof gap.']],
    ['Set 8 traps in the attic and garage.', ['Set 8 traps in the attic and garage.'], []],
    ['Droppings by the AC recommend sealing the gap', ['Droppings by the AC.'], ['Recommend sealing the gap.']],
    ['No activity in the garage. Nothing caught.', [], []],
    ['Will set more traps next week. Need to add traps.', [], []],
    ['Gate code is 1234, set traps by the gate.', [], []],
    ['Customer said they caught one.', [], []],
    ['Recommend sealing the gap. Homeowner should trim the tree.', [], ['Recommend sealing the gap.']],
  ])('the report quotes: %s', (note, found, advice) => {
    expect(readTrappingNote(note)).toMatchObject({ found, advice });
  });

  test('a refused word leaves its line off and is named; a tapped-off read is gone', () => {
    expect(readTrappingNote('Infestation with droppings in the attic.')).toMatchObject({ found: [], refused: 'infestation' });
    const note = 'Droppings in the attic. Reset the traps. Recommend sealing.';
    expect(readTrappingNote(note, new Set(['Droppings', 'Traps reset', 'Droppings in the attic.', 'Recommend sealing.'])))
      .toMatchObject({ evidence: [], work: [], found: [], advice: [] });
  });
});

describe('the trapping record', () => {
  const heard = { evidence: ['Droppings'], work: ['Traps reset', 'Exterior inspection completed'], found: ['Droppings in the attic.'] };

  test('setting traps leaves out work on traps already out, and any count from another answer', () => {
    expect(trappingFindings({ visit: 'set', counts: { set: '8', caught: '2', out: '1' }, rodent: 'Roof rat', heard })).toEqual({
      species: 'Roof rat', evidence_observed: 'Droppings', trap_visit_type: 'Initial setup', traps_checked: '8',
      trap_actions: 'Exterior inspection completed', trap_activity_locations: 'Droppings in the attic.',
    });
    expect(workFor('check', heard.work)).toEqual(heard.work);
  });

  test('taking traps out says all came out, unless some known to be there did not', () => {
    const out = (counts, priorTraps) => trappingFindings({ visit: 'out', counts, rodent: 'Unknown', heard: { evidence: [], work: [], found: [] }, priorTraps });
    expect(out({ out: '8', caught: '0' }, 8)).toEqual({ species: 'Unknown', trap_visit_type: 'Follow-up check', captures: '0', traps_removed: '8', trap_actions: 'All traps removed (final check)' });
    expect(out({ out: '6' }, 8)).not.toHaveProperty('trap_actions');
    expect(out({ out: '6' }, null).trap_actions).toBe('All traps removed (final check)');
    expect(out({}, 8).trap_actions).toBe('All traps removed (final check)');
  });

  test('a count keeps its digits; a check is expected when booked as one or traps are on the map', () => {
    expect([countText('8 traps'), countText('123456'), countText('')]).toEqual(['8', '1234', '']);
    expect([expectedTrapVisit('rodent_trapping', null), expectedTrapVisit('rodent_trapping', 3), expectedTrapVisit('rodent_trapping_followup', null)]).toEqual(['', 'check', 'check']);
  });
});
