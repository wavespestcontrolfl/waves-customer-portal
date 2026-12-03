process.env.JWT_SECRET = process.env.JWT_SECRET || 'commercial-partner-test-secret';

jest.mock('../models/db', () => {
  const mock = jest.fn();
  mock.fn = { now: jest.fn(() => 'NOW') };
  mock.raw = jest.fn((sql) => sql);
  mock.transaction = jest.fn(async (cb) => cb(mock));
  return mock;
});

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

jest.mock('../services/service-report/report-data', () => ({
  buildReportV1Data: jest.fn(),
  attachLawnWateringCloseOut: jest.fn(),
  stripLiveOnlyScheduleFields: jest.fn(),
  stripLiveOnlyReportProductCopy: jest.fn(),
  PIN_NO_ASSESSMENT: 'none',
  lawnAssessmentPdfSignature: jest.fn(() => ''),
  resolveCanonicalLawnRender: jest.fn(),
  resolveProjectReportPreviewFields: jest.fn(),
  completedProtocolActionLabels: jest.fn(() => []),
  completedProtocolActionEntries: jest.fn(() => []),
}));

jest.mock('../services/service-report/dynamic-context', () => ({
  buildServiceReportDynamicContext: jest.fn(async ({ mode }) => ({
    mode,
    reentry: {
      customerSummary: 'Keep people and pets off treated areas until dry.',
      petAdvisory: 'Keep pets and people off treated turf until dry.',
    },
  })),
}));

jest.mock('../services/service-report/cross-sell', () => ({
  buildReportCrossSell: jest.fn(async () => ({
    serviceKey: 'mosquito',
    headline: 'Add Mosquito Control',
  })),
}));

jest.mock('../services/referral-share', () => ({
  buildReferralPreviewForCustomer: jest.fn(async () => ({
    headline: 'Refer a neighbor',
    code: 'REF123',
  })),
}));

const express = require('express');
const crypto = require('crypto');
const db = require('../models/db');
const { buildReportV1Data } = require('../services/service-report/report-data');
const { validateCustomerCopy } = require('../services/service-report/customer-copy-forbidden');
const { redactRequestUrl } = require('../utils/redact-request-url');
const {
  isCommercialServiceReport,
  sanitizeBusinessCopy,
  buildEpaSdsPacket,
  deriveCapaFromVisit,
  buildCommercialCapaItems,
  buildFacilityStationOverview,
  buildCommercialPartnerPayload,
  buildInspectorReadOnlyPayload,
  hashInspectorToken,
  mintInspectorLink,
  resolveInspectorLink,
} = require('../services/service-report/commercial-partner-mode');
const jwt = require('jsonwebtoken');
const config = require('../config');
const { generateToken } = require('../middleware/auth');
const reportsRouter = require('../routes/reports-public');

function makeChain(overrides = {}) {
  return {
    where: jest.fn().mockReturnThis(),
    whereIn: jest.fn().mockReturnThis(),
    whereNull: jest.fn().mockReturnThis(),
    leftJoin: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    forShare: jest.fn().mockReturnThis(),
    forKeyShare: jest.fn().mockReturnThis(),
    forUpdate: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    first: jest.fn().mockResolvedValue(null),
    insert: jest.fn().mockResolvedValue(1),
    update: jest.fn().mockResolvedValue(1),
    then(resolve, reject) {
      return Promise.resolve([]).then(resolve, reject);
    },
    catch(reject) {
      return Promise.resolve([]).catch(reject);
    },
    ...overrides,
  };
}

function appServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/reports', reportsRouter);
  app.use((err, _req, res, _next) => {
    res.status(err.status || 500).json({ error: err.message });
  });
  const server = app.listen(0);
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

