/** Which area switches each look-up needs (services/claude-access-areas.js), against the real tools and screens. */
const { AREAS, NOT_FOR_CLAUDE, PLACES, CHANGE_PLACES, SCREEN_PLACES, areasFor } = require('../services/claude-access-areas');
const policy = require('../services/intelligence-bar/action-policy.json');
const catalog = require('../services/intelligence-bar/admin-read-catalog.json');

const actions = (Array.isArray(policy) ? policy : policy.actions || Object.entries(policy).map(([id, row]) => ({ id, ...row })));
const action = (id) => actions.find((row) => row.id === id);
const EVERY = AREAS.map(({ id }) => id);

const reads = actions.filter((row) => row.kind === 'read' && !row.approval && !NOT_FOR_CLAUDE.has(row.id) && row.id !== 'read_admin_data');

test('a look-up nobody placed needs every area, whatever its group, and so does an unknown screen', () => {
  expect(areasFor({ id: 'made_up_tool', domain: 'procurement' })).toEqual(EVERY);
  expect(areasFor(action('read_admin_data'), { endpoint: '/admin/made-up' })).toEqual(EVERY);
  expect(areasFor(action('read_admin_data'), {})).toEqual(EVERY);
});

test('every real look-up is placed by name, once, under real areas', () => {
  const placed = PLACES.flatMap(([, ids]) => ids.split(/\s+/));
  expect([...placed].sort()).toEqual(reads.map((row) => row.id).sort());
  expect(PLACES.flatMap(([areas]) => areas.split(' ')).filter((id) => id && !EVERY.includes(id))).toEqual([]);
});

test('every change behind a card is placed by name, once, under real areas', () => {
  const placed = CHANGE_PLACES.flatMap(([, ids]) => ids.split(/\s+/));
  expect([...placed].sort()).toEqual(actions.filter((row) => row.approval === 'ui_confirm' && row.role !== 'technician').map((row) => row.id).sort());
  expect(CHANGE_PLACES.flatMap(([areas]) => areas.split(' ')).filter((id) => !EVERY.includes(id))).toEqual([]);
});

test('every screen is placed by its exact name, once', () => {
  const placed = SCREEN_PLACES.flatMap(([, names]) => names.split(/\s+/).map((name) => `/admin/${name}`));
  expect([...placed].sort()).toEqual(catalog.entries.map((row) => row.endpoint).sort());
  expect(SCREEN_PLACES.flatMap(([areas]) => areas.split(' ')).filter((id) => !EVERY.includes(id))).toEqual([]);
});

test.each([
  ['get_customer_detail', 'money'], ['query_customers', 'money'], ['get_invoice_detail', 'money'], ['get_day_summary', 'money'], ['get_pnl', 'money'],
  ['get_stock_movements', 'customers'], ['get_stock_movements', 'schedule'], ['get_stock_movements', 'money'], ['get_payout_details', 'customers'], ['get_restock_queue', 'money'], ['get_invoice_detail', 'schedule'], ['get_protocol', 'money'], ['get_mix_sheet', 'schedule'], ['search_knowledge_base', 'money'], ['get_closeout_status', 'messages'], ['get_expenses', 'staff'],
  ['compare_technicians', 'staff'], ['search_staff_documents', 'staff'], ['get_truck_trips', 'staff'], ['get_conversation_thread', 'messages'], ['get_customer_history', 'messages'],
  ['send_sms', 'messages'], ['refund_payment', 'money'], ['cancel_plan', 'schedule'], ['staff_login', 'staff'], ['merge_customers', 'staff'], ['send_invoice', 'messages'], ['reschedule_appointment', 'money'],
])('%s is closed while %s is off', (id, area) => {
  expect(areasFor(action(id))).toContain(area);
});

test.each([['/admin/invoices/service-records/:customerId', 'schedule'], ['/admin/customers/:id/estimates-summary', 'messages'], ['/admin/dispatch/board', 'staff'], ['/admin/invoices/:id', 'money'], ['/admin/customers/:id/comms', 'messages'], ['/admin/timetracking/entries', 'staff'], ['/admin/payers', 'money']])('the screen %s is closed while %s is off', (endpoint, area) => {
  expect(areasFor(action('read_admin_data'), { endpoint })).toContain(area);
});
