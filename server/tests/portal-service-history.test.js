// listPortalServiceHistory's completedOnly option: GET /api/services and the
// assistant's recent-visits read filter to status 'completed' and one record
// per appointment, before the limit and in the total.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/context-aggregator', () => ({ customerSafeVisitNotes: jest.fn(() => null), redactAccessCodes: jest.fn((text) => text) }));
jest.mock('../services/account-properties', () => ({ applyPropertyPredicate: jest.fn((q) => q) }));

const db = require('../models/db');
const { listPortalServiceHistory } = require('../services/portal-service-history');

function wire(rows = {}) {
  const builders = [];
  db.mockImplementation((table) => {
    const b = { table };
    for (const m of ['where', 'leftJoin', 'select', 'orderBy', 'limit', 'offset', 'count', 'whereRaw']) b[m] = jest.fn(() => b);
    b.first = jest.fn(async () => ({ count: '0' }));
    b.then = (resolve, reject) => Promise.resolve(rows[table] || []).then(resolve, reject);
    builders.push(b);
    return b;
  });
  db.raw = jest.fn((sql) => sql);
  return builders;
}

const statusFilters = (builders) => builders
  .filter((b) => b.table === 'service_records')
  .map((b) => b.whereRaw.mock.calls.filter(([sql]) => /^COALESCE\(service_records\.status, 'completed'\) = 'completed'$/.test(sql)).length);

beforeEach(() => jest.clearAllMocks());

const siblingFilters = (builders) => builders
  .filter((b) => b.table === 'service_records')
  .map((b) => b.whereRaw.mock.calls.filter(([sql]) => /sib\.scheduled_service_id = service_records\.scheduled_service_id/.test(sql)).length);

test('completedOnly filters the list and the total to completed records, one per appointment', async () => {
  const builders = wire();
  await listPortalServiceHistory('cust-1', { limit: 3, completedOnly: true });
  expect(statusFilters(builders)).toEqual([1, 1]);
  expect(siblingFilters(builders)).toEqual([1, 1]);
});

test('without completedOnly every record is listed', async () => {
  const builders = wire();
  await listPortalServiceHistory('cust-1', { limit: 20 });
  expect(statusFilters(builders)).toEqual([0, 0]);
  expect(siblingFilters(builders)).toEqual([0, 0]);
});

test('scheduledServiceId fences both the canonical list and its count to one stop', async () => {
  const builders = wire();
  await listPortalServiceHistory('cust-1', { scheduledServiceId: 'visit-1', completedOnly: true });
  const records = builders.filter((b) => b.table === 'service_records');
  expect(records).toHaveLength(2);
  for (const builder of records) {
    expect(builder.where).toHaveBeenCalledWith('service_records.scheduled_service_id', 'visit-1');
    expect(builder.where).toHaveBeenCalledWith('scheduled_services.customer_id', 'cust-1');
  }
  expect(siblingFilters(builders)).toEqual([1, 1]);
});

test.each(['internal_only', 'disabled'])('a project URL stays suppressed when portalAttached conflicts with %s delivery', async (typedReportDelivery) => {
  const projectUrl = '/api/projects/private-report.pdf';
  wire({
    service_records: [{
      id: 'project-record', customer_id: 'cust-1', completion_source: 'project_completion',
      structured_notes: { typedReportDelivery, projectCompletion: true, portalAttached: true, projectReport: { url: projectUrl } },
    }],
  });
  const { services } = await listPortalServiceHistory('cust-1');
  expect(services[0]).toMatchObject({
    projectReportPortalAttached: false,
    reportUrl: null,
    reportPdfUrl: null,
    reportToken: null,
    reportGeneratedAt: null,
    reportViewedAt: null,
    reportAvailable: false,
  });
  expect(JSON.stringify(services[0])).not.toContain(projectUrl);
});

test('a legacy NULL-status record counts as completed in the list, the total and the sibling pick', () => {
  const source = require('fs').readFileSync(require('path').join(__dirname, '../services/portal-service-history.js'), 'utf8');
  expect(require('../services/customer-visit-history').COMPLETED_RECORD_SQL).toBe("COALESCE(service_records.status, 'completed') = 'completed'");
  expect(source.match(/whereRaw\(COMPLETED_RECORD\)/g)).toHaveLength(2);
  expect(source).toMatch(/AND COALESCE\(sib\.status, 'completed'\) = 'completed'/);
});

