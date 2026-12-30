// The other half of technician-scope-own-cart.test.js. That one starts from the server's routes; this one starts from the
// screens. A request sent from the folders technicians work in must be one a technician login may make, or be named below
// as the office's. The cart, the discounts and Order on the Complete sheets each opened for a technician and were refused.
//
// It reads calls whose address is written in the call, or starts with a constant of the same file. An address built
// elsewhere, or one no staff route answers, is not checked. The server still refuses what it should either way.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => jest.fn());

const fs = require('fs');
const path = require('path');
const { parse } = require('@babel/parser');
const { census } = require('../../scripts/staff-route-census');

const COMPONENTS = path.resolve(__dirname, '../../client/src/components');
const FOLDERS = ['tech', 'schedule', 'protocols'];

// Components only the office opens. Everything in them may call office routes.
const OFFICE_COMPONENTS = [
  'protocols/DiagnoseAnswers.jsx',
  'protocols/DiagnoseReads.jsx',
  'protocols/PestPhotoForm.jsx',
  'protocols/PestPhotoLibrary.jsx',
  'protocols/SopStepReports.jsx',
  'schedule/AddressAskBox.jsx',
  'schedule/AmazonCart.jsx',
  'schedule/BookingPayer.jsx',
  'schedule/CartParts.jsx',
  'schedule/CreateAppointmentModal.jsx',
  'schedule/MarkPrepaidModal.jsx',
  'schedule/OrderCart.jsx',
  'schedule/RecurringAlertsBannerV2.jsx',
  'schedule/ReserviceFor.jsx',
  'schedule/TechApprovals.jsx',
];

// Office requests inside a component technicians open too. Each one is behind a role check in that component, or in the
// screen that opens it. Add a line only after checking that a technician never sees the control that sends it.
const OFFICE_REQUESTS = [
  'schedule/CalendarRemindersStrip.jsx: POST /api/admin/schedule/reminders/X/approve',
  // Reachable with "Can handle billing": the route tests that in line, and the census reads it as admin only.
  'schedule/MobileAppointmentDetailSheet.jsx: ANY /api/admin/schedule/annual-prepay-availability',
  'schedule/MobileAppointmentDetailSheet.jsx: POST /api/admin/schedule/X/card-request',
  'schedule/MobileAppointmentDetailSheet.jsx: PUT /api/admin/schedule/new-caller/X/link',
  // A technician's Edit is the price sheet in the same file, with its own route.
  'schedule/MobileServiceEditModal.jsx: PUT /api/admin/schedule/X/update-details',
  // Pictures on a note: only New Appointment asks for them.
  'schedule/NoteBox.jsx: POST /api/admin/customers/X/home-note/photos',
  'schedule/ScheduleListView.jsx: POST /api/admin/schedule/bulk-action',
  // A technician's own cart goes through /tech-cart instead.
  'schedule/StockOrders.jsx: POST /api/admin/inventory/restock-requests/X/action',
  'schedule/StockOrders.jsx: POST /api/admin/inventory/restock-requests/X/count',
  'schedule/TimeGridDay.jsx: POST /api/admin/visits/X/split',
  'schedule/TimeGridDay.jsx: PUT /api/admin/schedule/X/assign',
  'schedule/TimeGridDays.jsx: PUT /api/admin/schedule/X/assign',
  'schedule/VisitAgreementBanner.jsx: POST /api/admin/dispatch/X/agreement-resend',
  'schedule/VisitHoldControls.jsx: ANY /api/admin/schedule/X/hold/release',
  'schedule/useHydratedOfficeService.jsx: ANY /api/admin/schedule/X/visit-summary',
  'tech/CreateProjectModal.jsx: POST /api/admin/projects/X/close',
  'tech/CreateProjectModal.jsx: POST /api/admin/projects/X/send-with-invoice',
  // A page link, not a request, and only for a login that can open it.
  'tech/FastCompleteAssessmentSheet.jsx: ANY /api/admin/estimates',
  'tech/FastCompleteAssessmentSheet.jsx: ANY /api/admin/photo-assessments/visit/X/photos',
  'tech/FastCompleteAssessmentSheet.jsx: POST /api/admin/photo-assessments/X',
  // The follow-up and review planner: the server offers it to admins only (previewComposerContext).
  'tech/FollowUpVisitCard.jsx: ANY /api/admin/dispatch/X/followup-visit-line',
  'tech/ReviewAiRewriteBar.jsx: POST /api/admin/reviews/compose-ai-options',
];

