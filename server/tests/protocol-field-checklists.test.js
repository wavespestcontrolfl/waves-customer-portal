const PDFDocument = require('pdfkit');

jest.mock('../models/db', () => jest.fn());
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: jest.fn(),
  requireAdmin: jest.fn(),
  requireTechOrAdmin: jest.fn(),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const db = require('../models/db');
const router = require('../routes/admin-protocols');
const protocols = require('../config/protocols.json');
const { FIELD_CHECKLIST_KEYS, matchFieldChecklist } = require('../services/protocol-field-checklists');
const {
  listFieldServices,
  loadFieldServiceDetail,
  pdfFilenameForService,
  renderServiceSopPdf,
  resolveServiceProtocol,
} = require('../services/protocol-service-library');

const handler = router.stack.find(
  (layer) => layer.route?.path === '/programs' && layer.route.methods.get,
).route.stack[0].handle;

const CHECKLIST_ROWS = [
  { id: '10000000-0000-4000-8000-000000000001', service_key: 'dethatching', category: 'lawn_care', name: 'Lawn Dethatching Service' },
  { id: '10000000-0000-4000-8000-000000000002', service_key: 'plugging', category: 'lawn_care', name: 'Lawn Plugging Service' },
  { id: '10000000-0000-4000-8000-000000000003', service_key: 'top_dressing', category: 'lawn_care', name: 'Lawn Top Dressing Service' },
  { id: '10000000-0000-4000-8000-000000000004', service_key: 'lawn_soil_test', category: 'lawn_care', name: 'Lawn Soil Test Service' },
  { id: '10000000-0000-4000-8000-000000000005', service_key: 'mosquito_misting_system', category: 'mosquito', name: 'Mosquito Misting System Service' },
  { id: '10000000-0000-4000-8000-000000000006', service_key: 'new_customer_inspection', category: 'inspection', name: 'New Customer Property Inspection Service' },
  { id: '10000000-0000-4000-8000-000000000007', service_key: 'pest_inspection', category: 'inspection', name: 'Pest Inspection Service' },
  { id: '10000000-0000-4000-8000-000000000008', service_key: 'waveguard_initial_setup', category: 'specialty', name: 'WaveGuard Initial Setup Service' },
  { id: '10000000-0000-4000-8000-000000000009', service_key: 'lawn_pest_knockdown', category: 'lawn_care', name: 'Lawn Pest Knockdown Service' },
];

const GENERAL_APPT = {
  id: '20000000-0000-4000-8000-000000000001',
  service_key: 'general_appointment',
  category: 'specialty',
  name: 'Waves Pest Control Appointment Service',
};

const REGULAR_SOP = {
  id: '20000000-0000-4000-8000-000000000002',
  service_key: 'mosquito_barrier',
  category: 'mosquito',
  name: 'Mosquito Barrier Treatment',
};

function stubDb(serviceRows) {
  const catalogQuery = jest.fn(async () => []);
  db.mockImplementation((table) => {
    if (table === 'services') {
      return {
        where: (cond) => {
          const filtered = serviceRows.filter((r) => !cond.id || r.id === cond.id);
          return {
            select: () => ({ orderBy: async () => filtered }),
            first: async () => filtered[0] || null,
          };
        },
      };
    }
    if (table === 'products_catalog') {
      return { where: () => ({ select: catalogQuery }) };
    }
    return {};
  });
  return { catalogQuery };
}

async function callPrograms(query, techRole = 'technician') {
  const headers = {};
  const res = {
    statusCode: 200,
    headers,
    setHeader: jest.fn((k, v) => { headers[k] = v; }),
    status: jest.fn(),
    json: jest.fn(),
    send: jest.fn(),
  };
  res.status.mockImplementation((code) => {
    res.statusCode = code;
    return res;
  });
  const next = jest.fn();
  await handler({ query, techRole }, res, next);
  expect(next).not.toHaveBeenCalled();
  return res;
}

async function capturePdfText(detail) {
  const seen = [];
  const original = PDFDocument.prototype.text;
  const spy = jest.spyOn(PDFDocument.prototype, 'text').mockImplementation(function text(value, ...args) {
    if (value != null) seen.push(String(value));
    return original.call(this, value, ...args);
  });
  try {
    const buf = await renderServiceSopPdf(detail);
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(buf.slice(0, 5).toString('utf8')).toBe('%PDF-');
    return seen.join('\n');
  } finally {
    spy.mockRestore();
  }
}