test('the kept sibling prefers the customer-visible record, then the one carrying the report, then the pinned one', () => {
  const source = require('fs').readFileSync(require('path').join(__dirname, '../services/portal-service-history.js'), 'utf8');
  const order = source.slice(source.indexOf('ONE_RECORD_PER_APPOINTMENT = `'));
  const visible = order.indexOf("typedReportDelivery', 'auto_send') = 'auto_send') DESC");
  const report = order.indexOf('sib.report_view_token IS NOT NULL');
  const pinned = order.indexOf('service_completion_attempts');
  expect(visible).toBeGreaterThan(-1);
  expect(report).toBeGreaterThan(visible);
  expect(pinned).toBeGreaterThan(report);
});

test('GET /api/services asks for completed visits only', () => {
  const source = require('fs').readFileSync(require('path').join(__dirname, '../routes/services.js'), 'utf8');
  expect(source).toMatch(/listPortalServiceHistory\(req\.customerId, \{\s*limit, offset, type, scope, completedOnly: true,/);
});

test('history uses the address frozen on the report before later property data', async () => {
  wire({ service_records: [{
    id: 'completed', customer_id: 'homeowner', visit_customer_id: 'homeowner',
    property_line1: '100 New Road', service_address_line1: '200 Rescheduled Road',
    service_data: { reportIdentitySnapshot: { version: 1, address: { line1: '300 Report Road', city: 'Sample' } } },
  }] });
  const { services } = await listPortalServiceHistory('homeowner', { historyProperty: 'all' });
  expect(services[0].propertyAddress).toBe('300 Report Road, Sample');
});

test.each([
  [{ service_address_line1: '100 Palm Rd', service_address_line2: '', service_address_city: ' ' }, '100 Palm Rd, Unit 4, Sarasota'],
  [{ service_address_line1: '100 Palm Rd Apt 2' }, '100 Palm Rd Apt 2, Sarasota'],
  [{ service_address_line1: '200 Other Road' }, '200 Other Road'],
  [{ service_address_line1: '100 Palm Rd', service_address_zip: '34205' }, '100 Palm Rd'],
])('legacy history labels only inherit missing details at a matching property (%j)', async (stamp, expected) => {
  wire({ service_records: [{
    id: 'legacy', customer_id: 'homeowner', visit_customer_id: 'homeowner',
    property_line1: '100 Palm Road', property_line2: 'Unit 4', property_city: 'Sarasota', property_zip: '34236',
    ...stamp,
  }] });
  const { services } = await listPortalServiceHistory('homeowner', { historyProperty: 'all' });
  expect(services[0].propertyAddress).toBe(expected);
});

test.each([['Door inspection', 'Door inspection'], ['  Door inspection  ', 'Door inspection'], [undefined, null]])('Completed history project notes use only the attached report title (%s)', async (projectTitle, expected) => {
  const { customerSafeVisitNotes } = require('../services/context-aggregator');
  customerSafeVisitNotes.mockClear();
  wire({ service_records: [{
    id: 'reused-record', customer_id: 'homeowner', completion_source: 'project_completion',
    technician_notes: 'Internal handoff from the prior record.',
    structured_notes: {
      projectTitle, portalAttached: true, projectReport: { url: '/projects/example' },
      // A reused pest record keeps the earlier closeout; it must not surface.
      reportNote: { text: 'Previous closeout note from the prior visit.' },
    },
  }] });
  const { services } = await listPortalServiceHistory('homeowner', { historyProperty: 'all' });
  expect(services[0].notes).toBe(expected);
  expect(customerSafeVisitNotes).not.toHaveBeenCalled();
  expect(JSON.stringify(services)).not.toContain('Internal handoff');
  expect(JSON.stringify(services)).not.toContain('Previous closeout');
});

test('Completed history project notes are empty when no report is attached', async () => {
  wire({ service_records: [{
    id: 'unattached', customer_id: 'homeowner', completion_source: 'project_completion',
    structured_notes: { projectTitle: 'Door inspection', reportNote: { text: 'Previous closeout note.' } },
  }] });
  const { services } = await listPortalServiceHistory('homeowner', { historyProperty: 'all' });
  expect(services[0].notes).toBeNull();
});
