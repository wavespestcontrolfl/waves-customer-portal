/**
 * Public lead webhook — onsite walk-up QR attribution (`walkup_tech_id`).
 *
 * Tests:
 * - normalizeWalkupTechId validates strict UUIDs and rejects junk
 * - buildLeadWebhookIntake captures walkupTechId without altering message/contact fields
 * - triageExtractedForWrite strips walkup_tech; TRIAGE_REPLACE_EXTRACTED_SQL preserves it
 * - resolveWalkupTech & resolveWalkupLeadSourceId credit active techs and keep paid/GBP/print sources
 * - POST /api/leads with active walkup_tech_id sets leads.assigned_to, extracted_data.walkup_tech,
 *   customer_interactions note, and first-name-only new_lead bell source
 * - POST /api/leads with unknown/inactive walkup_tech_id still succeeds 200 without failing
 */

const fs = require('fs');
const path = require('path');

const mockDbState = {
  technician: null,
  fieldLeadSource: { id: 'ls-field-obs' },
  existingCustomer: null,
  linkText: null,
  inserts: {},
};

function mockMakeChain(table) {
  const chain = {
    _where: {},
    where: jest.fn(function (arg, val) {
      if (typeof arg === 'string') chain._where[arg] = val;
      else if (arg && typeof arg === 'object') Object.assign(chain._where, arg);
      return chain;
    }),
    whereNull: jest.fn(() => chain),
    whereIn: jest.fn(() => chain),
    whereRaw: jest.fn(() => chain),
    whereILike: jest.fn(() => chain),
    orWhereILike: jest.fn(() => chain),
    orderByRaw: jest.fn(() => chain),
    orderBy: jest.fn(() => chain),
    first: jest.fn(async () => {
      if (table === 'technicians') return mockDbState.technician;
      if (table === 'lead_sources' && chain._where.channel === 'field_observation') return mockDbState.fieldLeadSource;
      if (table === 'customers') return mockDbState.existingCustomer;
      if (table === 'walkup_link_texts') return mockDbState.linkText;
      return null;
    }),
    insert: jest.fn((payload) => {
      if (!mockDbState.inserts[table]) mockDbState.inserts[table] = [];
      mockDbState.inserts[table].push(payload);
      const row = { id: `${table}-1`, ...payload };
      const p = Promise.resolve([row]);
      p.returning = jest.fn(async () => [row]);
      p.onConflict = jest.fn(() => ({ ignore: jest.fn(async () => []) }));
      return p;
    }),
    update: jest.fn(async () => 1),
  };
  return chain;
}

