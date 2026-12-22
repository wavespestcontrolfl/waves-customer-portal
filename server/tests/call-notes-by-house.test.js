'use strict';

// A caller's access note names no house: with two or more homes it must not reach a visit, nor be filed customer-wide.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const db = require('../models/db');
const { prefsForVisit, loadPrefsForVisit } = require('../services/call-notes-by-house');
const { enrichFromCall } = require('../services/call-profile-enrichment');

const CALL_NOTE = '[call Wed Aug 05] Tenant in Unit B lets you in';
const prefs = (access_notes) => ({ customer_id: 'c1', access_notes, parking_notes: 'Street' });
const homes = (n) => () => ({ where: () => ({ limit: () => ({ select: async () => Array.from({ length: n }, (_, id) => ({ id })) }) }) });

describe('call notes on a visit', () => {
  test('two homes: the call line is left out, what staff typed stays', () => {
    expect(prefsForVisit(prefs(`Side gate sticks\n${CALL_NOTE}\nRing twice`), 2)).toEqual(prefs('Side gate sticks\nRing twice'));
    expect(prefsForVisit(prefs(CALL_NOTE), 2).access_notes).toBeNull();
  });

  test('one home: nothing changes', () => {
    const row = prefs(CALL_NOTE);
    expect(prefsForVisit(row, 1)).toBe(row);
  });

  test('the homes are read only when there is a call line, and unreadable homes leave it out', async () => {
    const never = jest.fn();
    const staffOnly = prefs('Side gate sticks');
    expect(await loadPrefsForVisit(never, staffOnly)).toBe(staffOnly);
    expect(await loadPrefsForVisit(never, null)).toBeNull();
    expect(never).not.toHaveBeenCalled();
    expect((await loadPrefsForVisit(homes(2), prefs(CALL_NOTE))).access_notes).toBeNull();
    expect((await loadPrefsForVisit(homes(1), prefs(CALL_NOTE))).access_notes).toBe(CALL_NOTE);
    const broken = () => ({ where: () => ({ limit: () => ({ select: async () => { throw new Error('down'); } }) }) });
    expect((await loadPrefsForVisit(broken, prefs(CALL_NOTE))).access_notes).toBeNull();
  });
});

test('the dispatch day gets the same rule', async () => {
  const { loadBatchPropertyPrefs } = require('../services/scheduling/dispatch-day-batches');
  const rows = ['c1', 'c2', 'c3'].map((customer_id) => ({ ...prefs(`Side gate sticks\n${CALL_NOTE}`), customer_id }));
  const homeRows = ['c1', 'c1', 'c2', 'c3', 'c3'].map((customer_id) => ({ customer_id }));
  const readHomes = jest.fn(async () => homeRows);
  const conn = (table) => (table === 'property_preferences' ? { whereIn: async () => rows } : { whereIn: () => ({ where: () => ({ select: readHomes }) }) });
  const notesOf = async () => [...(await loadBatchPropertyPrefs(conn, ['c1', 'c2', 'c3'])).values()].map((row) => row.access_notes);
  expect(await notesOf()).toEqual(['Side gate sticks', `Side gate sticks\n${CALL_NOTE}`, 'Side gate sticks']);
  expect(readHomes).toHaveBeenCalledTimes(1);
  readHomes.mockRejectedValueOnce(new Error('down'));
  expect(await notesOf()).toEqual(['Side gate sticks', 'Side gate sticks', 'Side gate sticks']);
});

describe('a new call', () => {
  const fileFrom = async (homeCount) => {
    const saved = [];
    db.mockImplementation((table) => {
      const q = { where: () => q, forUpdate: () => q, limit: () => q,
        select: async () => (table === 'customer_properties' ? Array.from({ length: homeCount }, (_, id) => ({ id })) : []),
        first: async () => (table === 'property_preferences' ? { customer_id: 'c1', access_notes: 'Side gate sticks', pet_details: null } : { internal_notes: null, phone: '+19415550100' }),
        update: async (fields) => { if (table === 'property_preferences') saved.push(fields); return 1; } };
      return q;
    });
    db.transaction = jest.fn(async (work) => work(Object.assign((table) => db(table), { raw: jest.fn() })));
    await enrichFromCall({ customerId: 'c1', callerPhone: '+19415550100', callCreatedAt: '2026-12-20T15:00:00Z',
      extraction: { property: { access_notes: 'Tenant lets you in', pets_on_property: { species_notes: 'Small dog' } } } });
    return Object.assign({}, ...saved);
  };

  test('two homes: the note is not filed customer-wide; the rest of the call still is', async () => {
    const saved = await fileFrom(2);
    expect(saved.access_notes).toBeUndefined();
    expect(saved.pet_details).toContain('Small dog');
  });

  test('one home: it is filed as before', async () => {
    expect((await fileFrom(1)).access_notes).toBe('Side gate sticks\n[call 2026-12-20] Tenant lets you in');
  });
});