describe('protocol-field-checklists', () => {
  beforeEach(() => jest.clearAllMocks());

  test('covers only the 9 exact catalog keys without products, prices or internal references', async () => {
    expect([...FIELD_CHECKLIST_KEYS].sort()).toEqual(CHECKLIST_ROWS.map((r) => r.service_key).sort());
    const { catalogQuery } = stubDb(CHECKLIST_ROWS);

    const listed = await listFieldServices(db, protocols, { month: 'Dec' });
    expect(listed).toHaveLength(9);

    for (const row of CHECKLIST_ROWS) {
      const entry = listed.find((s) => s.id === row.id);
      expect(entry.available).toBe(true);
      expect(entry.checklist).toBe(true);
      expect(entry.procedureOnly).toBe(true);
      expect(entry.programKey).toBe('field_checklist');
      expect(entry.visitNumber).toBe(1);
      expect(entry.month).toBeNull();
      expect(entry.visitTitle).toMatch(/^Field checklist/i);
      expect(entry.pdfUrl).toBe(`/api/admin/protocols/programs?serviceId=${row.id}&pdf=1&visit=1`);

      const detail = await loadFieldServiceDetail(db, protocols, row.id, {});
      expect(detail.available).toBe(true);
      expect(detail.service.checklist).toBe(true);
      expect(detail.products).toEqual([]);
      expect(detail.safetyRules.length).toBeGreaterThan(0);
      expect(detail.primaryLines.length).toBeGreaterThan(0);
      expect(detail.secondaryLines.length).toBeGreaterThan(0);
      expect(detail.notes).toEqual([]);

      const serialized = JSON.stringify(detail);
      expect(serialized).not.toMatch(/\$\d|base_price|price_range|material_cost|labor_cost/i);
      expect(serialized).not.toMatch(/\b(pet-safe|family-safe|EPA-approved|fl oz|oz\/gal|mL\/gal)\b/i);
    }
    expect(catalogQuery).not.toHaveBeenCalled();
  });

  test('enforces design-consult-only for misting and booked-treatment/label guardrails for setup and knockdown', async () => {
    stubDb(CHECKLIST_ROWS);

    const misting = await loadFieldServiceDetail(db, protocols, CHECKLIST_ROWS[4].id, {});
    expect(misting.safetyRules.join(' ')).toMatch(/design consultation only/i);
    expect(misting.safetyRules.join(' ')).toMatch(/do not install, refill, or apply/i);

    for (const key of ['waveguard_initial_setup', 'lawn_pest_knockdown']) {
      const row = CHECKLIST_ROWS.find((r) => r.service_key === key);
      const detail = await loadFieldServiceDetail(db, protocols, row.id, {});
      const combined = [...detail.safetyRules, ...detail.secondaryLines].join(' ');
      expect(combined).toMatch(/booked treatment/i);
      expect(combined).toMatch(/approved product label/i);
    }
  });

  test('fails closed for general_appointment, unknowns, wrong category, wrong stage, and prototype keys', () => {
    const general = resolveServiceProtocol(GENERAL_APPT, protocols, {});
    expect(general.available).toBe(false);
    expect(general.checklist).toBe(false);
    expect(general.pdfUrl).toBeNull();

    const unknown = resolveServiceProtocol(
      { id: '30000000-0000-4000-8000-000000000001', service_key: 'mystery_service', category: 'lawn_care', name: 'Mystery' },
      protocols,
      {},
    );
    expect(unknown.available).toBe(false);
    expect(unknown.checklist).toBe(false);

    const wrongCategory = resolveServiceProtocol({ ...CHECKLIST_ROWS[0], category: 'pest_control' }, protocols, {});
    expect(wrongCategory.available).toBe(false);
    expect(wrongCategory.checklist).toBe(false);

    const wrongMistingCat = resolveServiceProtocol({ ...CHECKLIST_ROWS[4], category: 'lawn_care' }, protocols, {});
    expect(wrongMistingCat.available).toBe(false);

    const wrongStage = resolveServiceProtocol(CHECKLIST_ROWS[0], protocols, { visit: '2' });
    expect(wrongStage.available).toBe(false);
    expect(wrongStage.checklist).toBe(false);

    expect(matchFieldChecklist('toString', 'lawn_care')).toBeNull();
    expect(matchFieldChecklist('constructor', 'inspection')).toBeNull();
  });

  test('distinguishes Field checklist PDF and filename from approved Field SOP PDF', async () => {
    stubDb([CHECKLIST_ROWS[0], REGULAR_SOP]);

    const checklistDetail = await loadFieldServiceDetail(db, protocols, CHECKLIST_ROWS[0].id, {});
    const sopDetail = await loadFieldServiceDetail(db, protocols, REGULAR_SOP.id, {});

    expect(checklistDetail.service.checklist).toBe(true);
    expect(sopDetail.service.checklist).toBe(false);

    expect(pdfFilenameForService(checklistDetail)).toMatch(/^waves-field-checklist-dethatching-visit-1-/);
    expect(pdfFilenameForService(sopDetail)).toMatch(/^waves-sop-mosquito-barrier-visit-1-/);

    const checklistPdfText = await capturePdfText(checklistDetail);
    expect(checklistPdfText).toContain('Field checklist  /  Rev');
    expect(checklistPdfText).toContain('Check the booked scope before starting.');
    expect(checklistPdfText).toContain('Scope & limits');
    expect(checklistPdfText).not.toContain('Field SOP  /  Rev');
    expect(checklistPdfText).not.toContain('Product documents');

    const sopPdfText = await capturePdfText(sopDetail);
    expect(sopPdfText).toContain('Field SOP  /  Rev');
    expect(sopPdfText).not.toContain('Field checklist  /  Rev');
  }, 30000);

  test('route serves checklist PDF by ID and rejects wrong stage or general_appointment with 404', async () => {
    stubDb([CHECKLIST_ROWS[7], GENERAL_APPT]);

    const pdfRes = await callPrograms({ pdf: '1', serviceId: CHECKLIST_ROWS[7].id, visit: '1' }, 'technician');
    expect(pdfRes.statusCode).toBe(200);
    expect(pdfRes.headers['Content-Type']).toBe('application/pdf');
    expect(pdfRes.headers['Content-Disposition']).toContain('waves-field-checklist-waveguard-initial-setup-visit-1-');
    expect(pdfRes.headers['X-SOP-Service-Id']).toBe(CHECKLIST_ROWS[7].id);

    const badStage = await callPrograms({ pdf: '1', serviceId: CHECKLIST_ROWS[7].id, visit: '2' }, 'technician');
    expect(badStage.statusCode).toBe(404);

    const generalRes = await callPrograms({ pdf: '1', serviceId: GENERAL_APPT.id }, 'technician');
    expect(generalRes.statusCode).toBe(404);
  }, 30000);
});