jest.mock('../models/db', () => {
  const db = jest.fn((table) => mockMakeChain(table));
  db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  db.fn = { now: () => 'now()' };
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../utils/turnstile', () => ({ verifyTurnstileToken: jest.fn(async () => ({ ok: true, enforced: false })) }));
jest.mock('../config/feature-gates', () => ({
  ...jest.requireActual('../config/feature-gates'),
  isEnabled: () => false,
}));
jest.mock('../services/public-services-menu', () => ({ publicSelectableService: jest.fn(async () => null) }));
jest.mock('../services/pipeline-manager', () => ({ onEvent: jest.fn(async () => {}) }));
jest.mock('../services/customer-default-rows', () => ({ createDefaultCustomerRows: jest.fn(async () => {}) }));
jest.mock('../services/lead-scorer', () => ({ calculateScore: jest.fn(async () => {}) }));
jest.mock('../services/lead-auto-reply', () => ({
  sendLeadAutoReplyOnce: jest.fn(async () => {}),
  sendCurrentCustomerQuoteText: jest.fn(async () => {}),
}));
jest.mock('../services/lead-triage', () => ({ aiTriageLead: jest.fn(async () => null) }));
jest.mock('../services/lead-response-agent', () => ({
  isConfigured: jest.fn(() => false),
  processLead: jest.fn(async () => ({ outcome: 'skipped' })),
}));
jest.mock('../services/notification-triggers', () => ({
  triggerNotification: jest.fn(async () => ({ bellWritten: true, push: { sent: 0 } })),
}));
jest.mock('../services/estimate-automation-duplicates', () => {
  const actual = jest.requireActual('../services/estimate-automation-duplicates');
  return { ...actual, writeFormDraft: jest.fn(actual.writeFormDraft) };
});
jest.mock('../services/estimate-sold-by', () => ({ autoFillSoldByBestEffort: jest.fn(async () => {}) }));
jest.mock('../services/lead-estimate-automation', () => ({
  automationNote: jest.fn(() => ''),
  buildAutomatedLeadDraftEstimate: jest.fn(async () => null),
  evaluateLeadEstimateAutomationReadiness: jest.fn(() => ({ ready: false, review: [] })),
}));
jest.mock('../services/lead-draft-measurements', () => ({
  cachedLeadMeasurements: jest.fn(async () => null),
  pendingLeadMeasurements: jest.fn(async () => null),
  scheduleLeadDraftPropertyLookup: jest.fn(),
}));
jest.mock('../routes/admin-customers', () => ({
  ensureCustomerAccount: jest.fn(async () => ({ accountId: 'acct-1', existingCustomer: null, created: true })),
}));

const router = require('../routes/lead-webhook');
const { triggerNotification } = require('../services/notification-triggers');

const {
  buildLeadWebhookIntake, resolveUnverifiedHoldAttribution,
  normalizeWalkupTechId,
  resolveWalkupTech,
  resolveWalkupLeadSourceId,
  walkupBellSource,
  TRIAGE_REPLACE_EXTRACTED_SQL,
  triageExtractedForWrite,
} = router._test;

const TECH_UUID = '11111111-2222-3333-4444-555555555555';

const postHandler = () => {
  const layer = router.stack.find((l) => l.route && l.route.path === '/' && l.route.methods.post);
  return layer.route.stack[layer.route.stack.length - 1].handle;
};

const post = async (body) => {
  const res = { statusCode: 200, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (payload) => { res.body = payload; return res; };
  await postHandler()({
    body,
    headers: { origin: 'https://www.wavespestcontrol.com' },
    ip: '203.0.113.10',
  }, res);
  return res;
};

const walkupBody = (extra = {}) => ({
  name: 'Casey Walkup',
  phone: '(941) 555-0188',
  address: '4516 Greenbrook Dr, Bradenton, FL 34203',
  zip: '34203',
  interest: 'pest',
  specific_service: 'general_pest',
  frequency: 'ongoing',
  service_interest: 'Recurring Pest Control',
  source: 'astro-walkup',
  attribution: {
    utm: { source: 'tech_walkup', medium: 'qr', campaign: 'onsite', term: null, content: null },
    landing_url: 'https://www.wavespestcontrol.com/walkup/',
    domain: 'wavespestcontrol.com',
    observed: true,
  },
  ...extra,
});

// The page opened from the texted link instead of a scan.
const textedBody = (extra = {}) => walkupBody({
  attribution: { ...walkupBody().attribution, utm: { source: 'tech_walkup', medium: 'sms', campaign: null, term: null, content: null } }, ...extra,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockDbState.technician = null;
  mockDbState.fieldLeadSource = { id: 'ls-field-obs' };
  mockDbState.existingCustomer = null;
  mockDbState.linkText = null;
  mockDbState.inserts = {};
});

describe('normalizeWalkupTechId', () => {
  test('accepts and lowercases valid UUIDs', () => {
    expect(normalizeWalkupTechId(`  ${TECH_UUID.toUpperCase()}  `)).toBe(TECH_UUID);
  });

  test('rejects invalid strings, SQLi attempts, and non-strings', () => {
    for (const bad of ['', '   ', null, undefined, 42, 'not-a-uuid', `${TECH_UUID}' OR 1=1--`]) {
      expect(normalizeWalkupTechId(bad)).toBeNull();
    }
  });
});

describe('buildLeadWebhookIntake', () => {
  test('captures walkupTechId without altering message or contact fields', () => {
    const withTech = buildLeadWebhookIntake(walkupBody({ walkup_tech_id: TECH_UUID.toUpperCase() }));
    const withoutTech = buildLeadWebhookIntake(walkupBody());
    expect(withTech.walkupTechId).toBe(TECH_UUID);
    expect(withoutTech.walkupTechId).toBeNull();
    expect(withTech.message).toBe('');
    expect(withTech.firstName).toBe(withoutTech.firstName);
    expect(withTech.lastName).toBe(withoutTech.lastName);
    expect(withTech.rawPhone).toBe(withoutTech.rawPhone);
  });
});

describe('triage extracted_data protection', () => {
  test('triageExtractedForWrite strips model-injected walkup_tech and SQL carries intake walkup_tech', () => {
    const cleaned = triageExtractedForWrite({
      summary: 'Ants',
      walkup_tech: { id: 'evil', name: 'Spoofed' },
    });
    expect(cleaned).toEqual({ summary: 'Ants' });
    expect(TRIAGE_REPLACE_EXTRACTED_SQL).toContain("'walkup_tech', COALESCE(extracted_data, '{}'::jsonb)->'walkup_tech'");
    const src = fs.readFileSync(path.join(__dirname, '../routes/lead-webhook.js'), 'utf8');
    expect(src).toContain("'walkup_tech', COALESCE(extracted_data, '{}'::jsonb)->'walkup_tech'");
  });
});

describe('resolveWalkupTech, resolveWalkupLeadSourceId & walkupBellSource', () => {
  test('resolveWalkupTech returns active tech or null on missing/error', async () => {
    await expect(resolveWalkupTech(null)).resolves.toBeNull();
    mockDbState.technician = { id: TECH_UUID, name: 'Jordan Lee' };
    await expect(resolveWalkupTech(TECH_UUID)).resolves.toEqual({ id: TECH_UUID, name: 'Jordan Lee' });
    mockDbState.technician = null;
    await expect(resolveWalkupTech(TECH_UUID)).resolves.toBeNull();
  });

  test('uses field_observation source for tech_walkup unless paid/GBP/print won', async () => {
    await expect(resolveWalkupLeadSourceId({
      walkupTech: { id: TECH_UUID, name: 'Jordan Lee' },
      utmSource: 'tech_walkup',
      leadSource: { source: 'waves_website' },
      fallbackId: 'ls-site',
    })).resolves.toBe('ls-field-obs');

    for (const preserved of ['google_ads', 'door_hanger', 'tech_badge', 'business_card', 'yard_sign']) {
      await expect(resolveWalkupLeadSourceId({
        walkupTech: { id: TECH_UUID, name: 'Jordan Lee' },
        utmSource: 'tech_walkup',
        leadSource: { source: preserved },
        fallbackId: `ls-${preserved}`,
      })).resolves.toBe(`ls-${preserved}`);
    }
  });

  test('walkupBellSource uses first name only and lets quizName win', () => {
    expect(walkupBellSource({
      walkupTech: { id: TECH_UUID, name: 'Jordan Lee' },
      quiz: null,
      leadSource: { source: 'waves_website', detail: 'Waves site' },
    })).toBe('Walk-up QR (Jordan)');
  });
});

describe('POST /api/leads walkup attribution', () => {
  test('a form with no code finds the technician whose phone texted this number the link', async () => {
    mockDbState.technician = { id: TECH_UUID, name: 'Jordan Lee', role: 'technician' };
    mockDbState.linkText = { technician_id: TECH_UUID, outcome: 'sent', sent_at: new Date() };
    const lookup = jest.spyOn(require('../services/walkup-link-text'), 'technicianOfLinkText');
    expect((await post(textedBody())).statusCode).toBe(200);
    const [lead] = mockDbState.inserts.leads;
    expect(lead.assigned_to).toBe(TECH_UUID);
    expect(JSON.parse(lead.extracted_data).walkup_tech).toMatchObject({ id: TECH_UUID, via: 'text' });
    expect(lookup.mock.calls[0][1].receivedAt).toBeInstanceOf(Date); // the 14 days count from the form's arrival
    lookup.mockRestore();
    expect(triggerNotification).toHaveBeenCalledWith('new_lead', expect.objectContaining({ source: 'Texted quote link (Jordan)' }));
  });

  test('a form held for a missing bot check keeps its arrival time too', async () => {
    const lookup = jest.spyOn(require('../services/walkup-link-text'), 'technicianOfLinkText').mockResolvedValue(null);
    await resolveUnverifiedHoldAttribution(buildLeadWebhookIntake(textedBody()), new Date(0));
    expect(lookup.mock.calls[0][1].receivedAt).toEqual(new Date(0));
    lookup.mockRestore();
  });

  test.each([
    ['the walk-up page under another form name', { form_name: 'Neighbor quote' }, true],
    ['the code of an office login, which names nobody', { attribution: walkupBody().attribution }, false],
    ['a code that cannot be read still wins', { walkup_tech_id: 'not-a-code' }, false],
    ['another form that borrows the name', { source: 'astro-contact', form_name: 'astro-walkup' }, false],
  ])('a texted link counts by where the form came from: %s', async (_label, extra, counts) => {
    mockDbState.technician = { id: TECH_UUID, name: 'Jordan Lee', role: 'technician' };
    mockDbState.linkText = { technician_id: TECH_UUID, outcome: 'sent', sent_at: new Date() };
    expect((await post(textedBody(extra))).statusCode).toBe(200);
    expect(JSON.parse(mockDbState.inserts.leads[0].extracted_data).walkup_tech?.id).toBe(counts ? TECH_UUID : undefined);
  });

  test('active walkup_tech_id sets assigned_to, extracted_data.walkup_tech, note, and bell source', async () => {
    mockDbState.technician = { id: TECH_UUID, name: 'Jordan Lee' };
    const res = await post(walkupBody({ walkup_tech_id: TECH_UUID }));

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(mockDbState.inserts.leads).toHaveLength(1);
    const insertedLead = mockDbState.inserts.leads[0];
    expect(insertedLead.assigned_to).toBe(TECH_UUID);
    expect(insertedLead.lead_source_id).toBe('ls-field-obs');
    expect(JSON.parse(insertedLead.extracted_data).walkup_tech).toEqual({
      id: TECH_UUID,
      name: 'Jordan Lee',
    });

    const custNote = mockDbState.inserts.customer_interactions.find((r) => r.interaction_type === 'note');
    expect(custNote.body).toContain('Walk-up QR scanned on site with Jordan Lee.');

    expect(triggerNotification).toHaveBeenCalledWith(
      'new_lead',
      expect.objectContaining({ source: 'Walk-up QR (Jordan)' }),
    );
  });

  test("a technician's code stamps the verdict and the new customer on the inserted lead; an admin's code does not", async () => {
    // This suite's db mock cannot answer the customer check, so the verdict is 'unknown': the form still succeeds.
    mockDbState.technician = { id: TECH_UUID, name: 'Jordan Lee', role: 'technician' };
    expect((await post(walkupBody({ walkup_tech_id: TECH_UUID }))).statusCode).toBe(200);
    expect(JSON.parse(mockDbState.inserts.leads[0].extracted_data).walkup_tech).toMatchObject({
      id: TECH_UUID, name: 'Jordan Lee', credit: 'unknown', customer_id: 'customers-1',
    });

    mockDbState.inserts = {};
    mockDbState.technician = { id: TECH_UUID, name: 'Jordan Lee', role: 'admin' };
    expect((await post(walkupBody({ walkup_tech_id: TECH_UUID }))).statusCode).toBe(200);
    expect(JSON.parse(mockDbState.inserts.leads[0].extracted_data).walkup_tech).toEqual({ id: TECH_UUID, name: 'Jordan Lee' });
  });

  test.each([
    ['is credited when the triage prices it', 45, ['estimates-1']],
    ['stays open to the website price page while it has no price', 0, []],
  ])('an empty scanned draft %s', async (_what, monthly, credited) => {
    const { autoFillSoldByBestEffort } = require('../services/estimate-sold-by');
    const scan = { walkupTech: { id: TECH_UUID, name: 'Jordan Lee' }, verdict: 'new' };
    const reprice = (patch) => {
      require('../services/lead-estimate-automation').buildAutomatedLeadDraftEstimate
        .mockResolvedValueOnce({ monthly, automation: { status: 'generated' } });
      return router._test.refreshLeadTriageDraftEstimate({
        createdEstimateId: 'estimates-1', createdEstimateServiceInterest: 'Pest Control', triageServiceInterestUpdate: 'Mosquito Control',
        intake: {}, customer: {}, body: {}, phone: '+19415550188', isNewCustomer: true, ...patch,
      });
    };
    await reprice({ scan });
    expect(autoFillSoldByBestEffort.mock.calls.map(([id]) => id)).toEqual(credited);
    if (credited.length) expect(autoFillSoldByBestEffort).toHaveBeenCalledWith('estimates-1', 'lead-triage', { walkupScan: scan });
    await reprice({ scan: null });
    require('../models/db').mockImplementationOnce((table) => Object.assign(mockMakeChain(table), { update: jest.fn(async () => 0) }));
    await reprice({ scan }); // the draft moved on: its price was not saved
    require('../services/estimate-automation-duplicates').writeFormDraft.mockResolvedValueOnce({ outcome: 'wizard_quoted' });
    await reprice({ scan }); // a newer website quote kept it from being written
    expect(autoFillSoldByBestEffort).toHaveBeenCalledTimes(credited.length);
  });

  test('unknown or inactive walkup_tech_id still succeeds 200 without failing lead intake', async () => {
    mockDbState.technician = null;
    const res = await post(walkupBody({ walkup_tech_id: TECH_UUID }));

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(mockDbState.inserts.leads).toHaveLength(1);
    const insertedLead = mockDbState.inserts.leads[0];
    expect(insertedLead.assigned_to).toBeUndefined();
    expect(JSON.parse(insertedLead.extracted_data).walkup_tech).toBeUndefined();
  });
});
