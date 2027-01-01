// The lawn re-service and the Waves Assessment among a stop's visits with a page (lib/finish-with-pest.js).
import { describe, expect, test } from 'vitest';
import { alsoFinishFields, noteNamesVisit, splitBothBodies, visitsBeside } from './finish-with-pest';

const STOP = { customerId: 'c1', technicianId: 't1', scheduledDate: '2026-12-24', propertyId: 'p1', status: 'confirmed' };
const PEST = { ...STOP, id: 'pest', serviceType: 'Quarterly Pest Control', fastCompleteReportEnabled: true, completionProfile: { serviceKey: 'pest_general_quarterly', category: 'pest_control' } };
const PEST_RE = { ...PEST, serviceType: 'Pest Control Re-Service', isCallback: true, completionProfile: { serviceKey: 'pest_re_service', category: 'pest_control' } };
const LAWN_RE = { ...STOP, id: 'lr', serviceType: 'Lawn Care Re-Service', isCallback: true, completionProfile: { serviceKey: 'lawn_re_service', category: 'lawn_care', findingsType: 'one_time_lawn_treatment' } };
const LAWN = { ...STOP, id: 'lawn', serviceType: 'Every 6 Weeks Lawn Care Service', lawnFastCompleteEnabled: true, completionProfile: { serviceKey: 'lawn_care_recurring', category: 'lawn_care' } };
const TREE = { ...STOP, id: 'ts', serviceType: 'Tree & Shrub Program', completionProfile: { findingsType: 'tree_shrub' } };
const kinds = ({ alsoFinish = [] }) => alsoFinish.map(({ id, typedType }) => [id, typedType]);

describe('the lawn re-service', () => {
  test.each([['a pest visit', PEST], ['a pest re-service', PEST_RE]])('goes to the sheet of %s, the normal lawn still last', (_, lead) => {
    expect(kinds(alsoFinishFields(lead, [LAWN, LAWN_RE, TREE, lead], {}))).toEqual([['ts', 'tree_shrub'], ['lr', 'lawn_reservice'], ['lawn', 'lawn']]);
  });
  test('joins a tree and shrub visit, and leads no stop itself', () => {
    expect(kinds(visitsBeside(TREE, [TREE, LAWN_RE], {}))).toEqual([['lr', 'lawn_reservice']]);
    expect(visitsBeside(LAWN_RE, [LAWN_RE, LAWN], {})).toEqual({});
  });
  test('sends no pay link, whatever the stop’s choice is', () => {
    const body = { includePayLink: true, requestReview: true };
    const linkOf = (type, hostPayLinkOff) => {
      const { own, forms } = splitBothBodies({ products: [], includePayLink: true, alsoFinish: { hostId: 'pest', hostPayLinkOff, visits: [], forms: { [type]: { body } } } });
      return [own.includePayLink, forms[type].includePayLink];
    };
    expect(linkOf('lawn_reservice', false)).toEqual([true, false]);
    expect(linkOf('lawn_reservice', true)).toEqual([false, false]);
    expect(linkOf('tree_shrub', true)).toEqual([false, true]);
  });
  test.each([
    // [the note, names the re-service, names the normal lawn] with both at the stop
    ['Did the lawn re-service.', true, false],
    ['Re-serviced the lawn.', true, false],
    ['Fed the lawn.', false, true],
    ['Pest re-service done, fed the lawn.', false, true],
    ['Skipped the lawn re-service, too wet.', false, false],
  ])('"%s" beside a normal lawn', (note, reservice, lawn) => {
    const both = ['lawn_reservice', 'lawn'];
    expect(both.map((type) => noteNamesVisit(type, note, both))).toEqual([reservice, lawn]);
  });
  test.each([['Sprayed the weeds by the drive.', true], ['Pest re-service done, ants in the kitchen.', false], ['Fertilized the palms.', false]])(
    'with no other lawn visit there, "%s": %s', (note, named) => expect(noteNamesVisit('lawn_reservice', note, ['lawn_reservice', 'tree_shrub'])).toBe(named),
  );
});

describe('the Waves Assessment', () => {
  const ASSESSMENT = {
    ...STOP, id: 'a', serviceType: 'Waves Assessment', serviceTypeRaw: 'Waves Assessment', assessmentFastCompleteEnabled: true,
    completionProfile: { serviceKey: 'lawn_inspection', category: 'inspection', projectBacked: false },
  };
  test('goes to the sheet before the lawns, as its own sheet is given it, and leads no stop', () => {
    const { alsoFinish } = alsoFinishFields(PEST, [PEST, LAWN, ASSESSMENT, LAWN_RE, TREE], {});
    expect(kinds({ alsoFinish })).toEqual([['ts', 'tree_shrub'], ['a', 'assessment'], ['lr', 'lawn_reservice'], ['lawn', 'lawn']]);
    expect(alsoFinish[1]).toMatchObject({ routedServiceType: 'Waves Assessment', routedPropertyId: 'p1', completionProfile: { serviceKey: 'lawn_inspection' } });
    expect(visitsBeside(ASSESSMENT, [ASSESSMENT, LAWN], {})).toEqual({});
  });
  test('takes none of the stop’s text, pay link or card choices, only its date', () => {
    const { forms } = splitBothBodies({
      products: [], sendCompletionSms: true, includePayLink: true, customerInteraction: 'home', requestReview: true, backfill: true, skipCardCharge: 'other',
      alsoFinish: { hostId: 'pest', visits: [], forms: { assessment: { canSkipCard: false, body: { technicianNotes: 'x', sendCompletionSms: false, requestReview: false } } } },
    });
    expect(forms.assessment).toEqual({ technicianNotes: 'x', sendCompletionSms: false, requestReview: false, backfill: true });
  });
  test.each([
    ['Did the assessment.', true, false, false],
    ['Assessed the lawn, thin turf.', true, false, false],
    ['Lawn assessment done.', true, false, false],
    ['Fed the lawn.', false, false, true],
    ['Did the lawn re-service.', false, true, false],
  ])('"%s" beside both lawns', (note, ...named) => {
    const all = ['assessment', 'lawn_reservice', 'lawn'];
    expect(all.map((type) => noteNamesVisit(type, note, all))).toEqual(named);
  });
});

describe('a plan or a no is not work', () => {
  test.each([
    'Recommend a lawn assessment.', 'No assessment today.', 'Customer wants an assessment next week.', 'Assessment is scheduled for Friday.', 'Assessment was not needed.',
    'Recommend a lawn re-service.', 'No lawn re-service today.', 'Lawn re-service is due next month.', 'Lawn needs a re-service, customer will call.', 'Did not treat the lawn.',
  ])('"%s" finishes neither', (note) => {
    const beside = ['assessment', 'lawn_reservice'];
    expect(beside.map((type) => noteNamesVisit(type, note, beside))).toEqual([false, false]);
    expect(noteNamesVisit('lawn_reservice', note, ['lawn_reservice'])).toBe(false);
  });
  test.each([
    ['assessment', 'No ants inside, did the assessment.'], ['assessment', 'Assessed the lawn, customer wants a quote.'],
    ['lawn_reservice', 'No ants inside, did the lawn re-service.'], ['lawn_reservice', 'Treated the lawn again, recommend more water.'],
  ])('%s: "%s" still does', (type, note) => expect(noteNamesVisit(type, note, [type])).toBe(true));
});