const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const full = path.join(dir, entry.name);
  if (entry.isDirectory()) return walk(full);
  return /\.jsx?$/.test(entry.name) && !/\.test\./.test(entry.name) ? [full] : [];
});

function eachNode(node, visit) {
  if (Array.isArray(node)) { node.forEach((child) => eachNode(child, visit)); return; }
  if (!node || typeof node.type !== 'string') return;
  visit(node);
  Object.values(node).forEach((child) => { if (child && typeof child === 'object') eachNode(child, visit); });
}

// The address with "X" for each value filled in at run time, or null when it is not written here.
function addressOf(node, constants) {
  if (node?.type === 'StringLiteral') return node.value;
  if (node?.type === 'Identifier') return constants.get(node.name) ?? null;
  if (node?.type !== 'TemplateLiteral') return null;
  return node.quasis.map((part, i) => {
    const value = node.expressions[i];
    return part.value.cooked + (value ? constants.get(value.name) ?? 'X' : '');
  }).join('');
}

function methodOf(options) {
  const method = options?.type === 'ObjectExpression' && options.properties.find((p) => p.key?.name === 'method');
  return method?.value?.type === 'StringLiteral' ? method.value.value : 'ANY';
}

function requestsIn(source) {
  const { program } = parse(source, { sourceType: 'module', plugins: ['jsx'] });
  const constants = new Map(program.body.flatMap((s) => (s.type === 'VariableDeclaration' ? s.declarations : []))
    .filter((d) => d.init?.type === 'StringLiteral').map((d) => [d.id.name, d.init.value]));
  const found = [];
  eachNode(program, (node) => {
    if (node.type !== 'CallExpression') return;
    const address = addressOf(node.arguments[0], constants);
    if (!/^(\/api)?\/(admin|tech|dispatch)\//.test(address || '')) return;
    found.push({ method: methodOf(node.arguments[1]), path: `/api${address.replace(/^\/api/, '')}`.split(/[?#]/)[0].replace(/\/$/, '') });
  });
  return found;
}

const routes = census().map((row) => ({
  ...row,
  matches: new RegExp(`^${row.path.split('/').map((part) => (part.startsWith(':') ? '[^/]+' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('/')}$`),
}));

// Refused: a staff route answers this address, and none that does lets a technician in.
function refused({ method, path: address }) {
  const answering = routes.filter((r) => (method === 'ANY' || r.method === method) && r.matches.test(address));
  return answering.length > 0 && !answering.some((r) => r.after);
}

const refusedByFile = (() => {
  const byFile = new Map();
  for (const file of FOLDERS.flatMap((folder) => walk(path.join(COMPONENTS, folder)))) {
    const calls = requestsIn(fs.readFileSync(file, 'utf8')).filter(refused).map((r) => `${r.method} ${r.path}`);
    if (calls.length) byFile.set(path.relative(COMPONENTS, file), [...new Set(calls)]);
  }
  return byFile;
})();

test('a screen technicians use sends no request their login is refused', () => {
  const found = [...refusedByFile].filter(([file]) => !OFFICE_COMPONENTS.includes(file))
    .flatMap(([file, calls]) => calls.map((call) => `${file}: ${call}`));
  // New here? If technicians use it, add the route to server/middleware/technician-scope.js. If not, hide it and list it.
  expect(found.sort()).toEqual([...OFFICE_REQUESTS].sort());
});

test('every component listed as the office\'s still sends an office request', () => {
  expect(OFFICE_COMPONENTS.filter((file) => !refusedByFile.has(file))).toEqual([]);
});

test.each([
  ["adminFetch('/admin/inventory/order-cart')", true],
  ["const PATH = '/admin/inventory/order-cart'; adminFetch(PATH)", true],
  ["const PATH = '/admin/inventory/order-cart'; adminFetch(`${PATH}/order`, { method: 'POST' })", true],
  ["adminFetch(`/admin/payers?q=${words}`)", true],
  ["adminFetch('/admin/inventory/quick-order', { method: 'POST' })", false],
  ["adminFetch(`/admin/schedule/${id}/visit-texts`)", false],
])('reads %s', (source, expected) => {
  const requests = requestsIn(source);
  expect(requests).toHaveLength(1);
  expect(refused(requests[0])).toBe(expected);
});
