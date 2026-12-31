// The note to the customer: free text a customer reads, so it is screened on save and on the page (AGENTS.md, compliance language).
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const { publicNotes } = require('../services/estimate-client-note');
const { buildEstimatePersistenceFields } = require('../services/admin-estimate-persistence');

const MARKED = { inputs: { clientNoteShown: true } };
const save = (notes, estimateData = MARKED) => buildEstimatePersistenceFields({ notes, estimateData: structuredClone(estimateData), monthlyTotal: 0, annualTotal: 0, onetimeTotal: 0 }).notes;
const BAD = ['Our pesticide is pet-safe.', 'This product is EPA-approved.', 'The gate code is 4821.'];

test.each(BAD)('"%s" is refused on save and never shown', (note) => {
  expect(() => save(note)).toThrow(expect.objectContaining({ statusCode: 400, code: 'CLIENT_NOTE_WORDING' }));
  expect(publicNotes(note, MARKED)).toEqual({ notes: null });
});

test('the person saving sees the words to change', () => {
  expect(() => save(BAD[0])).toThrow(/cannot include “.*safe.*”/i);
});

test('an ordinary note is saved and shown', () => {
  const note = 'Thanks for having me out. Please leave the side gate unlocked.';
  expect(save(note)).toBe(note);
  expect(publicNotes(note, MARKED)).toEqual({ notes: note, customerNote: note });
});

test('office notes nobody marked for the customer are saved as before and never leave with the page', () => {
  expect(save(BAD[2], { inputs: {} })).toBe(BAD[2]);
  expect(publicNotes(BAD[2], { inputs: {} })).toEqual({ notes: null });
});
