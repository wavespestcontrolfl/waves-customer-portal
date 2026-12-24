/**
 * IB enter_expense (owner ruling 2026-12-24): Add expense on the Tax page behind a card, office logins, dark behind
 * GATE_IB_ENTER_EXPENSE. The real save handler runs here; only the database and the category model are faked. Synthetic data only.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockSuggest = jest.fn();
jest.mock('../services/expense-categorizer', () => ({ ...jest.requireActual('../services/expense-categorizer'), autoCategorizeExpense: (...a) => mockSuggest(...a) }));

const db = require('../models/db');
const { executeEnterExpenseTool } = require('../services/intelligence-bar/enter-expense-tools');
const registry = require('../services/intelligence-bar/action-registry');
const gates = require('../services/intelligence-bar/write-gates');
const OwnerDirect = require('../services/intelligence-bar/owner-direct');
const { buildContract } = require('../services/intelligence-bar/authorization-contract');
const { plainCard } = require('../services/intelligence-bar/plain-card');
const { etDateString } = require('../utils/datetime-et');

const OFFICE = { isAdmin: true, fullAccess: false, technicianId: 'staff-1' };
const YEAR = etDateString().slice(0, 4);
const TODAY = etDateString();
const INPUT = { category: 'Tools & Equipment', description: 'Sprayer parts', amount: 42.1, expense_date: TODAY, vendor: 'Example Hardware' };
let categories; let existing; let inserted; let asked; let lockFree; let locks;

function fakeDb(table) {
  const q = {};
  for (const m of ['where', 'orderBy', 'whereBetween']) q[m] = (...args) => { asked.push([table, m, ...args]); if (m === 'where' && table === 'expense_categories') q.id = args[0].id; return q; };
  const rows = () => (table === 'expense_categories' ? categories : existing);
  q.first = async () => rows().find((row) => row.id === q.id);
  q.select = async () => rows();
  q.insert = (row) => { inserted.push(row); return { returning: async () => [{ id: 'exp-1', ...row }] }; };
  q.then = (ok, no) => Promise.resolve(rows().map((row) => ({ ...row }))).then(ok, no);
  return q;
}
const preview = (extra = {}, context = OFFICE) => executeEnterExpenseTool('enter_expense', { ...INPUT, ...extra }, context);
const confirm = (card, extra = {}, context = OFFICE) => executeEnterExpenseTool('enter_expense', { ...INPUT, ...extra, confirmed: true, _verified_expense_version: card._version }, context);
const contract = (card) => buildContract({ toolName: 'enter_expense', params: INPUT, preview: card });
const cardText = (card) => contract(card).effects.map((e) => e.label).join('\n');

beforeEach(() => {
  jest.clearAllMocks();
  process.env.GATE_IB_PLATFORM = 'true';
  process.env.GATE_IB_ENTER_EXPENSE = 'true';
  inserted = []; existing = []; asked = [];
  categories = [
    { id: 'cat-tools', name: 'Tools & Equipment', irs_line: '22' }, { id: 'cat-meals', name: 'Meals & Entertainment', irs_line: '24b' },
    { id: 'cat-dep', name: 'Depreciation', irs_line: '13' }, { id: 'cat-home', name: 'Home Office', irs_line: '30' },
    { id: 'cat-pay', name: 'Payroll (counted from pay runs)', irs_line: null, counted_from_pay_runs: true },
  ];
  mockSuggest.mockResolvedValue({ categoryId: 'cat-tools' });
  db.mockImplementation(fakeDb);
  lockFree = true; locks = [];
  db.transaction = async (work) => work({ raw: async (sql, keys) => { locks.push([sql, keys]); return { rows: [{ free: lockFree }] }; } });
});
afterAll(() => { delete process.env.GATE_IB_PLATFORM; delete process.env.GATE_IB_ENTER_EXPENSE; });

test('any office login, never a technician, only while its gate is on, never without a card', async () => {
  const action = registry.actions.get('enter_expense');
  expect(registry.allowed(action, { role: 'admin', context: 'tax', fullAccess: false })).toBe(true);
  expect(registry.allowed(action, { role: 'technician', context: 'tech' })).toBe(false);
  expect(gates.WRITE_TWO_STEP_TOOL_NAMES.has('enter_expense')).toBe(true);
  expect(OwnerDirect.OWNER_DIRECT_TOOL_NAMES?.has('enter_expense') || false).toBe(false);
  expect(await preview({}, { ...OFFICE, isAdmin: false })).toMatchObject({ code: 'permission_denied' });
  const card = await preview();
  expect(await confirm(card, {}, { technicianId: 'staff-1' })).toMatchObject({ code: 'permission_denied' });
  expect(await executeEnterExpenseTool('enter_expense', { ...INPUT, confirmed: true }, OFFICE)).toMatchObject({ code: 'approval_required' });
  delete process.env.GATE_IB_ENTER_EXPENSE;
  expect(registry.allowed(action, { role: 'admin', context: 'tax', fullAccess: false })).toBe(false);
  expect(await preview()).toMatchObject({ code: 'gate_off' });
  expect(await confirm(card)).toMatchObject({ code: 'gate_off' });
  expect(inserted).toEqual([]);
});

test('the card shows every field and the category; asking saves nothing', async () => {
  const card = await preview();
  expect(cardText(card)).toContain(`Records $42.10 paid to Example Hardware on ${TODAY}`);
  expect(cardText(card)).toContain('For: Sprayer parts');
  expect(cardText(card)).toContain('Category: Tools & Equipment');
  expect(cardText(card)).toContain('Paid with: business card');
  expect(cardText(card)).not.toMatch(/deductible|tax year|This adds another/);
  expect(contract(card)).toMatchObject({ notifies_customer: false, irreversible: true });
  const plain = plainCard({ toolName: 'enter_expense', params: INPUT, preview: card, contract: contract(card) });
  expect(plain).toMatchObject({ title: 'Record a $42.10 expense?', button: 'Record expense' });
  expect(plain.rows).toEqual(expect.arrayContaining([{ label: 'For', value: 'Sprayer parts' }, { label: 'Paid to', value: 'Example Hardware' }, { label: 'Category', value: 'Tools & Equipment' }]));
  expect(plain.lines).toContain('Paid with: business card');
  expect(plain.warnings).toEqual(["This can't be undone."]);
  expect(inserted).toEqual([]);
});

test('Confirm saves exactly what the card showed, once, without asking the categorizer', async () => {
  const card = await preview();
  expect(await confirm(card)).toMatchObject({ success: true, expense_id: 'exp-1', note: '$42.10 is in the books under Tools & Equipment.' });
  expect(mockSuggest).not.toHaveBeenCalled();
  expect(inserted).toEqual([expect.objectContaining({
    category_id: 'cat-tools', description: 'Sprayer parts', amount: 42.1, tax_deductible_amount: 42.1, expense_date: TODAY,
    vendor_name: 'Example Hardware', payment_method: 'card', tax_year: YEAR,
  })]);
});

test('a half-deductible category says so, whatever case it was typed in', async () => {
  const input = { category: 'meals & entertainment', amount: 60, paid_by: 'owner_paid' };
  const card = await preview(input);
  expect(cardText(card)).toMatch(/Category: Meals & Entertainment$/m);
  expect(cardText(card)).toContain('Only $30.00 of it counts as tax deductible');
  expect(cardText(card)).toContain("Paid with: the owner's own money");
  const plain = plainCard({ toolName: 'enter_expense', params: input, preview: card, contract: contract(card) });
  expect(JSON.stringify(plain)).toContain('Only $30.00 of it counts as tax deductible');
  expect(await confirm(card, input)).toMatchObject({ success: true });
  expect(inserted[0]).toMatchObject({ category_id: 'cat-meals', tax_deductible_amount: 30, payment_method: 'owner_paid' });
});

test('with no category it answers with Waves’ pick instead of a card, and a second ask with that name makes one', async () => {
  const first = await preview({ category: undefined });
  expect(first).toMatchObject({ code: 'use_suggested_category', suggested_category: 'Tools & Equipment' });
  expect(first.preview).toBeUndefined();
  expect(mockSuggest).toHaveBeenCalledWith('Example Hardware', 'Sprayer parts', 42.1);
  expect(await preview({ category: first.suggested_category })).toMatchObject({ preview: true, category: 'Tools & Equipment' });
  expect(mockSuggest).toHaveBeenCalledTimes(1);
});

test('no category: an unknown name, no suggestion, and the ones the books work out are refused with the choices', async () => {
  const categoriesOffered = ['Tools & Equipment', 'Meals & Entertainment'];
  expect(await preview({ category: 'Snacks' })).toMatchObject({ code: 'category_needed', categories: categoriesOffered });
  mockSuggest.mockRejectedValueOnce(new Error('down'));
  expect(await preview({ category: '' })).toMatchObject({ code: 'category_needed', categories: categoriesOffered });
  mockSuggest.mockResolvedValueOnce({ categoryId: 'cat-pay' });
  expect(await preview({ category: '' })).toMatchObject({ code: 'category_needed', categories: categoriesOffered });
  for (const category of ['Depreciation', 'Home Office', 'Payroll (counted from pay runs)']) expect(await preview({ category })).toMatchObject({ code: 'category_not_allowed' });
});

test('the card warns when the same amount is already in the books near that date', async () => {
  existing = [{ id: 'e1', description: 'Parts', vendor_name: 'Example Hardware', expense_date: `${YEAR}-01-02` }];
  const card = await preview({ expense_date: `${YEAR}-01-01` });
  expect(cardText(card)).toContain(`An expense for $42.10 already in the books near that date: Example Hardware on ${YEAR}-01-02. This adds another`);
  expect(asked).toContainEqual(['expenses', 'where', { amount: 42.1 }]);
  expect(asked).toContainEqual(['expenses', 'whereBetween', 'expense_date', [`${YEAR - 1}-12-27`, `${YEAR}-01-06`]]);
  const plain = plainCard({ toolName: 'enter_expense', params: INPUT, preview: card, contract: contract(card) });
  expect(plain.warnings.join('\n')).toMatch(/already in the books near that date: Example Hardware/);
  existing[0] = { ...existing[0], vendor_name: null, description: 'Parts for Pat Tester' };
  expect(JSON.stringify(await preview({ expense_date: `${YEAR}-01-01` }))).toMatch(/no vendor given(?!.*Pat Tester)/);
});

test('last year’s expense says which tax year it counts in', async () => {
  const input = { expense_date: `${YEAR - 1}-06-15` };
  const card = await preview(input);
  expect(cardText(card)).toContain(`Counts in the ${YEAR - 1} tax year, not this one`);
  expect(await confirm(card, input)).toMatchObject({ success: true });
  expect(inserted[0]).toMatchObject({ tax_year: String(YEAR - 1), quarter: 'Q2' });
});

test.each([
  ['no description', { description: '  ' }], ['a long description', { description: 'x'.repeat(301) }], ['a long vendor', { vendor: 'x'.repeat(201) }],
  ['no amount', { amount: undefined }], ['zero', { amount: 0 }], ['a negative amount', { amount: -5 }], ['part of a cent', { amount: 1.005 }],
  ['too much', { amount: 10000000 }], ['an amount in words', { amount: '42' }], ['no date', { expense_date: undefined }],
  ['a day that does not exist', { expense_date: `${YEAR}-02-31` }], ['a future date', { expense_date: `${Number(YEAR) + 1}-01-01` }], ['another way to pay', { paid_by: 'bitcoin' }],
])('refused: %s', async (_name, extra) => {
  expect(await preview({ ...extra, category: undefined })).toMatchObject({ code: 'invalid_input' });
  expect(mockSuggest).not.toHaveBeenCalled();
});

test.each([
  ['the category’s name', () => { categories[0].name = 'Tools'; }, 'category_needed'],
  ['which category has that name', () => { categories[0].id = 'cat-new'; }, 'preview_changed'],
  ['the category', () => { categories = categories.slice(1); }, 'category_needed'],
  ['a look-alike saved since', () => { existing = [{ id: 'e1', description: 'Parts', vendor_name: null, expense_date: TODAY }]; }, 'preview_changed'],
])('nothing is saved when %s changed after the card', async (_name, change, code) => {
  const card = await preview();
  change();
  expect(await confirm(card)).toMatchObject({ code, preview_changed: true });
  expect(inserted).toEqual([]);
});

test('nothing is saved when the approved fields are not the ones sent', async () => {
  const card = await preview();
  for (const extra of [{ amount: 43 }, { vendor: 'Someone Else' }, { description: 'Hose' }, { paid_by: 'cash' }, { expense_date: `${YEAR}-01-01` }]) {
    if (extra.expense_date !== TODAY) expect(await confirm(card, extra)).toMatchObject({ code: 'preview_changed' });
  }
  expect(inserted).toEqual([]);
});

test('a card for the same amount is refused while another is being saved', async () => {
  const card = await preview();
  lockFree = false;
  expect(await confirm(card)).toMatchObject({ code: 'preview_changed', preview_changed: true });
  expect(inserted).toEqual([]);
  expect(locks).toEqual([[expect.stringContaining('pg_try_advisory_xact_lock'), ['ib.enter_expense', '42.1']]]);
});

test('losing the lock’s connection after the save does not hide that it was saved', async () => {
  const card = await preview();
  db.transaction = async (work) => { await work({ raw: async () => ({ rows: [{ free: true }] }) }); throw new Error('connection lost'); };
  expect(await confirm(card)).toMatchObject({ success: true });
});

test('a refused save says it was not saved; a lost answer says it may have been', async () => {
  const card = await preview();
  const save = jest.spyOn(require('../routes/admin-tax'), 'createExpenseFromBar');
  save.mockResolvedValueOnce({ status: 400, json: { error: 'amount must be a number ≥ 0' } });
  expect(await confirm(card)).toMatchObject({ failed: true, code: 'not_saved', error: expect.stringContaining('amount must be') });
  save.mockRestore();
  db.mockImplementation((table) => { const q = fakeDb(table); q.insert = () => { throw new Error('connection lost'); }; return q; });
  expect(await confirm(card)).toMatchObject({ outcome_unknown: true });
  db.mockImplementation(() => { throw new Error('down'); });
  expect(await confirm(card)).toMatchObject({ failed: true, code: 'not_saved' });
});
