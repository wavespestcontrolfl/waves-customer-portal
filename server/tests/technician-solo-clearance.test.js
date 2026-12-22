// Cleared to work alone (services/technician-solo-clearance.js): what counts, what stays a question, and the no-block rule.
const fs = require('fs');
const path = require('path');
const { personRows } = require('../services/technician-solo-clearance');

const TODAY = '2026-12-21';
const DATES = ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11'];
const day = (training_date, category = 'GHP', hours = 8) => ({ training_date, category, hours });
const rowsFor = ({ person = {}, trainingDays = [], certificates = [], decisions = [] } = {}) => {
  const rows = personRows({ license_expiry: null, id_card_issued_on: null, ...person }, { trainingDays, certificates, decisions }, TODAY);
  return Object.fromEntries(rows.map((row) => [row.family, row]));
};
const stateOf = (row, kind) => row.certificates.find((item) => item.kind === kind).state;

describe('field days', () => {
  test('a day counts only in the category it was logged under', () => {
    const rows = rowsFor({ trainingDays: DATES.map((date) => day(date)) });
    expect(rows.pest.fieldDays).toEqual([{ category: 'GHP', days: 5, shared: 0, needed: 5 }]);
    expect(rows.termite.fieldDays[0].days).toBe(0);
    expect(rows.lawn.fieldDays[0].days).toBe(0);
    expect(rows.pest.openItems).not.toContain('field days');
    expect(rows.termite.openItems).toContain('field days');
  });

  test('five short days are five days, not 40 hours', () => {
    const { pest } = rowsFor({ trainingDays: DATES.map((date) => day(date, 'GHP', 1)) });
    expect(pest.trainingHours).toEqual({ logged: 5, needed: 40 });
    expect(pest.openItems).toEqual(['training hours', 'ID card']);
    expect(rowsFor({ trainingDays: DATES.map((date) => day(date)) }).pest.openItems).toEqual(['ID card']);
  });

  test('one day logged under two categories counts for neither, and is shown as a question', () => {
    const rows = rowsFor({ trainingDays: [...DATES.map((date) => day(date)), day(DATES[0], 'L&O')] });
    expect(rows.pest.fieldDays[0]).toMatchObject({ days: 4, shared: 1 });
    expect(rows.lawn.fieldDays[0]).toMatchObject({ days: 0, shared: 1 });
    expect(rows.pest.questions).toEqual(['1 day logged as GHP and another category. Can one day count for both? The law does not say.']);
    expect(rows.pest.openItems).toContain('field days');
  });

  test('mosquito shows both categories and never adds them together', () => {
    const { mosquito } = rowsFor({ trainingDays: [...DATES.slice(0, 3).map((date) => day(date)), ...DATES.slice(3).map((date) => day(date, 'L&O'))] });
    expect(mosquito.fieldDays.map((row) => row.days)).toEqual([3, 2]);
    expect(mosquito.openItems).toContain('field days');
    expect(mosquito.questions).toEqual(['Which category counts here: GHP or L&O? Not settled.']);
  });
});

describe('certificates', () => {
  test('nothing entered reads not entered, never on file', () => {
    const rows = rowsFor();
    expect(rows.lawn.certificates.map((item) => item.state)).toEqual(['not_entered', 'not_entered', 'not_entered']);
    expect(rows.pest.openItems).toEqual(['field days', 'training hours', 'ID card']);
  });

  test('on file, expired and unknown expiry', () => {
    const cert = (kind, expires_on, issued_on = null) => ({ kind, expires_on, issued_on });
    const rows = rowsFor({
      person: { license_expiry: '2026-12-20', id_card_issued_on: '2026-01-05' },
      certificates: [cert('fertilizer', null), cert('county_fertilizer', null), cert('wdo_training', null, '2026-02-02')],
    });
    expect(stateOf(rows.pest, 'id_card')).toBe('expired');
    expect(stateOf(rows.lawn, 'fertilizer')).toBe('no_expiry');
    expect(stateOf(rowsFor({ person: { id_card_issued_on: '2020-01-05' } }).pest, 'id_card')).toBe('no_expiry');
    expect(rowsFor({ person: { id_card_issued_on: '2020-01-05' } }).pest.openItems).toContain('ID card');
    expect(stateOf(rows.lawn, 'county_fertilizer')).toBe('on_file');
    expect(stateOf(rows.termite, 'wdo_training')).toBe('on_file');
    expect(stateOf(rowsFor({ certificates: [cert('fertilizer', '2026-12-20')] }).lawn, 'fertilizer')).toBe('expired');
  });

  test('a current card in one county never hides an expired card in another', () => {
    const { lawn } = rowsFor({ certificates: [
      { kind: 'county_fertilizer', county: 'Manatee', expires_on: '2027-12-20' }, { kind: 'county_fertilizer', county: 'Sarasota', expires_on: '2026-12-20' },
    ] });
    expect(lawn.certificates.slice(2)).toEqual([
      { kind: 'county_fertilizer', label: 'County fertilizer card (Manatee)', state: 'on_file' },
      { kind: 'county_fertilizer', label: 'County fertilizer card (Sarasota)', state: 'expired' },
    ]);
    expect(lawn.openItems).toContain('County fertilizer card (Sarasota)');
  });
});

test('the newest decision is the answer, open items never undo it, and the history stays', () => {
  const decision = (id, value) => ({ id, service_family: 'pest', decision: value, note: `note ${id}`, decided_by_name: 'Fixture owner', decided_at: '2026-12-21T15:00:00Z' });
  const cleared = rowsFor({ decisions: [decision(3, 'cleared'), decision(2, 'undone'), decision(1, 'cleared')] });
  expect(cleared.pest.cleared).toBe(true);
  expect(cleared.pest.openItems).toHaveLength(3);
  expect(cleared.pest.history.map((row) => row.id)).toEqual(['3', '2', '1']);
  expect(cleared.rodent.cleared).toBe(false);
  expect(rowsFor({ decisions: [decision(2, 'undone'), decision(1, 'cleared')] }).pest.cleared).toBe(false);
});

// The owner's rule (2026-12-21): it shows and warns. If booking, dispatch or visit close-out ever reads it, this fails.
// The staff list is the one other reader: a person with a decision on file cannot be renamed into someone else.
test('only the Compliance routes and the staff rename check read the clearance list', () => {
  const root = path.join(__dirname, '..');
  const readers = [];
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
    if (['node_modules', 'tests', 'migrations'].includes(entry.name)) return;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.name.endsWith('.js') && /technician_solo_clearances|technician-solo-clearance/.test(fs.readFileSync(full, 'utf8'))) readers.push(path.relative(root, full));
  });
  walk(root);
  expect(readers.sort()).toEqual(['routes/admin-compliance-v2.js', 'routes/admin-timetracking.js', 'services/technician-solo-clearance.js']);
});