async function withServer(fn) {
  const { server, baseUrl } = appServer();
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const VALID_REPORT_TOKEN = 'abcdef0123456789abcdef0123456789';
const VALID_INSPECTOR_TOKEN = 'a'.repeat(64);

describe('Phase 3 Commercial Partner Mode', () => {
  const prevGate = process.env.GATE_COMMERCIAL_REPORT_MODE;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.GATE_COMMERCIAL_REPORT_MODE;
  });

  afterAll(() => {
    if (prevGate === undefined) delete process.env.GATE_COMMERCIAL_REPORT_MODE;
    else process.env.GATE_COMMERCIAL_REPORT_MODE = prevGate;
  });

  test('detects commercial vs residential properties accurately', () => {
    expect(isCommercialServiceReport({ customer: { property_type: 'commercial' } })).toBe(true);
    expect(isCommercialServiceReport({ customer: { property_type: 'business' } })).toBe(true);
    expect(isCommercialServiceReport({ property: { property_type: 'restaurant' } })).toBe(true);
    expect(isCommercialServiceReport({ service: { service_type: 'Commercial Pest Control' } })).toBe(true);
    expect(isCommercialServiceReport({ customer: { property_type: 'single_family' }, service: { service_type: 'Quarterly Pest Control' } })).toBe(false);
  });

  test('sanitizeBusinessCopy removes homeowner and pet phrasing and passes validateCustomerCopy', () => {
    const cleaned = sanitizeBusinessCopy('Keep people and pets away from treated areas around the home until dry.');
    expect(cleaned).not.toMatch(/\bpets?\b/i);
    expect(cleaned).not.toMatch(/\bhome\b/i);
    expect(cleaned).toMatch(/staff and guests/i);
    expect(cleaned).toMatch(/facility/i);
    expect(validateCustomerCopy(cleaned)).toBe(true);
  });

  test('buildEpaSdsPacket accepts https URLs only and rejects javascript:/data:/http:', () => {
    const catalogById = new Map([
      ['p1', {
        id: 'p1',
        name: 'Demand CS',
        active_ingredient: 'Lambda-cyhalothrin',
        epa_reg_number: '100-1066',
        signal_word: 'Caution',
        label_url: 'https://labels.example.com/demand-cs.pdf',
        sds_url: 'javascript:alert(1)',
      }],
      ['p2', {
        id: 'p2',
        name: 'Advion Cockroach Gel Bait',
        active_ingredient: 'Indoxacarb',
        epa_reg_number: '100-1484',
        label_url: 'http://insecure.example.com/label.pdf',
        sds_url: 'https://sds.example.com/advion.pdf',
      }],
    ]);
    const packet = buildEpaSdsPacket({
      applications: [
        { product: { id: 'p1', name: 'Demand CS' }, applicationArea: 'Exterior perimeter' },
        { product: { id: 'p1', name: 'Demand CS' }, applicationArea: 'Loading dock' },
        { product: { id: 'p2', name: 'Advion Cockroach Gel Bait' }, applicationArea: 'Kitchen' },
      ],
      catalogById,
    });

    expect(packet).toHaveLength(2);
    expect(packet[0]).toMatchObject({
      name: 'Demand CS',
      epaReg: '100-1066',
      labelUrl: 'https://labels.example.com/demand-cs.pdf',
      sdsUrl: null,
    });
    expect(packet[1]).toMatchObject({
      name: 'Advion Cockroach Gel Bait',
      labelUrl: null,
      sdsUrl: 'https://sds.example.com/advion.pdf',
    });
  });

  test('buildCommercialCapaItems enforces read-only CAPA items from persisted rows or visit findings', () => {
    const derived = buildCommercialCapaItems({
      persistedRows: [],
      data: {
        typedReport: {
          findings: [
            { fieldKey: 'sanitation_issue', customerLabel: 'Sanitation', customerValueLabel: 'None observed' },
            { fieldKey: 'conducive_conditions', customerLabel: 'Conducive conditions', customerValueParts: ['Loading dock door sweep gap (1/4 in)', 'Dumpster area grease buildup'] },
          ],
        },
      },
    });
    expect(derived.readOnly).toBe(true);
    expect(derived.summary).toMatchObject({ total: 3, cleared: 1, open: 2, scorePct: 33 });
    expect(derived.items.every((i) => i.readOnly === true)).toBe(true);

    const persisted = buildCommercialCapaItems({
      persistedRows: [
        { id: 'c1', category: 'structural', title: 'Seal rear door gap for pets', status: 'verified_cleared' },
      ],
    });
    expect(persisted.summary).toMatchObject({ total: 1, cleared: 1, open: 0, scorePct: 100 });
    expect(persisted.items[0].title).not.toMatch(/\bpets\b/i);
  });

  test('buildFacilityStationOverview sorts exceptions first', () => {
    const overview = buildFacilityStationOverview({
      program: 'rodent',
      stations: [
        { id: '1', number: 1, label: 'Front Entry', status: 'ok' },
        { id: '4', number: 4, label: 'Dock West', status: 'serviced' },
        { id: '7', number: 7, label: 'Dumpster Pad', status: 'activity' },
        { id: '9', number: 9, label: 'Fence Gate', status: 'inaccessible' },
      ],
    });
    expect(overview.exceptionCount).toBe(2);
    expect(overview.stations.map((s) => s.code)).toEqual(['S-07', 'S-09', 'S-04', 'S-01']);
  });

  test('buildCommercialPartnerPayload respects gate and mode=live boundary', () => {
    const input = {
      data: { customerName: 'Bayside Bistro LLC', serviceAddress: '1840 Main St', applications: [] },
      service: { id: 'sr-1', service_type: 'Commercial Pest Control' },
      customer: { property_type: 'commercial', company_name: 'Bayside Bistro LLC' },
      mode: 'live',
      gateLive: false,
    };
    expect(buildCommercialPartnerPayload(input)).toBeNull();
    expect(buildCommercialPartnerPayload({ ...input, gateLive: true, mode: 'pdf' })).toBeNull();
    const built = buildCommercialPartnerPayload({ ...input, gateLive: true, mode: 'live' });
    expect(built).toMatchObject({
      enabled: true,
      mode: 'interactive_capa',
      interactiveCapable: true,
      auditHeader: {
        businessName: 'Bayside Bistro LLC',
        fdacsLicense: 'JB351547',
      },
    });
    const previewBuilt = buildCommercialPartnerPayload({ ...input, gateLive: true, mode: 'live', preview: true });
    expect(previewBuilt).toMatchObject({
      enabled: true,
      mode: 'read_only_capa',
      interactiveCapable: false,
    });
  });

  test('buildInspectorReadOnlyPayload omits PII, pricing, upsells, and tokens', () => {
    const dto = buildInspectorReadOnlyPayload({
      data: {
        customerEmail: 'owner@bistro.test',
        customerPhone: '9415551234',
        crossSell: { serviceKey: 'mosquito' },
        referral: { code: 'REF' },
        summary: 'Treated kitchen and kept people and pets clear.',
        applications: [{ product: { name: 'Demand CS', epa_reg: '100-1066' }, method: 'crack_crevice' }],
      },
      commercialPartner: {
        auditHeader: { businessName: 'Bayside Bistro LLC', fdacsLicense: 'JB351547' },
        businessAdvisory: 'Keep staff clear until dry.',
        epaSdsPacket: [],
        capa: { readOnly: true, summary: { total: 0, cleared: 0, open: 0, scorePct: 100 }, items: [] },
        facilityStations: null,
      },
    });
    expect(dto.inspectorMode).toBe(true);
    expect(dto.readOnly).toBe(true);
    expect(dto.visitSummary).not.toMatch(/\bpets\b/i);
    const json = JSON.stringify(dto);
    expect(json).not.toContain('owner@bistro.test');
    expect(json).not.toContain('9415551234');
    expect(json).not.toContain('REF');
    expect(json).not.toContain('mosquito');
  });

  test('mintInspectorLink hashes bearer token and caps active links at 5', async () => {
    const inserted = [];
    const revokedIds = [];
    const chain = makeChain({
      then(resolve) {
        return Promise.resolve([{ id: 'old-1' }, { id: 'old-2' }, { id: 'old-3' }, { id: 'old-4' }, { id: 'old-5' }]).then(resolve);
      },
      update: jest.fn((vals) => {
        revokedIds.push(vals);
        return Promise.resolve(1);
      }),
      insert: jest.fn((row) => {
        inserted.push(row);
        return Promise.resolve(1);
      }),
    });
    db.mockImplementation((table) => {
      if (table === 'service_report_inspector_links') return chain;
      throw new Error(`Unexpected table ${table}`);
    });

    const result = await mintInspectorLink(db, 'sr-1');
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(db.raw).toHaveBeenCalledWith('SELECT pg_advisory_xact_lock(hashtext(?))', ['sr-inspector-links:sr-1']);
    expect(result.inspectorToken).toMatch(/^[a-f0-9]{64}$/);
    expect(result.inspectorPath).toBe(`/report/inspector/${result.inspectorToken}`);
    expect(revokedIds).toHaveLength(1);
    expect(inserted).toHaveLength(1);
    expect(inserted[0].token_hash).toBe(hashInspectorToken(result.inspectorToken));
    expect(inserted[0].token_hash).not.toBe(result.inspectorToken);
  });

  test('resolveInspectorLink rejects invalid format pre-DB', async () => {
    expect(await resolveInspectorLink(db, 'not-a-valid-token')).toBeNull();
    expect(db).not.toHaveBeenCalled();
  });

  test('redactRequestUrl redacts 64-hex inspector tokens in API and SPA paths', () => {
    const apiPath = `/api/reports/inspector/${VALID_INSPECTOR_TOKEN}/data`;
    const spaPath = `/report/inspector/${VALID_INSPECTOR_TOKEN}`;
    expect(redactRequestUrl(apiPath)).toBe('/api/reports/inspector/[REDACTED]/data');
    expect(redactRequestUrl(spaPath)).toBe('/report/inspector/[REDACTED]');
  });

  test('POST /reports/:token/inspector-link returns uniform 404 when gate is off and mints when on & commercial', async () => {
    await withServer(async (baseUrl) => {
      const offRes = await fetch(`${baseUrl}/reports/${VALID_REPORT_TOKEN}/inspector-link`, { method: 'POST' });
      expect(offRes.status).toBe(404);
      expect(db).not.toHaveBeenCalled();

      process.env.GATE_COMMERCIAL_REPORT_MODE = 'true';
      db.mockImplementation((table) => {
        if (table === 'service_records') {
          return makeChain({
            first: jest.fn().mockResolvedValue({
              id: 'sr-1',
              customer_id: 'cust-1',
              service_type: 'Quarterly Pest Control',
              report_template_version: 'service_report_v1',
              customer_property_type: 'single_family',
            }),
          });
        }
        return makeChain();
      });
      const resHomeRes = await fetch(`${baseUrl}/reports/${VALID_REPORT_TOKEN}/inspector-link`, { method: 'POST' });
      expect(resHomeRes.status).toBe(404);

      db.mockImplementation((table) => {
        if (table === 'service_records') {
          return makeChain({
            first: jest.fn().mockResolvedValue({
              id: 'sr-comm-1',
              customer_id: 'cust-comm-1',
              service_type: 'Commercial Pest Control',
              report_template_version: 'service_report_v1',
              customer_property_type: 'commercial',
              customer_company_name: 'Bayside Bistro LLC',
            }),
          });
        }
        if (table === 'service_report_inspector_links') {
          return makeChain({
            then(resolve) { return Promise.resolve([]).then(resolve); },
          });
        }
        return makeChain();
      });
      const okRes = await fetch(`${baseUrl}/reports/${VALID_REPORT_TOKEN}/inspector-link`, { method: 'POST' });
      expect(okRes.status).toBe(200);
      const body = await okRes.json();
      expect(body.inspectorPath).toMatch(/^\/report\/inspector\/[a-f0-9]{64}$/);
    });
  });

  test('GET /reports/inspector/:inspectorToken/data enforces privacy headers, uniform 404s, and zero view writes', async () => {
    await withServer(async (baseUrl) => {
      const offRes = await fetch(`${baseUrl}/reports/inspector/${VALID_INSPECTOR_TOKEN}/data`);
      expect(offRes.status).toBe(404);
      expect(offRes.headers.get('cache-control')).toContain('no-store');
      expect(offRes.headers.get('x-robots-tag')).toBe('noindex, nofollow');
      expect(offRes.headers.get('referrer-policy')).toBe('no-referrer');
      expect(db).not.toHaveBeenCalled();

      process.env.GATE_COMMERCIAL_REPORT_MODE = 'true';
      const badRes = await fetch(`${baseUrl}/reports/inspector/short-bad-token/data`);
      expect(badRes.status).toBe(404);
      expect(db).not.toHaveBeenCalled();

      const updateSpy = jest.fn().mockResolvedValue(1);
      const insertSpy = jest.fn().mockResolvedValue(1);
      const tokenHash = crypto.createHash('sha256').update(VALID_INSPECTOR_TOKEN).digest('hex');

      buildReportV1Data.mockResolvedValue({
        reportVersion: 'service_report_v1',
        customerName: 'Bayside Bistro LLC',
        customerEmail: 'secret@bistro.test',
        customerPhone: '9415550000',
        serviceAddress: '1840 Main St, Sarasota, FL',
        serviceDate: '2026-11-29',
        serviceType: 'Commercial Pest Control',
        technicianName: 'Adam',
        applicatorFdacsId: 'JE12345',
        summary: 'Treated loading dock and kept pets away from home.',
        applications: [
          { product: { id: 'p1', name: 'Demand CS', active_ingredient: 'Lambda-cyhalothrin', epa_reg: '100-1066' }, method: 'crack_crevice', applicationArea: 'Kitchen', targets: ['Roaches'] },
        ],
        findings: [
          { title: 'Door sweep gap (1/4 in)', recommendation: 'Install brush sweep', severity: 'moderate' },
        ],
        advisory: { pet_advisory: 'Keep people and pets clear until dry.' },
      });

      db.mockImplementation((table) => {
        if (table === 'service_report_inspector_links') {
          return makeChain({
            first: jest.fn().mockImplementation(() => Promise.resolve({ id: 'lnk-1', service_record_id: 'sr-comm-1', token_hash: tokenHash })),
          });
        }
        if (table === 'service_records') {
          return makeChain({
            first: jest.fn().mockResolvedValue({
              id: 'sr-comm-1',
              customer_id: 'cust-comm-1',
              service_type: 'Commercial Pest Control',
              report_template_version: 'service_report_v1',
              customer_property_type: 'commercial',
              customer_company_name: 'Bayside Bistro LLC',
              report_viewed_at: null,
            }),
            update: updateSpy,
          });
        }
        if (table === 'service_report_events' || table === 'activity_log') {
          return makeChain({ insert: insertSpy });
        }
        return makeChain();
      });

      const okRes = await fetch(`${baseUrl}/reports/inspector/${VALID_INSPECTOR_TOKEN}/data`);
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get('cache-control')).toContain('no-store');
      expect(okRes.headers.get('x-robots-tag')).toBe('noindex, nofollow');
      expect(okRes.headers.get('referrer-policy')).toBe('no-referrer');
      const payload = await okRes.json();
      expect(payload.inspectorMode).toBe(true);
      expect(payload.readOnly).toBe(true);
      expect(payload.auditHeader.businessName).toBe('Bayside Bistro LLC');
      expect(payload.auditHeader.fdacsLicense).toBe('JB351547');
      expect(payload.capa.readOnly).toBe(true);
      expect(payload.capa.items.length).toBe(1);
      expect(JSON.stringify(payload)).not.toContain('secret@bistro.test');
      expect(JSON.stringify(payload)).not.toContain('9415550000');
      expect(updateSpy).not.toHaveBeenCalled();
      expect(insertSpy).not.toHaveBeenCalled();
    });
  });

  test('GET /reports/:token/data with mode=pdf omits commercialPartner even when gate is on', async () => {
    process.env.GATE_COMMERCIAL_REPORT_MODE = 'true';
    buildReportV1Data.mockResolvedValue({
      reportVersion: 'service_report_v1',
      customerName: 'Bayside Bistro LLC',
      serviceAddress: '1840 Main St',
      applications: [],
    });
    db.mockImplementation((table) => {
      if (table === 'service_records') {
        return makeChain({
          first: jest.fn().mockResolvedValue({
            id: 'sr-comm-1',
            customer_id: 'cust-comm-1',
            service_type: 'Commercial Pest Control',
            report_template_version: 'service_report_v1',
            customer_property_type: 'commercial',
            customer_company_name: 'Bayside Bistro LLC',
          }),
        });
      }
      return makeChain();
    });

    await withServer(async (baseUrl) => {
      const pdfRes = await fetch(`${baseUrl}/reports/${VALID_REPORT_TOKEN}/data?mode=pdf`);
      expect(pdfRes.status).toBe(200);
      const payload = await pdfRes.json();
      expect(payload.commercialPartner).toBeUndefined();
    });
  });

  test('Codex regression guards: catalogId EPA lookup, full customerCopyViolations guard, completed-work CAPA exclusion, and null station status', async () => {
    // 1. catalogId lookup in buildEpaSdsPacket
    const catalogMap = new Map([
      ['cat-42', {
        id: 'cat-42',
        name: 'Advion Cockroach Gel',
        active_ingredient: 'Indoxacarb',
        epa_reg_number: '100-1484',
        label_url: 'https://labels.example.com/advion.pdf',
        sds_url: 'https://sds.example.com/advion.pdf',
        signal_word: 'Caution',
      }],
    ]);
    const epaRows = buildEpaSdsPacket({
      applications: [{ product: { catalogId: 'cat-42', name: 'Advion Cockroach Gel' }, applicationArea: 'Prep line' }],
      catalogById: catalogMap,
    });
    expect(epaRows[0]).toMatchObject({
      epaReg: '100-1484',
      labelUrl: 'https://labels.example.com/advion.pdf',
      sdsUrl: 'https://sds.example.com/advion.pdf',
    });

    // 2. Full customerCopyViolations guard strips access codes and unconditional safety claims from commercial CAPA
    const leakedCapa = buildCommercialCapaItems({
      persistedRows: [
        { id: 'bad-1', title: 'Gate code is 1234. This pesticide is safe.', detail: 'Call guard', status: 'open' },
        { id: 'good-1', title: 'Replace loading dock door sweep', detail: '1/4 inch daylight gap at south bay', status: 'open' },
      ],
    });
    expect(leakedCapa.items.map((i) => i.id)).toEqual(['good-1']);
    expect(JSON.stringify(leakedCapa)).not.toContain('1234');
    expect(JSON.stringify(leakedCapa)).not.toMatch(/\bsafe\b/i);

    // 3. Completed-work fields (sanitation_areas / sanitation_work_completed) never emit open CAPA items
    const derivedCompleted = buildCommercialCapaItems({
      data: {
        typedReport: {
          findings: [
            { fieldKey: 'sanitation_areas', customerLabel: 'Areas serviced', customerValueParts: ['Attic', 'Kitchen'] },
            { fieldKey: 'sanitation_work_completed', customerLabel: 'Work completed', customerValueParts: ['Removed droppings'] },
            { fieldKey: 'sanitation_limitations', customerLabel: 'Limitations', customerValueParts: ['No limitations'] },
            { fieldKey: 'structural_entry_points', customerLabel: 'Entry points', customerValueParts: ['Utility pipe sleeve gap'] },
          ],
        },
      },
    });
    expect(derivedCompleted.items.map((i) => i.title)).toEqual(['Limitations', 'Utility pipe sleeve gap']);
    expect(derivedCompleted.summary).toMatchObject({ total: 2, cleared: 1, open: 1 });

    // 4. Unknown / null station check preserves not_checked instead of declaring Clear / all clear
    const uncheckedOverview = buildFacilityStationOverview({
      program: 'rodent',
      stations: [
        { id: '1', number: 1, label: 'Dock A', status: null },
        { id: '2', number: 2, label: 'Dock B', status: 'ok' },
      ],
    });
    expect(uncheckedOverview.notCheckedCount).toBe(1);
    expect(uncheckedOverview.summaryLine).not.toMatch(/all clear/i);
    expect(uncheckedOverview.stations.map((s) => s.status)).toEqual(['not_checked', 'ok']);
    expect(uncheckedOverview.stations[0].statusLabel).toBe('Not Checked This Visit');

    // 5. Trapping initialSetup preserves Set This Visit instead of Clear / all clear
    const setupOverview = buildFacilityStationOverview({
      program: 'trapping',
      initialSetup: true,
      stations: [
        { id: 't1', number: 1, label: 'Prep Corner', status: 'ok' },
        { id: 't2', number: 2, label: 'Dry Storage', status: 'ok' },
      ],
    });
    expect(setupOverview.initialSetup).toBe(true);
    expect(setupOverview.summaryLine).toBe('2 traps placed this visit');
    expect(setupOverview.stations.map((s) => s.statusLabel)).toEqual(['Set This Visit', 'Set This Visit']);

    const disputedSetupOverview = buildFacilityStationOverview({
      program: 'trapping',
      initialSetup: true,
      setupCountVerified: false,
      stations: [
        { id: 't1', number: 1, label: 'Prep Corner', status: 'ok' },
        { id: 't2', number: 2, label: 'Dry Storage', status: 'ok' },
      ],
    });
    expect(disputedSetupOverview.setupCountVerified).toBe(false);
    expect(disputedSetupOverview.summaryLine).toBe('Traps placed this visit.');
    expect(disputedSetupOverview.summaryLine).not.toMatch(/^\d/);

    // 6. remaining_concerns emits open CAPAs unless "No remaining concerns observed"
    const remainingConcernsOpen = buildCommercialCapaItems({
      data: {
        typedReport: {
          findings: [
            {
              fieldKey: 'remaining_concerns',
              customerLabel: 'Remaining concerns',
              customerValueParts: ['Structural repair needed by others', 'Moisture / sanitation concern'],
            },
          ],
        },
      },
    });
    expect(remainingConcernsOpen.summary).toMatchObject({ total: 2, cleared: 0, open: 2 });

    const remainingConcernsClear = buildCommercialCapaItems({
      data: {
        typedReport: {
          findings: [
            {
              fieldKey: 'remaining_concerns',
              customerLabel: 'Remaining concerns',
              customerValueParts: ['No remaining concerns observed'],
            },
          ],
        },
      },
    });
    expect(remainingConcernsClear.summary).toMatchObject({ total: 1, cleared: 1, open: 0, scorePct: 100 });

    // 7. entry_points_addressed is completed exclusion work, not an open CAPA
    const addressedExclusion = buildCommercialCapaItems({
      data: {
        typedReport: {
          findings: [
            { fieldKey: 'entry_points_addressed', customerLabel: 'Entry points addressed', customerValueParts: ['Garage door gaps'] },
            { fieldKey: 'remaining_concerns', customerLabel: 'Remaining concerns', customerValueParts: ['No remaining concerns observed'] },
          ],
        },
      },
    });
    expect(addressedExclusion.items.map((i) => i.title)).toEqual(['Remaining concerns']);
    expect(addressedExclusion.summary).toMatchObject({ total: 1, cleared: 1, open: 0, scorePct: 100 });

    // 8. Partial station coverage preserves full summary.total denominator and avoids all clear
    const partialOverview = buildFacilityStationOverview({
      program: 'rodent',
      summary: { total: 14, checked: 12, activity: 0 },
      stations: Array.from({ length: 12 }, (_, idx) => ({
        id: `s-${idx + 1}`,
        number: idx + 1,
        label: `Perimeter ${idx + 1}`,
        status: 'ok',
      })),
    });
    expect(partialOverview).toMatchObject({ total: 14, checkedCount: 12, notCheckedCount: 2 });
    expect(partialOverview.summaryLine).toContain('12 of 14 facility stations checked');
    expect(partialOverview.summaryLine).not.toMatch(/all clear/i);

    // 9. Round 6 guards: sanitize station labels in overview and inspector map, and collect non-internal companion CAPA findings
    const unsafeStationMap = {
      available: true,
      program: 'rodent',
      summary: { total: 1, checked: 1, activity: 0 },
      stations: [{ id: 's7', number: 7, label: 'Gate code is 1234', status: 'ok', notes: 'All normal' }],
      image: { url: '/api/reports/x/map.svg', width: 640, height: 340 },
    };
    const sanitizedOverview = buildFacilityStationOverview(unsafeStationMap);
    expect(sanitizedOverview.stations[0].label).toBe('Station #7');
    expect(JSON.stringify(sanitizedOverview)).not.toContain('1234');

    const sanitizedInspectorDto = buildInspectorReadOnlyPayload({
      data: { stationMap: unsafeStationMap, applications: [] },
      commercialPartner: {
        auditHeader: { businessName: 'Bayside Bistro LLC', fdacsLicense: 'JB351547' },
        businessAdvisory: 'Keep staff clear.',
        epaSdsPacket: [],
        capa: { readOnly: true, summary: { total: 0, cleared: 0, open: 0, scorePct: 100 }, items: [] },
        facilityStations: sanitizedOverview,
      },
    });
    expect(sanitizedInspectorDto.stationMap.stations[0].label).toBe('Station #7');
    expect(JSON.stringify(sanitizedInspectorDto)).not.toContain('1234');

    const companionCapa = buildCommercialCapaItems({
      data: {
        companionReports: [
          {
            type: 'rodent_exclusion',
            internalOnly: false,
            findings: [{ fieldKey: 'structural_entry_points', customerLabel: 'Entry points', customerValueParts: ['Garage door gaps'] }],
          },
          {
            type: 'rodent_sanitation',
            internalOnly: true,
            findings: [{ fieldKey: 'sanitation_limitations', customerLabel: 'Internal limit', customerValueParts: ['Hidden attic item'] }],
          },
        ],
      },
    });
    expect(companionCapa.items.map((i) => i.title)).toEqual(['Garage door gaps']);
    expect(companionCapa.summary).toMatchObject({ total: 1, cleared: 0, open: 1 });

    // 10. Round 7 guards: applicationArea sanitization in EPA packet & inspector DTO, plus canonical 'No' negative finding clearance
    const unsafeApps = [
      {
        product: { id: 'p-area', name: 'Demand CS', epa_reg: '100-1066' },
        applicationArea: 'Storage room. Gate code is 1234',
        targets: ['Cockroaches', 'Gate code 9999'],
      },
    ];
    const safeEpaRows = buildEpaSdsPacket({ applications: unsafeApps });
    expect(safeEpaRows[0].applicationArea).toBeNull();
    const safeInspectorApps = buildInspectorReadOnlyPayload({
      data: { applications: unsafeApps },
      commercialPartner: {
        auditHeader: { businessName: 'Bayside Bistro LLC', fdacsLicense: 'JB351547' },
        businessAdvisory: 'Keep staff clear.',
        epaSdsPacket: safeEpaRows,
        capa: { readOnly: true, summary: { total: 0, cleared: 0, open: 0, scorePct: 100 }, items: [] },
        facilityStations: null,
      },
    });
    expect(JSON.stringify(safeInspectorApps)).not.toContain('1234');
    expect(JSON.stringify(safeInspectorApps)).not.toContain('9999');

    const negativeCanonicalCapa = buildCommercialCapaItems({
      data: {
        typedReport: {
          findings: [
            {
              fieldKey: 'sanitation_issue',
              value: 'No',
              customerLabel: 'Sanitation check',
              customerValueLabel: 'No sanitation concerns noted today',
              customerValueParts: ['No sanitation concerns noted today'],
            },
            {
              fieldKey: 'entry_points_observed',
              value: 'No',
              customerLabel: 'Entry point check',
              customerValueLabel: 'No obvious entry points observed today',
              customerValueParts: ['No obvious entry points observed today'],
            },
          ],
        },
      },
    });
    expect(negativeCanonicalCapa.summary).toMatchObject({ total: 2, cleared: 2, open: 0, scorePct: 100 });
  });

  test('Codex round 2 guards: dark routes reject 404 before rate limiters, inspector-link is limited at 5/min, and inspector reads skip narrative generation', async () => {
    delete process.env.GATE_COMMERCIAL_REPORT_MODE;
    const darkToken = 'd'.repeat(32);
    const darkInspector = 'e'.repeat(64);
    await withServer(async (baseUrl) => {
      for (let i = 0; i < 22; i += 1) {
        const res = await fetch(`${baseUrl}/reports/inspector/${darkInspector}/data`);
        expect(res.status).toBe(404);
      }
      const darkMint = await fetch(`${baseUrl}/reports/${darkToken}/inspector-link`, { method: 'POST' });
      expect(darkMint.status).toBe(404);
    });

    process.env.GATE_COMMERCIAL_REPORT_MODE = 'true';
    const rateLimitedToken = 'b'.repeat(32);
    buildReportV1Data.mockResolvedValue({
      reportVersion: 'service_report_v1',
      customerName: 'Bayside Bistro LLC',
      serviceAddress: '1840 Main St',
      applications: [],
    });
    db.mockImplementation((table) => {
      if (table === 'service_records') {
        return makeChain({
          first: jest.fn().mockResolvedValue({
            id: 'sr-comm-rl',
            customer_id: 'cust-comm-rl',
            service_type: 'Commercial Pest Control',
            report_template_version: 'service_report_v1',
            customer_property_type: 'commercial',
            customer_company_name: 'Bayside Bistro LLC',
          }),
        });
      }
      if (table === 'service_report_inspector_links') {
        return makeChain({
          first: jest.fn().mockResolvedValue({ id: 'link-rl', service_record_id: 'sr-comm-rl' }),
        });
      }
      return makeChain();
    });

    await withServer(async (baseUrl) => {
      const inspRes = await fetch(`${baseUrl}/reports/inspector/${VALID_INSPECTOR_TOKEN}/data`);
      expect(inspRes.status).toBe(200);
      expect(buildReportV1Data).toHaveBeenCalledWith(
        expect.any(Object),
        '',
        expect.any(Function),
        expect.objectContaining({ skipNarrativeGeneration: true, preview: true }),
      );

      for (let i = 0; i < 5; i += 1) {
        const res = await fetch(`${baseUrl}/reports/${rateLimitedToken}/inspector-link`, { method: 'POST' });
        expect(res.status).toBe(200);
      }
      const sixth = await fetch(`${baseUrl}/reports/${rateLimitedToken}/inspector-link`, { method: 'POST' });
      expect(sixth.status).toBe(429);
    });
  });

  test('buildCommercialCapaItems merges partial persisted rows with derived items and never inflates verified audit readiness', () => {
    const longTitle = `Replace loading dock brush sweep ${'x'.repeat(210)}`;
    const merged = buildCommercialCapaItems({
      persistedRows: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          category: 'structural',
          title: longTitle.slice(0, 200),
          detail: '1/4 in daylight gap',
          status: 'manager_marked_fixed',
          manager_name: 'Maria\nLopez',
          manager_role: 'General\tManager',
          manager_marked_at: '2026-12-03T10:00:00Z',
        },
      ],
      data: {
        typedReport: {
          findings: [
            { fieldKey: 'sanitation_issue', customerLabel: 'Sanitation', customerValueLabel: 'None observed' },
            { fieldKey: 'conducive_conditions', customerLabel: 'Conducive conditions', customerValueParts: [longTitle, 'Dumpster pad grease buildup'] },
          ],
        },
      },
    });
    expect(merged.items).toHaveLength(3);
    expect(merged.items[0]).toMatchObject({
      id: '11111111-1111-4111-8111-111111111111',
      status: 'manager_marked_fixed',
      managerName: 'Maria Lopez',
      managerRole: 'General Manager',
    });
    expect(merged.summary).toMatchObject({
      total: 3,
      cleared: 1,
      managerMarkedFixed: 1,
      open: 1,
      scorePct: 33,
    });

    const pendingOnly = buildCommercialPartnerPayload({
      data: { customerName: 'Bayside Bistro LLC', applications: [] },
      service: { id: 'sr-pending', service_type: 'Commercial Pest Control' },
      customer: { property_type: 'commercial', company_name: 'Bayside Bistro LLC' },
      persistedCapaRows: [
        { id: 'c-pend', category: 'sanitation', title: 'Clean floor drain', status: 'manager_marked_fixed', manager_name: 'Maria', manager_role: 'GM' },
      ],
      mode: 'live',
      gateLive: true,
    });
    expect(pendingOnly.capa.summary).toMatchObject({ total: 1, cleared: 0, managerMarkedFixed: 1, open: 0, scorePct: 0 });
    expect(pendingOnly.auditHeader.statusLabel).toBe('Pending Waves Verification');
  });

  test('GET /reports/:token/data layers canManage strictly for owning holder/contact and keeps inspector & PDF read-only', async () => {
    const prevContactGate = process.env.GATE_CONTACT_LOGIN;
    process.env.GATE_COMMERCIAL_REPORT_MODE = 'true';
    process.env.GATE_CONTACT_LOGIN = 'true';
    try {
      const reportToken = '1a2b3c4d5e6f708192a3b4c5d6e7f809';
      const inspectorToken = 'f'.repeat(64);
      const ownerCustomer = {
        id: 'cust-owner',
        account_id: 'acct-bistro',
        is_primary_profile: true,
        active: true,
        first_name: 'Maria',
        last_name: 'Lopez',
        contact_role: 'general_manager',
        phone: '+19415550100',
        service_contacts_consent_at: '2026-10-01T00:00:00Z',
        service_contact_name: 'Carlos Vega',
        service_contact_phone: '+19415550200',
        service_contact_role: 'facility_manager',
        service_contact2_name: 'Tina Tenant',
        service_contact2_phone: '+19415550300',
        service_contact2_role: 'tenant',
      };
      const siblingHolder = {
        id: 'cust-sibling',
        account_id: 'acct-bistro',
        active: true,
        first_name: 'Owner',
        last_name: 'Group',
        contact_role: 'owner',
      };
      const otherCustomer = { id: 'cust-other', account_id: 'acct-other', active: true, first_name: 'Other', last_name: 'User' };
      const customersById = { [ownerCustomer.id]: ownerCustomer, [siblingHolder.id]: siblingHolder, [otherCustomer.id]: otherCustomer };

      buildReportV1Data.mockResolvedValue({
        reportVersion: 'service_report_v1',
        customerName: 'Bayside Bistro LLC',
        serviceAddress: '1840 Main St, Sarasota, FL',
        serviceDate: '2026-12-03',
        serviceType: 'Commercial Pest Control',
        applications: [],
        findings: [
          { title: 'Door sweep gap (1/4 in)', recommendation: 'Install brush sweep', severity: 'moderate' },
          { title: 'Sanitation check clear', severity: 'clear' },
        ],
      });

      let activeFamilyId = 'fam-live';
      db.mockImplementation((table) => {
        if (table === 'service_records') {
          return makeChain({
            first: jest.fn().mockResolvedValue({
              id: 'sr-layer-1',
              customer_id: ownerCustomer.id,
              customer_account_id: 'acct-bistro',
              service_type: 'Commercial Pest Control',
              report_template_version: 'service_report_v1',
              customer_property_type: 'commercial',
              customer_company_name: 'Bayside Bistro LLC',
            }),
          });
        }
        if (table === 'customers') {
          let whereArg = {};
          const chain = makeChain({
            where: jest.fn((arg) => { whereArg = { ...whereArg, ...(arg || {}) }; return chain; }),
            first: jest.fn(async () => customersById[whereArg.id] || null),
          });
          return chain;
        }
        if (table === 'customer_refresh_tokens') {
          let whereArg = {};
          const chain = makeChain({
            where: jest.fn((arg) => { whereArg = { ...whereArg, ...(arg || {}) }; return chain; }),
            first: jest.fn(async () => (whereArg.family_id === activeFamilyId ? { family_id: activeFamilyId } : null)),
          });
          return chain;
        }
        if (table === 'service_report_inspector_links') {
          return makeChain({ first: jest.fn().mockResolvedValue({ id: 'lnk-i', service_record_id: 'sr-layer-1' }) });
        }
        return makeChain();
      });

      await withServer(async (baseUrl) => {
        const ipHdr = { 'x-forwarded-for': '198.51.100.11' };
        // 1. Anonymous viewer -> read-only
        const anon = await (await fetch(`${baseUrl}/reports/${reportToken}/data`, { headers: ipHdr })).json();
        expect(anon.commercialPartner.capa.canManage).toBe(false);
        expect(anon.commercialPartner.capa.readOnly).toBe(true);
        expect(anon.commercialPartner.capa.viewerDefaults).toBeUndefined();

        // 2. Wrong customer -> read-only
        const otherJwt = generateToken(otherCustomer.id, otherCustomer.account_id);
        const wrong = await (await fetch(`${baseUrl}/reports/${reportToken}/data`, {
          headers: { ...ipHdr, Authorization: `Bearer ${otherJwt}` },
        })).json();
        expect(wrong.commercialPartner.capa.canManage).toBe(false);
        expect(wrong.commercialPartner.capa.viewerDefaults).toBeUndefined();

        // 3. Owning holder -> interactive with defaults, verified_cleared locked
        const ownerJwt = generateToken(ownerCustomer.id, ownerCustomer.account_id);
        const owned = await (await fetch(`${baseUrl}/reports/${reportToken}/data`, {
          headers: { ...ipHdr, Authorization: `Bearer ${ownerJwt}` },
        })).json();
        expect(owned.commercialPartner.capa.canManage).toBe(true);
        expect(owned.commercialPartner.capa.readOnly).toBe(false);
        expect(owned.commercialPartner.capa.viewerDefaults).toEqual({ managerName: 'Maria Lopez', managerRole: 'General Manager' });
        const openItem = owned.commercialPartner.capa.items.find((i) => i.status === 'open');
        const clearItem = owned.commercialPartner.capa.items.find((i) => i.status === 'verified_cleared');
        expect(openItem.readOnly).toBe(false);
        expect(clearItem.readOnly).toBe(true);

        // 4. Sibling holder under same account_id -> interactive
        const siblingJwt = generateToken(siblingHolder.id, siblingHolder.account_id);
        const sib = await (await fetch(`${baseUrl}/reports/${reportToken}/data`, {
          headers: { ...ipHdr, Authorization: `Bearer ${siblingJwt}` },
        })).json();
        expect(sib.commercialPartner.capa.canManage).toBe(true);

        // 5. Authorized contact session -> interactive
        const contactJwt = generateToken(ownerCustomer.id, ownerCustomer.account_id, 'fam-live', { contactKey: '9415550200' });
        const contactRes = await (await fetch(`${baseUrl}/reports/${reportToken}/data`, {
          headers: { ...ipHdr, Authorization: `Bearer ${contactJwt}` },
        })).json();
        expect(contactRes.commercialPartner.capa.canManage).toBe(true);
        expect(contactRes.commercialPartner.capa.viewerDefaults).toEqual({ managerName: 'Carlos Vega', managerRole: 'Facility Manager' });

        // 6. Withheld tenant contact -> read-only
        const tenantJwt = generateToken(ownerCustomer.id, ownerCustomer.account_id, 'fam-live', { contactKey: '9415550300' });
        const tenantRes = await (await fetch(`${baseUrl}/reports/${reportToken}/data`, {
          headers: { ...ipHdr, Authorization: `Bearer ${tenantJwt}` },
        })).json();
        expect(tenantRes.commercialPartner.capa.canManage).toBe(false);

        // 7. Revoked contact session -> read-only
        activeFamilyId = 'fam-other';
        const revokedRes = await (await fetch(`${baseUrl}/reports/${reportToken}/data`, {
          headers: { ...ipHdr, Authorization: `Bearer ${contactJwt}` },
        })).json();
        expect(revokedRes.commercialPartner.capa.canManage).toBe(false);

        // 8. Inspector route ALWAYS strictly read-only even with owner Bearer JWT
        const insp = await (await fetch(`${baseUrl}/reports/inspector/${inspectorToken}/data`, {
          headers: { ...ipHdr, Authorization: `Bearer ${ownerJwt}` },
        })).json();
        expect(insp.inspectorMode).toBe(true);
        expect(insp.readOnly).toBe(true);
        expect(insp.capa.canManage).toBe(false);
        expect(insp.capa.readOnly).toBe(true);
        expect(insp.capa.viewerDefaults).toBeUndefined();

        // 9. mode=pdf omits commercialPartner even with owner Bearer JWT
        const pdfPayload = await (await fetch(`${baseUrl}/reports/${reportToken}/data?mode=pdf`, {
          headers: { ...ipHdr, Authorization: `Bearer ${ownerJwt}` },
        })).json();
        expect(pdfPayload.commercialPartner).toBeUndefined();
      });
    } finally {
      if (prevContactGate === undefined) delete process.env.GATE_CONTACT_LOGIN;
      else process.env.GATE_CONTACT_LOGIN = prevContactGate;
    }
  });

  test('POST /reports/:token/capa enforces auth, ownership, validation, lock order, derived materialization, double-click safety, undo, 409 lock, and rate limit', async () => {
    const ownerCustomer = { id: 'cust-cap', account_id: 'acct-cap', is_primary_profile: true, active: true, first_name: 'Maria', last_name: 'Lopez', contact_role: 'general_manager' };
    const otherCustomer = { id: 'cust-stranger', account_id: 'acct-stranger', active: true, first_name: 'Sam', last_name: 'Stranger' };
    const ownerJwt = generateToken(ownerCustomer.id, ownerCustomer.account_id);
    const otherJwt = generateToken(otherCustomer.id, otherCustomer.account_id);
    const expiredJwt = jwt.sign({ customerId: ownerCustomer.id, accountId: ownerCustomer.account_id }, config.jwt.secret, { expiresIn: '-1s' });

    await withServer(async (baseUrl) => {
      const postCapa = (tok, body, { auth = null, ip = '198.51.100.21', pathSuffix = 'capa' } = {}) => fetch(
        `${baseUrl}/reports/${tok}/${pathSuffix}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-forwarded-for': ip,
            ...(auth ? { Authorization: `Bearer ${auth}` } : {}),
          },
          body: JSON.stringify(body),
        },
      );

      // Dark gate off -> uniform 404 before DB or limiters
      const darkToken = 'aa11bb22cc33dd44ee55ff6677889900';
      const darkRes = await postCapa(darkToken, { itemId: 'x', action: 'undo' });
      expect(darkRes.status).toBe(404);
      expect(darkRes.headers.get('cache-control')).toContain('no-store');
      expect(darkRes.headers.get('x-robots-tag')).toBe('noindex, nofollow');
      expect(db).not.toHaveBeenCalled();

      process.env.GATE_COMMERCIAL_REPORT_MODE = 'true';

      // Auth refusals (401 / 401 TOKEN_EXPIRED)
      const tokenAuth = '11223344556677889900aabbccddeeff';
      const noAuth = await postCapa(tokenAuth, { itemId: 'x', action: 'undo' });
      expect(noAuth.status).toBe(401);
      const expRes = await postCapa(tokenAuth, { itemId: 'x', action: 'undo' }, { auth: expiredJwt });
      expect(expRes.status).toBe(401);
      expect((await expRes.json()).code).toBe('TOKEN_EXPIRED');

      // In-memory stateful CAPA store to prove materialization, double-click dedupe, undo, lock order & 409
      const capaStore = [];
      let nextUuid = 1;
      const lockOrder = [];
      let insertCount = 0;
      let updateCount = 0;

      const baseFindings = [
        { fieldKey: 'sanitation_issue', customerLabel: 'Sanitation check', customerValueLabel: 'None observed' },
        { fieldKey: 'conducive_conditions', customerLabel: 'Conducive conditions', customerValueParts: ['Loading dock door sweep gap (1/4 in)', 'Dumpster area grease buildup'] },
      ];
      const derivedSeed = deriveCapaFromVisit({ data: { typedReport: { findings: baseFindings } } });
      const dockDerivedId = derivedSeed.find((i) => i.title.includes('Loading dock')).id;
      const clearDerivedId = derivedSeed.find((i) => i.status === 'verified_cleared').id;
      // Derived IDs are content-bound hashes — reordering findings preserves exact ID binding
      const reorderedSeed = deriveCapaFromVisit({
        data: {
          typedReport: {
            findings: [
              { fieldKey: 'conducive_conditions', customerLabel: 'Conducive conditions', customerValueParts: ['Dumpster area grease buildup', 'Loading dock door sweep gap (1/4 in)'] },
              { fieldKey: 'sanitation_issue', customerLabel: 'Sanitation check', customerValueLabel: 'None observed' },
            ],
          },
        },
      });
      expect(dockDerivedId).toMatch(/^derived:[a-f0-9]{16}$/);
      expect(reorderedSeed.find((i) => i.title.includes('Loading dock')).id).toBe(dockDerivedId);

      buildReportV1Data.mockResolvedValue({
        reportVersion: 'service_report_v1',
        customerName: 'Bayside Bistro LLC',
        applications: [],
        typedReport: { findings: baseFindings },
      });

      const wireStatefulDb = ({ commercial = true } = {}) => {
        db.mockImplementation((table) => {
          if (table === 'customers') {
            let whereArg = {};
            const chain = makeChain({
              where: jest.fn((arg) => { whereArg = { ...whereArg, ...(arg || {}) }; return chain; }),
              forShare: jest.fn(() => { lockOrder.push('customers:forShare'); return chain; }),
              first: jest.fn(async () => (whereArg.id === ownerCustomer.id ? ownerCustomer : (whereArg.id === otherCustomer.id ? otherCustomer : null))),
            });
            return chain;
          }
          if (table === 'service_records') {
            const chain = makeChain({
              forUpdate: jest.fn(() => { lockOrder.push('service_records:forUpdate'); return chain; }),
              first: jest.fn().mockResolvedValue({
                id: 'sr-capa-1',
                customer_id: ownerCustomer.id,
                customer_account_id: ownerCustomer.account_id,
                service_type: commercial ? 'Commercial Pest Control' : 'Quarterly Pest Control',
                report_template_version: 'service_report_v1',
                customer_property_type: commercial ? 'commercial' : 'single_family',
                customer_company_name: commercial ? 'Bayside Bistro LLC' : null,
              }),
            });
            return chain;
          }
          if (table === 'commercial_capa_items') {
            let whereArg = {};
            const chain = makeChain({
              where: jest.fn((arg) => { whereArg = { ...whereArg, ...(arg || {}) }; return chain; }),
              insert: jest.fn(async (rows) => {
                insertCount += 1;
                const list = Array.isArray(rows) ? rows : [rows];
                list.forEach((r) => capaStore.push({ id: `00000000-0000-4000-8000-00000000000${nextUuid++}`, ...r }));
                return list.length;
              }),
              update: jest.fn(async (patch) => {
                updateCount += 1;
                const row = capaStore.find((r) => r.id === whereArg.id
                  && r.service_record_id === whereArg.service_record_id
                  && (!whereArg.status || r.status === whereArg.status));
                if (row) {
                  Object.assign(row, {
                    ...patch,
                    manager_marked_at: patch.manager_marked_at instanceof Date ? patch.manager_marked_at.toISOString() : patch.manager_marked_at,
                  });
                }
                return row ? 1 : 0;
              }),
              then(resolve, reject) {
                return Promise.resolve(capaStore.map((r) => ({ ...r }))).then(resolve, reject);
              },
            });
            return chain;
          }
          return makeChain();
        });
      };

      wireStatefulDb({ commercial: true });

      // Wrong customer -> uniform 404 (no existence oracle)
      const wrongTok = '22223333444455556666777788889999';
      const wrongRes = await postCapa(wrongTok, { itemId: dockDerivedId, action: 'mark_fixed', managerName: 'Sam', managerRole: 'GM' }, { auth: otherJwt, ip: '198.51.100.22' });
      expect(wrongRes.status).toBe(404);

      // Non-commercial report -> uniform 404
      wireStatefulDb({ commercial: false });
      const resHome = await postCapa(wrongTok, { itemId: dockDerivedId, action: 'mark_fixed', managerName: 'Maria', managerRole: 'GM' }, { auth: ownerJwt, ip: '198.51.100.22' });
      expect(resHome.status).toBe(404);

      // Validation errors -> 400
      wireStatefulDb({ commercial: true });
      const valTok = '33334444555566667777888899990000';
      expect((await postCapa(valTok, { itemId: dockDerivedId, action: 'delete_all' }, { auth: ownerJwt, ip: '198.51.100.23' })).status).toBe(400);
      expect((await postCapa(valTok, { itemId: dockDerivedId, action: 'mark_fixed', managerName: '   ', managerRole: 'GM' }, { auth: ownerJwt, ip: '198.51.100.23' })).status).toBe(400);
      expect((await postCapa(valTok, { itemId: dockDerivedId, action: 'mark_fixed', managerName: 'Maria', managerRole: 'R'.repeat(81) }, { auth: ownerJwt, ip: '198.51.100.23' })).status).toBe(400);

      // Manager-entered text screened through customerCopyViolations before storage and on projection
      expect((await postCapa(valTok, { itemId: dockDerivedId, action: 'mark_fixed', managerName: 'Gate code 1234', managerRole: 'GM' }, { auth: ownerJwt, ip: '198.51.100.23' })).status).toBe(400);
      expect((await postCapa(valTok, { itemId: dockDerivedId, action: 'mark_fixed', managerName: 'Maria', managerRole: 'This pesticide is safe' }, { auth: ownerJwt, ip: '198.51.100.23' })).status).toBe(400);
      const projectedUnsafe = buildCommercialCapaItems({
        persistedRows: [{ id: 'u1', title: 'Replace sweep', status: 'manager_marked_fixed', manager_name: 'Gate code 9999', manager_role: 'Food Safety Manager', manager_marked_at: '2026-12-03T12:00:00Z' }],
      });
      expect(projectedUnsafe.items[0].managerName).toBeNull();
      expect(projectedUnsafe.items[0].managerRole).toBe('Food Safety Manager');

      // 409 on derived verified_cleared BEFORE any materialization inserts!
      const lockTok = '44445555666677778888999900001111';
      const clearDerivedRes = await postCapa(lockTok, { itemId: clearDerivedId, action: 'undo' }, { auth: ownerJwt, ip: '198.51.100.24' });
      expect(clearDerivedRes.status).toBe(409);
      expect(capaStore).toHaveLength(0);
      expect(insertCount).toBe(0);
      expect(updateCount).toBe(0);

      // Mark ONE derived item fixed -> locks customers -> service_records, materializes ALL 3 items, keeps sibling open item!
      lockOrder.length = 0;
      const flowTok = '55556666777788889999000011112222';
      const markRes = await postCapa(flowTok, {
        itemId: dockDerivedId,
        action: 'mark_fixed',
        managerName: 'Maria\x00 Lopez',
        managerRole: 'General\nManager',
      }, { auth: ownerJwt, ip: '198.51.100.25' });
      expect(markRes.status).toBe(200);
      expect(lockOrder).toEqual(['customers:forShare', 'service_records:forUpdate']);
      // Verify locked service_records SELECT never references nonexistent `recommendations` column
      const srCalls = db.mock.results
        .map((r) => r.value)
        .filter((v) => v && typeof v.forUpdate === 'function' && v.forUpdate.mock?.calls?.length > 0);
      const lockedSelectCols = srCalls.flatMap((c) => c.first.mock.calls.flat());
      expect(lockedSelectCols).not.toContain('recommendations');
      expect(lockedSelectCols).toContain('technician_notes');
      expect(capaStore).toHaveLength(1);
      expect(insertCount).toBe(1);
      const markBody = await markRes.json();
      expect(markBody.capa.canManage).toBe(true);
      expect(markBody.capa.summary).toMatchObject({ total: 3, cleared: 1, managerMarkedFixed: 1, open: 1, scorePct: 33 });
      const markedRow = markBody.capa.items.find((i) => i.title.includes('Loading dock'));
      expect(markedRow).toMatchObject({
        status: 'manager_marked_fixed',
        managerName: 'Maria Lopez',
        managerRole: 'General Manager',
      });
      expect(typeof markedRow.managerMarkedAt).toBe('string');
      expect(Number.isNaN(Date.parse(markedRow.managerMarkedAt))).toBe(false);
      expect(markBody.capa.items.some((i) => i.title.includes('Dumpster area'))).toBe(true);

      // Untouched sibling findings stay live-derived: if technician later changes Sanitation check from clear to open, inspector/report sees open (never stale Verified Clear)
      const correctedCapa = buildCommercialCapaItems({
        persistedRows: capaStore,
        data: {
          typedReport: {
            findings: [
              { fieldKey: 'sanitation_issue', customerLabel: 'Sanitation check', customerValueLabel: 'Grease buildup under sink' },
              { fieldKey: 'conducive_conditions', customerLabel: 'Conducive conditions', customerValueParts: ['Loading dock door sweep gap (1/4 in)', 'Dumpster area grease buildup'] },
            ],
          },
        },
      });
      expect(correctedCapa.items.find((i) => i.title.includes('Grease buildup under sink'))?.status).toBe('open');
      expect(correctedCapa.items.some((i) => i.status === 'verified_cleared')).toBe(false);
      expect(correctedCapa.summary).toMatchObject({ total: 3, cleared: 0, managerMarkedFixed: 1, open: 2, scorePct: 0 });

      // Concurrent double-click by SAME manager with stale derived itemId -> zero duplicate inserts, ZERO update overwrite (original timestamp preserved)!
      const updatesBeforeRetry = updateCount;
      const dupRes = await postCapa(flowTok, { itemId: dockDerivedId, action: 'mark_fixed', managerName: 'Maria Lopez', managerRole: 'General Manager' }, { auth: ownerJwt, ip: '198.51.100.25' });
      expect(dupRes.status).toBe(200);
      expect(capaStore).toHaveLength(1);
      expect(insertCount).toBe(1);
      expect(updateCount).toBe(updatesBeforeRetry);

      // Different manager submitting stale mark_fixed form -> 409 conflict, preserves original signer!
      const secondMgrRes = await postCapa(flowTok, { itemId: markedRow.id, action: 'mark_fixed', managerName: 'Carlos Vega', managerRole: 'Kitchen Manager' }, { auth: ownerJwt, ip: '198.51.100.25' });
      expect(secondMgrRes.status).toBe(409);
      expect(updateCount).toBe(updatesBeforeRetry);

      // P0 locked re-authorization: if report is suppressed or reassigned under the write lock -> 404, zero writes!
      const prevImpl = db.getMockImplementation();
      let serviceQueryNum = 0;
      db.mockImplementation((table) => {
        if (table === 'service_records') {
          serviceQueryNum += 1;
          return makeChain({
            forUpdate: jest.fn().mockReturnThis(),
            first: jest.fn().mockResolvedValue({
              id: 'sr-capa-1',
              customer_id: serviceQueryNum === 2 ? 'cust-reassigned' : ownerCustomer.id,
              customer_account_id: ownerCustomer.account_id,
              service_type: 'Commercial Pest Control',
              report_template_version: 'service_report_v1',
              customer_property_type: 'commercial',
              customer_company_name: 'Bayside Bistro LLC',
            }),
          });
        }
        return prevImpl(table);
      });
      const reassignedRes = await postCapa('77778888999900001111222233334444', { itemId: markedRow.id, action: 'undo' }, { auth: ownerJwt, ip: '198.51.100.27' });
      expect(reassignedRes.status).toBe(404);
      expect(updateCount).toBe(updatesBeforeRetry);
      db.mockImplementation(prevImpl);

      // Stale Undo with mismatched or missing expectedMarkedAt -> 409, preserves current sign-off!
      const staleUndoRes = await postCapa('88889999000011112222333344445555', {
        itemId: markedRow.id,
        action: 'undo',
        expectedMarkedAt: '2026-12-01T00:00:00Z',
      }, { auth: ownerJwt, ip: '198.51.100.28' });
      expect(staleUndoRes.status).toBe(409);
      expect(updateCount).toBe(updatesBeforeRetry);

      // Concurrent technician clearance between select and undo UPDATE (0 rows affected) -> 409 conflict!
      const raceImpl = db.getMockImplementation();
      db.mockImplementation((table) => {
        if (table === 'commercial_capa_items') {
          const baseChain = raceImpl(table);
          baseChain.update = jest.fn().mockResolvedValue(0);
          return baseChain;
        }
        return raceImpl(table);
      });
      const raceUndoRes = await postCapa('88889999000011112222333344445555', {
        itemId: markedRow.id,
        action: 'undo',
        expectedMarkedAt: markedRow.managerMarkedAt,
      }, { auth: ownerJwt, ip: '198.51.100.28' });
      expect(raceUndoRes.status).toBe(409);
      db.mockImplementation(raceImpl);

      // Undo with matching expectedMarkedAt reverts to open and clears manager fields
      const undoRes = await postCapa(flowTok, {
        itemId: markedRow.id,
        action: 'undo',
        expectedMarkedAt: markedRow.managerMarkedAt,
      }, { auth: ownerJwt, ip: '198.51.100.25' });
      expect(undoRes.status).toBe(200);
      const undoBody = await undoRes.json();
      expect(undoBody.capa.summary).toMatchObject({ total: 3, cleared: 1, managerMarkedFixed: 0, open: 2, scorePct: 33 });
      const reopened = undoBody.capa.items.find((i) => i.id === markedRow.id);
      expect(reopened).toMatchObject({ status: 'open', managerName: null, managerRole: null, managerMarkedAt: null });

      // Derived and persisted verified_cleared items both stay strictly locked -> 409
      const clearedRow = undoBody.capa.items.find((i) => i.status === 'verified_cleared');
      expect((await postCapa(flowTok, { itemId: clearedRow.id, action: 'mark_fixed', managerName: 'Maria', managerRole: 'GM' }, { auth: ownerJwt, ip: '198.51.100.25' })).status).toBe(409);
      capaStore.push({ id: '00000000-0000-4000-8000-0000000000ff', service_record_id: 'sr-capa-1', title: 'Verified door gasket', status: 'verified_cleared' });
      expect((await postCapa('99990000111122223333444455556666', { itemId: '00000000-0000-4000-8000-0000000000ff', action: 'undo' }, { auth: ownerJwt, ip: '198.51.100.29' })).status).toBe(409);

      // Rate limit: 5 allowed per token per minute, 6th returns 429 (case-insensitive /CAPA too)
      const rlTok = '66667777888899990000111122223333';
      for (let i = 0; i < 5; i += 1) {
        const r = await postCapa(rlTok, { itemId: markedRow.id, action: 'undo' }, { auth: ownerJwt, ip: '198.51.100.26', pathSuffix: 'CAPA' });
        expect(r.status).toBe(200);
      }
      const sixth = await postCapa(rlTok, { itemId: markedRow.id, action: 'undo' }, { auth: ownerJwt, ip: '198.51.100.26', pathSuffix: 'CAPA' });
      expect(sixth.status).toBe(429);
    });
  });

  test('contact sessions obey applyPropertyPredicate for retired-primary unstamped reports and locked scheduled_services property reassignments', async () => {
    const prevContactGate = process.env.GATE_CONTACT_LOGIN;
    process.env.GATE_COMMERCIAL_REPORT_MODE = 'true';
    process.env.GATE_CONTACT_LOGIN = 'true';
    try {
      const holder = {
        id: 'cust-scope',
        account_id: 'cust-scope',
        is_primary_profile: true,
        active: true,
        first_name: 'Owner',
        last_name: 'One',
        phone: '+19415550111',
        service_contacts_consent_at: '2026-10-01T00:00:00Z',
        service_contact_name: 'Carlos Vega',
        service_contact_phone: '+19415550222',
        service_contact_role: 'facility_manager',
      };
      const contactJwt = generateToken(holder.id, holder.account_id, 'fam-scope', { contactKey: '9415550222' });
      const dockId = deriveCapaFromVisit({
        data: { findings: [{ title: 'Door sweep gap', severity: 'moderate' }] },
      })[0].id;
      buildReportV1Data.mockResolvedValue({
        reportVersion: 'service_report_v1',
        customerName: 'Bayside Bistro LLC',
        applications: [],
        findings: [{ title: 'Door sweep gap', severity: 'moderate' }],
      });

      // Case 1: primary retired, fallback active property is non-primary -> unstamped visit MUST be denied (canManage: false, POST 404)
      db.mockImplementation((table) => {
        if (table === 'customers') return makeChain({ first: jest.fn().mockResolvedValue(holder) });
        if (table === 'customer_refresh_tokens') return makeChain({ first: jest.fn().mockResolvedValue({ family_id: 'fam-scope' }) });
        if (table === 'customer_properties') {
          return makeChain({
            then(resolve) {
              return Promise.resolve([
                { id: 'prop-old-primary', customer_id: holder.id, active: false, is_primary: true },
                { id: 'prop-secondary', customer_id: holder.id, active: true, is_primary: false },
              ]).then(resolve);
            },
          });
        }
        if (table === 'service_records') {
          return makeChain({
            first: jest.fn().mockResolvedValue({
              id: 'sr-unstamped',
              customer_id: holder.id,
              customer_account_id: holder.account_id,
              scheduled_service_id: null,
              scheduled_property_id: null,
              service_type: 'Commercial Pest Control',
              report_template_version: 'service_report_v1',
              customer_property_type: 'commercial',
            }),
          });
        }
        return makeChain();
      });

      await withServer(async (baseUrl) => {
        const tok1 = '9900112233445566778899aabbccddee';
        const getRes = await (await fetch(`${baseUrl}/reports/${tok1}/data`, {
          headers: { 'x-forwarded-for': '198.51.100.31', Authorization: `Bearer ${contactJwt}` },
        })).json();
        expect(getRes.commercialPartner.capa.canManage).toBe(false);

        const postRes = await fetch(`${baseUrl}/reports/${tok1}/capa`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '198.51.100.31', Authorization: `Bearer ${contactJwt}` },
          body: JSON.stringify({ itemId: dockId, action: 'mark_fixed', managerName: 'Carlos Vega', managerRole: 'Facility Manager' }),
        });
        expect(postRes.status).toBe(404);

        // Case 2: preflight visit is on primary prop-1, then reassigned to prop-2 under write lock -> 404, zero writes
        let visitReads = 0;
        let capaWrites = 0;
        db.mockImplementation((table) => {
          if (table === 'customers') return makeChain({ first: jest.fn().mockResolvedValue(holder) });
          if (table === 'customer_refresh_tokens') return makeChain({ first: jest.fn().mockResolvedValue({ family_id: 'fam-scope' }) });
          if (table === 'customer_properties') {
            return makeChain({
              first: jest.fn().mockResolvedValue({ id: 'prop-1', property_type: 'commercial', label: 'Main' }),
              then(resolve) {
                return Promise.resolve([
                  { id: 'prop-1', customer_id: holder.id, active: true, is_primary: true },
                  { id: 'prop-2', customer_id: holder.id, active: true, is_primary: false },
                ]).then(resolve);
              },
            });
          }
          if (table === 'scheduled_services') {
            return makeChain({
              first: jest.fn(async () => {
                visitReads += 1;
                // Read 1 (preflight commercial check) & Read 2 (lock step): prop-1; Read 3 (verifyLocked): moved to prop-2!
                return { id: 'ss-1', property_id: visitReads >= 3 ? 'prop-2' : 'prop-1' };
              }),
            });
          }
          if (table === 'service_records') {
            return makeChain({
              first: jest.fn().mockResolvedValue({
                id: 'sr-reassigned-prop',
                customer_id: holder.id,
                customer_account_id: holder.account_id,
                scheduled_service_id: 'ss-1',
                scheduled_property_id: 'prop-1',
                service_type: 'Commercial Pest Control',
                report_template_version: 'service_report_v1',
                customer_property_type: 'commercial',
              }),
            });
          }
          if (table === 'commercial_capa_items') {
            return makeChain({
              insert: jest.fn(async () => { capaWrites += 1; return 1; }),
              update: jest.fn(async () => { capaWrites += 1; return 1; }),
            });
          }
          return makeChain();
        });

        const tok2 = 'aabbccddeeff00112233445566778899';
        const movedRes = await fetch(`${baseUrl}/reports/${tok2}/capa`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '198.51.100.32', Authorization: `Bearer ${contactJwt}` },
          body: JSON.stringify({ itemId: dockId, action: 'mark_fixed', managerName: 'Carlos Vega', managerRole: 'Facility Manager' }),
        });
        expect(movedRes.status).toBe(404);
        expect(capaWrites).toBe(0);

        // Case 3: transient DB failure during contactFamilyRevocation -> 503 on POST (never fake 401), degrades to canManage:false on GET
        db.mockImplementation((table) => {
          if (table === 'customers') return makeChain({ first: jest.fn().mockResolvedValue(holder) });
          if (table === 'customer_refresh_tokens') return makeChain({ first: jest.fn().mockRejectedValue(new Error('pg timeout')) });
          if (table === 'service_records') {
            return makeChain({
              first: jest.fn().mockResolvedValue({
                id: 'sr-503', customer_id: holder.id, customer_account_id: holder.account_id,
                service_type: 'Commercial Pest Control', report_template_version: 'service_report_v1', customer_property_type: 'commercial',
              }),
            });
          }
          return makeChain();
        });
        const tok3 = 'bbccddeeff00112233445566778899aa';
        const getDegraded = await (await fetch(`${baseUrl}/reports/${tok3}/data`, {
          headers: { 'x-forwarded-for': '198.51.100.33', Authorization: `Bearer ${contactJwt}` },
        })).json();
        expect(getDegraded.commercialPartner.capa.canManage).toBe(false);
        const postTransient = await fetch(`${baseUrl}/reports/${tok3}/capa`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '198.51.100.33', Authorization: `Bearer ${contactJwt}` },
          body: JSON.stringify({ itemId: dockId, action: 'mark_fixed', managerName: 'Carlos Vega', managerRole: 'Facility Manager' }),
        });
        expect(postTransient.status).toBe(503);

        // Case 4: source revision drift between preflight and write lock -> 409, zero writes; and 12-item cap on materialization
        const holderJwt = generateToken(holder.id, holder.account_id);
        let findingsRead = 0;
        let driftWrites = 0;
        db.mockImplementation((table) => {
          if (table === 'customers') return makeChain({ first: jest.fn().mockResolvedValue(holder) });
          if (table === 'service_records') {
            return makeChain({
              first: jest.fn().mockResolvedValue({
                id: 'sr-drift', customer_id: holder.id, customer_account_id: holder.account_id,
                service_type: 'Commercial Pest Control', report_template_version: 'service_report_v1', customer_property_type: 'commercial',
              }),
            });
          }
          if (table === 'service_findings') {
            return makeChain({
              then(resolve) {
                findingsRead += 1;
                return Promise.resolve(findingsRead === 1
                  ? [{ id: 'f1', title: 'Door sweep gap', detail: null, recommendation: null, severity: 'moderate' }]
                  : []).then(resolve);
              },
            });
          }
          if (table === 'commercial_capa_items') {
            return makeChain({ insert: jest.fn(async () => { driftWrites += 1; return 1; }) });
          }
          return makeChain();
        });
        const tok4 = 'ccddeeff00112233445566778899aabb';
        const driftRes = await fetch(`${baseUrl}/reports/${tok4}/capa`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '198.51.100.34', Authorization: `Bearer ${holderJwt}` },
          body: JSON.stringify({ itemId: dockId, action: 'mark_fixed', managerName: 'Owner One', managerRole: 'Owner' }),
        });
        expect(driftRes.status).toBe(409);
        expect(driftWrites).toBe(0);

        // Case 5: 11 visible + 1 filtered persisted row + 3 derived findings -> materialization uses visible count (inserts 1 visible item to reach 12 displayed) and rejects overflow with 404
        const elevenRows = [
          {
            id: '00000000-0000-4000-8000-000000000099',
            service_record_id: 'sr-cap12',
            category: 'sanitation',
            title: 'Gate code 1234 filtered out',
            status: 'open',
          },
          ...Array.from({ length: 11 }, (_, idx) => ({
            id: `00000000-0000-4000-8000-0000000001${String(idx).padStart(2, '0')}`,
            service_record_id: 'sr-cap12',
            category: 'sanitation',
            title: `Existing sanitation item ${idx + 1}`,
            status: 'open',
          })),
        ];
        const threeDerived = [
          { title: 'Drain sweep visible item 12', severity: 'moderate' },
          { title: 'Drain sweep overflow item 13', severity: 'moderate' },
          { title: 'Drain sweep overflow item 14', severity: 'moderate' },
        ];
        buildReportV1Data.mockResolvedValue({
          reportVersion: 'service_report_v1',
          customerName: 'Bayside Bistro LLC',
          applications: [],
          findings: threeDerived,
        });
        const derivedThree = deriveCapaFromVisit({ data: { findings: threeDerived } });
        const capStore = [...elevenRows];
        const insertedBatches = [];
        db.mockImplementation((table) => {
          if (table === 'customers') return makeChain({ first: jest.fn().mockResolvedValue(holder) });
          if (table === 'service_records') {
            return makeChain({
              first: jest.fn().mockResolvedValue({
                id: 'sr-cap12', customer_id: holder.id, customer_account_id: holder.account_id,
                service_type: 'Commercial Pest Control', report_template_version: 'service_report_v1', customer_property_type: 'commercial',
              }),
            });
          }
          if (table === 'commercial_capa_items') {
            let whereArg = {};
            const chain = makeChain({
              where: jest.fn((arg) => { whereArg = { ...whereArg, ...(arg || {}) }; return chain; }),
              insert: jest.fn(async (rows) => {
                const list = Array.isArray(rows) ? rows : [rows];
                insertedBatches.push(list);
                list.forEach((r, i) => capStore.push({ id: `00000000-0000-4000-8000-00000000090${i}`, ...r }));
                return list.length;
              }),
              update: jest.fn(async (patch) => {
                const row = capStore.find((r) => r.id === whereArg.id);
                if (row) Object.assign(row, patch);
                return row ? 1 : 0;
              }),
              then(resolve) { return Promise.resolve(capStore.map((r) => ({ ...r }))).then(resolve); },
            });
            return chain;
          }
          return makeChain();
        });
        const tok5 = 'ddeeff00112233445566778899aabbcc';
        const overflowRes = await fetch(`${baseUrl}/reports/${tok5}/capa`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '198.51.100.35', Authorization: `Bearer ${holderJwt}` },
          body: JSON.stringify({ itemId: derivedThree[1].id, action: 'mark_fixed', managerName: 'Owner One', managerRole: 'Owner' }),
        });
        expect(overflowRes.status).toBe(404);
        expect(insertedBatches).toHaveLength(0);

        const cap12Res = await fetch(`${baseUrl}/reports/${tok5}/capa`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '198.51.100.35', Authorization: `Bearer ${holderJwt}` },
          body: JSON.stringify({ itemId: derivedThree[0].id, action: 'mark_fixed', managerName: 'Owner One', managerRole: 'Owner' }),
        });
        expect(cap12Res.status).toBe(200);
        expect(insertedBatches).toHaveLength(1);
        expect(insertedBatches[0]).toHaveLength(1);
        expect(capStore).toHaveLength(13);
        expect((await cap12Res.json()).capa.items).toHaveLength(12);

        // Case 6: secondary-profile contact locks secondary + account primary in sorted UUID order FOR SHARE on trx before service_records FOR UPDATE, and withholds (404) if primary becomes property_manager under lock
        const secContactCustomer = {
          id: 'cust-a-sec', account_id: 'acct-sec-1', is_primary_profile: false, active: true,
          phone: '9415550111', service_contact_name: 'Chef Mia', service_contact_phone: '9415550222',
          service_contact_role: 'general_manager', service_contacts_consent_at: '2026-06-01T00:00:00Z',
        };
        const linkedPrimary = {
          id: 'cust-z-pri', account_id: 'acct-sec-1', is_primary_profile: true, active: true,
          phone: '9415550111', contact_role: null,
        };
        const secContactJwt = generateToken(secContactCustomer.id, secContactCustomer.account_id, 'fam-sec-1', { contactKey: '9415550222' });
        const secLocks = [];
        let primaryReads = 0;
        db.mockImplementation((table) => {
          if (table === 'customers') {
            let whereArg = {};
            let lockedForShare = false;
            const chain = makeChain({
              where: jest.fn((arg) => { whereArg = { ...whereArg, ...(arg || {}) }; return chain; }),
              forShare: jest.fn(() => { lockedForShare = true; return chain; }),
              first: jest.fn(async () => {
                if (lockedForShare) secLocks.push(`customers:forShare:${whereArg.id || `primary:${whereArg.account_id}`}`);
                if (whereArg.is_primary_profile === true) {
                  primaryReads += 1;
                  // Preflight sees open commercial primary; locked trx read sees primary switched to property_manager
                  return primaryReads >= 3 ? { ...linkedPrimary, contact_role: 'property_manager' } : linkedPrimary;
                }
                return whereArg.id === secContactCustomer.id ? secContactCustomer : null;
              }),
            });
            return chain;
          }
          if (table === 'customer_refresh_tokens') return makeChain({ first: jest.fn().mockResolvedValue({ family_id: 'fam-sec-1' }) });
          if (table === 'customer_properties') return makeChain({ then(resolve) { return Promise.resolve([]).then(resolve); } });
          if (table === 'service_records') {
            const chain = makeChain({
              forUpdate: jest.fn(() => { secLocks.push('service_records:forUpdate'); return chain; }),
              first: jest.fn().mockResolvedValue({
                id: 'sr-sec-1', customer_id: secContactCustomer.id, customer_account_id: secContactCustomer.account_id,
                service_type: 'Commercial Pest Control', report_template_version: 'service_report_v1', customer_property_type: 'commercial',
              }),
            });
            return chain;
          }
          return makeChain();
        });
        const tok6 = 'eeff00112233445566778899aabbccdd';
        const secRes = await fetch(`${baseUrl}/reports/${tok6}/capa`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '198.51.100.36', Authorization: `Bearer ${secContactJwt}` },
          body: JSON.stringify({ itemId: derivedThree[0].id, action: 'mark_fixed', managerName: 'Chef Mia', managerRole: 'General Manager' }),
        });
        expect(secRes.status).toBe(404);
        // Sorted customer locks ('cust-a-sec' < 'cust-z-pri') precede service_records FOR UPDATE, followed by locked primary check on trx
        expect(secLocks).toEqual([
          'customers:forShare:cust-a-sec',
          'customers:forShare:cust-z-pri',
          'service_records:forUpdate',
          'customers:forShare:primary:acct-sec-1',
        ]);

        // Case 7: linked secondary-profile contact whose account primary is missing/archived -> POST refuses strictly with 503 even if contact slot is property_manager; GET stays read-only
        const pmSecContact = {
          ...secContactCustomer,
          id: 'cust-sec-missing-pri',
          service_contact_role: 'property_manager',
        };
        const pmSecJwt = generateToken(pmSecContact.id, pmSecContact.account_id, 'fam-sec-missing', { contactKey: '9415550222' });
        let missingPriWrites = 0;
        db.mockImplementation((table) => {
          if (table === 'customers') {
            let whereArg = {};
            const chain = makeChain({
              where: jest.fn((arg) => { whereArg = { ...whereArg, ...(arg || {}) }; return chain; }),
              first: jest.fn(async () => (whereArg.is_primary_profile === true ? null : (whereArg.id === pmSecContact.id ? pmSecContact : null))),
            });
            return chain;
          }
          if (table === 'customer_refresh_tokens') return makeChain({ first: jest.fn().mockResolvedValue({ family_id: 'fam-sec-missing' }) });
          if (table === 'customer_properties') return makeChain({ then(resolve) { return Promise.resolve([]).then(resolve); } });
          if (table === 'service_records') {
            return makeChain({
              first: jest.fn().mockResolvedValue({
                id: 'sr-sec-missing', customer_id: pmSecContact.id, customer_account_id: pmSecContact.account_id,
                service_type: 'Commercial Pest Control', report_template_version: 'service_report_v1', customer_property_type: 'commercial',
              }),
            });
          }
          if (table === 'commercial_capa_items') return makeChain({ insert: jest.fn(async () => { missingPriWrites += 1; return 1; }) });
          return makeChain();
        });
        const tok7 = 'ff00112233445566778899aabbccddee';
        const missPostRes = await fetch(`${baseUrl}/reports/${tok7}/capa`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '198.51.100.37', Authorization: `Bearer ${pmSecJwt}` },
          body: JSON.stringify({ itemId: derivedThree[0].id, action: 'mark_fixed', managerName: 'Chef Mia', managerRole: 'Property Manager' }),
        });
        expect(missPostRes.status).toBe(503);
        expect(missingPriWrites).toBe(0);

        // Case 8: DB error in contactRecordScope -> POST returns 503 (never false 404), GET keeps read-only fallback
        db.mockImplementation((table) => {
          if (table === 'customers') return makeChain({ first: jest.fn().mockResolvedValue(holder) });
          if (table === 'customer_refresh_tokens') return makeChain({ first: jest.fn().mockResolvedValue({ family_id: 'fam-scope' }) });
          if (table === 'customer_properties') {
            return makeChain({
              then(_resolve, reject) { return Promise.reject(Object.assign(new Error('conn reset'), { code: '57P01' })).then(_resolve, reject); },
            });
          }
          if (table === 'service_records') {
            return makeChain({
              first: jest.fn().mockResolvedValue({
                id: 'sr-prop-err', customer_id: holder.id, customer_account_id: holder.account_id,
                service_type: 'Commercial Pest Control', report_template_version: 'service_report_v1', customer_property_type: 'commercial',
              }),
            });
          }
          return makeChain();
        });
        const tok8 = '00112233445566778899aabbccddeeff';
        const errGetRes = await fetch(`${baseUrl}/reports/${tok8}/data`, {
          headers: { 'x-forwarded-for': '198.51.100.38', Authorization: `Bearer ${contactJwt}` },
        });
        expect(errGetRes.status).toBe(200);
        expect((await errGetRes.json()).commercialPartner.capa.canManage).toBe(false);
        const errPostRes = await fetch(`${baseUrl}/reports/${tok8}/capa`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '198.51.100.38', Authorization: `Bearer ${contactJwt}` },
          body: JSON.stringify({ itemId: derivedThree[0].id, action: 'mark_fixed', managerName: 'Carlos Vega', managerRole: 'Facility Manager' }),
        });
        expect(errPostRes.status).toBe(503);
      });
    } finally {
      if (prevContactGate === undefined) delete process.env.GATE_CONTACT_LOGIN;
      else process.env.GATE_CONTACT_LOGIN = prevContactGate;
    }
  });
});
