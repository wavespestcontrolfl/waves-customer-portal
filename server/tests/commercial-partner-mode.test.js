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
  buildCommercialCapaItems,
  buildFacilityStationOverview,
  buildCommercialPartnerPayload,
  buildInspectorReadOnlyPayload,
  hashInspectorToken,
  mintInspectorLink,
  resolveInspectorLink,
} = require('../services/service-report/commercial-partner-mode');
const reportsRouter = require('../routes/reports-public');

function makeChain(overrides = {}) {
  return {
    where: jest.fn().mockReturnThis(),
    whereIn: jest.fn().mockReturnThis(),
    whereNull: jest.fn().mockReturnThis(),
    leftJoin: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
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
      mode: 'read_only_capa',
      interactiveCapable: false,
      auditHeader: {
        businessName: 'Bayside Bistro LLC',
        fdacsLicense: 'JB351547',
      },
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
});
