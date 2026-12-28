/** Which area switches each look-up needs (services/claude-access-areas.js), against the real tools and screens. */
const { AREAS, NOT_FOR_CLAUDE, areasFor } = require('../services/claude-access-areas');
const policy = require('../services/intelligence-bar/action-policy.json');
const catalog = require('../services/intelligence-bar/admin-read-catalog.json');

const actions = (Array.isArray(policy) ? policy : policy.actions || Object.entries(policy).map(([id, row]) => ({ id, ...row })));
const action = (id) => actions.find((row) => row.id === id);
const EVERY = AREAS.map(({ id }) => id);

test('a look-up nobody placed needs every area, and so does an unknown screen', () => {
  expect(areasFor({ id: 'made_up_tool', domain: 'made-up' })).toEqual(EVERY);
  expect(areasFor(action('read_admin_data'), { endpoint: '/admin/made-up' })).toEqual(EVERY);
  expect(areasFor(action('read_admin_data'), {})).toEqual(EVERY);
});

test('only these real look-ups need every area, so a new kind of look-up is placed on purpose', () => {
  const reads = actions.filter((row) => row.kind === 'read' && !NOT_FOR_CLAUDE.has(row.id) && row.id !== 'read_admin_data');
  expect(reads.filter((row) => areasFor(row).length === EVERY.length).map((row) => row.id).sort())
    .toEqual(['explain_alert', 'get_today_briefing', 'get_todays_activity', 'list_field_dev_notes', 'list_gap_reports', 'needs_me', 'search_ib_history']);
  expect(catalog.entries.map((row) => row.endpoint).filter((endpoint) => areasFor(action('read_admin_data'), { endpoint }).length === EVERY.length))
    .toEqual(['/admin/customers/:id/timeline']);
});

test.each([
  ['get_customer_detail', 'money'], ['query_customers', 'money'], ['get_invoice_detail', 'money'], ['get_day_summary', 'money'], ['get_pnl', 'money'],
  ['compare_technicians', 'staff'], ['search_staff_documents', 'staff'], ['get_truck_trips', 'staff'], ['get_conversation_thread', 'messages'], ['get_customer_history', 'messages'],
])('%s is closed while %s is off', (id, area) => {
  expect(areasFor(action(id))).toContain(area);
});

test.each([['/admin/invoices/:id', 'money'], ['/admin/customers/:id/comms', 'messages'], ['/admin/timetracking/entries', 'staff'], ['/admin/payers', 'money']])('the screen %s is closed while %s is off', (endpoint, area) => {
  expect(areasFor(action('read_admin_data'), { endpoint })).toContain(area);
});
