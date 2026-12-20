/**
 * WDO signature ↔ content binding (FDACS-13645 integrity).
 *
 * A captured licensee signature only authorizes the findings it was drawn
 * against: capture stores a content hash, findings edits flag the signature
 * stale, and both send routes refuse to stamp stale content (422
 * signature_stale) until the licensee re-signs.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

const mockS3Send = jest.fn();
const mockAnthropicCreate = jest.fn();

jest.mock('../models/db', () => {
  const mock = jest.fn();
  mock.fn = { now: jest.fn(() => 'NOW') };
  mock.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  // Signature capture serializes with photo mutations/sends in a transaction;
  // the mock trx dispatches through the same per-table map.
  mock.transaction = jest.fn(async (cb) => cb(mock));
  return mock;
});
jest.mock('../config', () => ({
  jwt: { secret: 'test-jwt-secret' },
  s3: { bucket: 'test-bucket', region: 'us-east-1' },
}));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const roles = {
      admin: { id: 'admin-1', role: 'admin' },
      'tech-1': { id: 'tech-1', role: 'technician' },
    };
    const tech = roles[token];
    if (!tech) return res.status(401).json({ error: 'Admin authentication required' });
    req.technician = tech;
    req.technicianId = tech.id;
    req.techRole = tech.role;
    return next();
  },
  requireTechOrAdmin: (req, res, next) => (
    ['admin', 'technician'].includes(req.techRole) ? next() : res.status(403).json({ error: 'Staff access required' })
  ),
  requireAdmin: (req, res, next) => (
    req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })
  ),
}));
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: jest.fn(),
}));
jest.mock('../services/project-email', () => ({
  PREP_TEMPLATE_BY_PROJECT_TYPE: {},
  resolveProjectEmailRecipient: jest.fn((customer = {}) => ({
    email: customer.email || '',
    name: customer.first_name || '',
    role: 'primary',
  })),
  resolvePortalInviteRecipient: jest.fn((customer = {}) => ({
    email: customer.email || '',
    name: customer.first_name || '',
    role: 'primary',
  })),
  sendProjectReportReady: jest.fn(async () => ({ ok: true, messageId: 'sg-report' })),
  sendProjectReportWithInvoice: jest.fn(async () => ({ ok: true, messageId: 'sg-combined' })),
  sendPrepGuide: jest.fn(async () => ({ ok: true, messageId: 'sg-prep' })),
  sendPortalInvite: jest.fn(async () => ({ ok: true, messageId: 'sg-invite' })),
  prepTemplateForProjectType: jest.fn(() => null),
  isPrepTemplateKey: jest.fn(() => false),
}));
jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn().mockImplementation(() => ({ send: mockS3Send })),
  PutObjectCommand: jest.fn(),
  GetObjectCommand: jest.fn(),
  DeleteObjectCommand: jest.fn(),
}));
jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: jest.fn().mockResolvedValue('https://signed.example/filing.pdf'),
}));
jest.mock('@anthropic-ai/sdk', () => jest.fn().mockImplementation(() => ({
  messages: { create: mockAnthropicCreate },
})));
jest.mock('../services/property-lookup/ai-property-lookup', () => ({
  lookupPropertyFromAITrio: jest.fn(),
}));
// signatureHasInk decodes with sharp; the ink heuristic has its own concerns —
// here it just needs to pass so capture reaches the hash-binding logic.
jest.mock('sharp', () => jest.fn(() => ({
  stats: jest.fn().mockResolvedValue({ channels: [{ stdev: 25 }] }),
})));

const crypto = require('crypto');
const express = require('express');
const db = require('../models/db');
const projectsRouter = require('../routes/admin-projects');

function chain(overrides = {}) {
  return {
    where: jest.fn().mockReturnThis(),
    whereRaw: jest.fn().mockReturnThis(),
    whereNull: jest.fn().mockReturnThis(),
    whereIn: jest.fn().mockReturnThis(),
    whereNotNull: jest.fn().mockReturnThis(),
    leftJoin: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    orderByRaw: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    count: jest.fn().mockReturnThis(),
    groupBy: jest.fn().mockReturnThis(),
    forUpdate: jest.fn().mockReturnThis(),
    first: jest.fn(),
    update: jest.fn().mockResolvedValue(1),
    insert: jest.fn().mockReturnThis(),
    returning: jest.fn(),
    del: jest.fn().mockResolvedValue(1),
    columnInfo: jest.fn().mockResolvedValue({ wdo_signature: {}, wdo_sent_filings: {} }),
    ...overrides,
  };
}

function appServer() {
  const app = express();
  app.use(express.json());
  app.use('/admin/projects', projectsRouter);
  app.use((err, _req, res, _next) => {
    res.status(err.status || 500).json({ error: err.message });
  });
  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return { server, baseUrl };
}

async function withServer(fn) {
  const { server, baseUrl } = appServer();
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

// Mirror of wdoContentHash in routes/admin-projects.js. Deliberately
// duplicated: if the canonicalization or digest ever changes, this fails —
// which is the point, because a silent algorithm change would mark every
// previously captured production signature stale.
function expectedContentHash(findings, projectDate) {
  // Mirrors wdoContentHash: the hash covers the CUSTOMER-SAFE representation
  // (internal-key strip + fee-cue scrub) — the same content the FDACS PDF
  // renders — so the signature authorizes exactly what is emitted.
  const { stripInternalFindingKeys } = require('../services/project-types');
  const stable = (value) => {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === 'object') {
      return Object.keys(value).sort().reduce((acc, key) => {
        acc[key] = stable(value[key]);
        return acc;
      }, {});
    }
    return value;
  };
  const { projectRecordedFeeValues } = require('../services/project-types');
  const payload = JSON.stringify({ findings: stable(stripInternalFindingKeys(findings, { redactValues: true, feeValues: projectRecordedFeeValues({ findings }), freeTextKeys: require('../services/project-types').projectTypeFreeTextKeys('wdo_inspection') }) || {}), project_date: projectDate });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

const PNG_DATA_URL = (() => {
  const bytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(64, 7),
  ]);
  return `data:image/png;base64,${bytes.toString('base64')}`;
})();

const WDO_FINDINGS = {
  wdo_finding: 'Visible evidence of WDO observed',
  wdo_evidence: 'Frass at garage door frame',
  applicator_name: 'Adam Benetti',
  applicator_fdacs_id: 'JF000000',
};

function wdoProject(overrides = {}) {
  return {
    id: 'project-1',
    project_type: 'wdo_inspection',
    customer_id: 'customer-1',
    created_by_tech_id: 'tech-1',
    status: 'draft',
    project_date: '2026-06-10',
    findings: WDO_FINDINGS,
    ...overrides,
  };
}

describe('WDO signature content binding', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.fn.now.mockReturnValue('NOW');
    mockS3Send.mockResolvedValue({});
  });

  test('signature capture stores the content hash of the signed findings', async () => {
    const project = wdoProject();
    const projectRead = chain({ first: jest.fn().mockResolvedValue(project) });
    const colInfo = chain();
    // The save transaction locks the row (delivery-claim guard) before the
    // signature write and hashes the photo set inside the same lock.
    const lockRead = chain({ forUpdate: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue({ delivery_status: null }) });
    const sigUpdate = chain();
    const projectQueries = [projectRead, colInfo, lockRead, sigUpdate];
    const activityLog = chain();
    db.mockImplementation((table) => {
      if (table === 'projects') return projectQueries.shift();
      if (table === 'project_photos') return chain({ orderBy: jest.fn().mockReturnThis(), select: jest.fn().mockResolvedValue([]) });
      if (table === 'technicians') return chain({ whereRaw: jest.fn().mockReturnThis(), whereIn: jest.fn().mockReturnThis(), select: jest.fn().mockResolvedValue([]) });
      if (table === 'activity_log') return activityLog;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1/wdo-signature`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tech-1', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          signature: PNG_DATA_URL,
          signer_name: 'Adam Benetti',
          signer_id_card: 'JF000000',
        }),
      });
      expect(res.status).toBe(200);
      const savedArg = sigUpdate.update.mock.calls[0][0];
      const saved = JSON.parse(savedArg.wdo_signature);
      expect(saved.content_hash).toBe(expectedContentHash(WDO_FINDINGS, '2026-06-10'));
      expect(saved.content_stale).toBeUndefined();
    });
  });

  test('editing findings on a signed WDO project flags the signature stale', async () => {
    const signature = {
      image: PNG_DATA_URL,
      signer_name: 'Adam Benetti',
      signed_at: '2026-06-10T12:00:00.000Z',
      content_hash: expectedContentHash(WDO_FINDINGS, '2026-06-10'),
    };
    const editedFindings = { ...WDO_FINDINGS, wdo_finding: 'No visible signs of WDO observed' };
    const before = wdoProject({ wdo_signature: JSON.stringify(signature) });
    const after = wdoProject({ findings: editedFindings, wdo_signature: JSON.stringify(signature) });

    const projectRead = chain({ first: jest.fn().mockResolvedValue(before) });
    const projectUpdate = chain();
    const projectRefetch = chain({ first: jest.fn().mockResolvedValue(after) });
    const staleUpdate = chain();
    const projectQueries = [projectRead, chain(), projectUpdate, staleUpdate, projectRefetch]; // lock read, edit, in-trx staleness write, refetch
    const activityLog = chain();
    db.mockImplementation((table) => {
      if (table === 'projects') return projectQueries.shift();
      if (table === 'activity_log') return activityLog;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1`, {
        method: 'PUT',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ findings: editedFindings }),
      });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.signature_stale).toBe(true);
      const savedArg = staleUpdate.update.mock.calls[0][0];
      const saved = JSON.parse(savedArg.wdo_signature);
      expect(saved.content_stale).toBe(true);
      expect(saved.content_hash).toBe(signature.content_hash);
      const actions = activityLog.insert.mock.calls.map(([row]) => row.action);
      expect(actions).toContain('project_wdo_signature_stale');
    });
  });

  test('editing only the internal inspection_fee never stales the signature — the fee is not attested content', async () => {
    // inspection_fee is stripped from the customer-safe representation the
    // hash covers (it never prints on the FDACS form), so an office-side fee
    // edit must not force a re-sign (codex #2817).
    const signature = {
      image: PNG_DATA_URL,
      signer_name: 'Adam Benetti',
      signed_at: '2026-06-10T12:00:00.000Z',
      content_hash: expectedContentHash(WDO_FINDINGS, '2026-06-10'),
    };
    const editedFindings = { ...WDO_FINDINGS, inspection_fee: '250' };
    const before = wdoProject({ wdo_signature: JSON.stringify(signature) });
    const after = wdoProject({ findings: editedFindings, wdo_signature: JSON.stringify(signature) });

    const projectRead = chain({ first: jest.fn().mockResolvedValue(before) });
    const projectUpdate = chain();
    const projectRefetch = chain({ first: jest.fn().mockResolvedValue(after) });
    const spareUpdate = chain();
    const projectQueries = [projectRead, chain(), projectUpdate, projectRefetch, spareUpdate]; // chain() = PUT trx lock read
    const activityLog = chain();
    db.mockImplementation((table) => {
      if (table === 'projects') return projectQueries.shift();
      if (table === 'activity_log') return activityLog;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1`, {
        method: 'PUT',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ findings: editedFindings }),
      });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.signature_stale).not.toBe(true);
      const actions = activityLog.insert.mock.calls.map(([row]) => row.action);
      expect(actions).not.toContain('project_wdo_signature_stale');
    });
  });

  test('editing findings back to the signed content self-heals a stale signature', async () => {
    const signature = {
      image: PNG_DATA_URL,
      signer_name: 'Adam Benetti',
      content_hash: expectedContentHash(WDO_FINDINGS, '2026-06-10'),
      content_stale: true,
    };
    const before = wdoProject({
      findings: { ...WDO_FINDINGS, wdo_evidence: 'edited away' },
      wdo_signature: JSON.stringify(signature),
    });
    const after = wdoProject({ wdo_signature: JSON.stringify(signature) });

    const projectRead = chain({ first: jest.fn().mockResolvedValue(before) });
    const projectUpdate = chain();
    const projectRefetch = chain({ first: jest.fn().mockResolvedValue(after) });
    const unstaleUpdate = chain();
    const projectQueries = [projectRead, chain(), projectUpdate, unstaleUpdate, projectRefetch]; // lock read, edit, in-trx staleness write, refetch
    const activityLog = chain();
    db.mockImplementation((table) => {
      if (table === 'projects') return projectQueries.shift();
      if (table === 'activity_log') return activityLog;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1`, {
        method: 'PUT',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ findings: WDO_FINDINGS }),
      });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.signature_stale).toBe(false);
      const saved = JSON.parse(unstaleUpdate.update.mock.calls[0][0].wdo_signature);
      expect(saved.content_stale).toBe(false);
      const actions = activityLog.insert.mock.calls.map(([row]) => row.action);
      expect(actions).not.toContain('project_wdo_signature_stale');
    });
  });

  test('putting the findings back never clears a signature that changed photos made stale', async () => {
    // The photo pages are outside the content hash: the licensee has not seen the new ones.
    const signature = {
      image: PNG_DATA_URL,
      signer_name: 'Adam Benetti',
      content_hash: expectedContentHash(WDO_FINDINGS, '2026-06-10'),
      content_stale: true,
      photos_stale: true,
    };
    const projects = chain({ first: jest.fn().mockResolvedValue(wdoProject({ wdo_signature: JSON.stringify(signature) })) });
    const activityLog = chain();
    db.mockImplementation((table) => {
      if (table === 'projects') return projects;
      if (table === 'activity_log') return activityLog;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1`, {
        method: 'PUT',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ findings: WDO_FINDINGS }),
      });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.signature_stale).toBe(true);
      expect(projects.update.mock.calls.some(([row]) => row.wdo_signature)).toBe(false);
    });
  });

  test('/send 422s with signature_stale when the signature is flagged stale', async () => {
    const project = wdoProject({
      wdo_signature: JSON.stringify({ image: PNG_DATA_URL, signer_name: 'A', content_stale: true }),
    });
    const projectRead = chain({ first: jest.fn().mockResolvedValue(project) });
    db.mockImplementation((table) => {
      if (table === 'projects') return projectRead;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1/send`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const body = await res.json();
      expect(res.status).toBe(422);
      expect(body.code).toBe('signature_stale');
    });
  });

  test('/send 422s with signature_stale when the content hash no longer matches', async () => {
    const project = wdoProject({
      wdo_signature: JSON.stringify({
        image: PNG_DATA_URL,
        signer_name: 'A',
        content_hash: 'deadbeef'.repeat(8),
      }),
    });
    const projectRead = chain({ first: jest.fn().mockResolvedValue(project) });
    db.mockImplementation((table) => {
      if (table === 'projects') return projectRead;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1/send`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const body = await res.json();
      expect(res.status).toBe(422);
      expect(body.code).toBe('signature_stale');
    });
  });

  test('/send still 422s with signature_required when unsigned', async () => {
    const projectRead = chain({ first: jest.fn().mockResolvedValue(wdoProject()) });
    db.mockImplementation((table) => {
      if (table === 'projects') return projectRead;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1/send`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const body = await res.json();
      expect(res.status).toBe(422);
      expect(body.code).toBe('signature_required');
    });
  });

  test('/send-with-invoice 422s with signature_stale when the signature is flagged stale', async () => {
    const project = wdoProject({
      wdo_signature: JSON.stringify({ image: PNG_DATA_URL, signer_name: 'A', content_stale: true }),
    });
    const projectRead = chain({ first: jest.fn().mockResolvedValue(project) });
    db.mockImplementation((table) => {
      if (table === 'projects') return projectRead;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1/send-with-invoice`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ dry_run: true }),
      });
      const body = await res.json();
      expect(res.status).toBe(422);
      expect(body.code).toBe('signature_stale');
    });
  });

  test('a fresh hashed signature still sends (gate passes through to readiness)', async () => {
    // Signature hash matches current content — the gate must NOT 422; the next
    // gate (readiness) catches the missing-required-fields project instead,
    // proving we got past the signature check.
    const project = wdoProject({
      findings: { wdo_finding: 'No visible signs of WDO observed' },
      wdo_signature: JSON.stringify({
        image: PNG_DATA_URL,
        signer_name: 'A',
        content_hash: expectedContentHash({ wdo_finding: 'No visible signs of WDO observed' }, '2026-06-10'),
      }),
    });
    const projectRead = chain({ first: jest.fn().mockResolvedValue(project) });
    const customerRead = chain({ first: jest.fn().mockResolvedValue({ id: 'customer-1', email: 'c@example.com' }) });
    db.mockImplementation((table) => {
      if (table === 'projects') return projectRead;
      if (table === 'customers') return customerRead;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1/send`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const body = await res.json();
      expect(res.status).toBe(422);
      expect(body.code).toBeUndefined();
      expect(body.missing.map((m) => m.key)).toEqual(expect.arrayContaining(['wdo_property_address']));
    });
  });

  // Section 2 contradiction gate: "NO visible signs" (box A) must never file
  // with text still on the Section 2.B lines — box A checked over B findings
  // text is an internally contradictory legal document.
  test('/send 422s contradictory_findings when "No visible signs" coexists with Section 2.B text', async () => {
    const findings = {
      ...WDO_FINDINGS,
      wdo_finding: 'No visible signs of WDO observed',
      // wdo_evidence kept from WDO_FINDINGS — typed before the select flip
    };
    const project = wdoProject({
      findings,
      wdo_signature: JSON.stringify({
        image: PNG_DATA_URL,
        signer_name: 'A',
        content_hash: expectedContentHash(findings, '2026-06-10'),
      }),
    });
    const projectRead = chain({ first: jest.fn().mockResolvedValue(project) });
    db.mockImplementation((table) => {
      if (table === 'projects') return projectRead;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1/send`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const body = await res.json();
      expect(res.status).toBe(422);
      expect(body.code).toBe('contradictory_findings');
      expect(body.error).toMatch(/Evidence of WDO/);
    });
  });

  test('/send-with-invoice 422s contradictory_findings the same way', async () => {
    const findings = {
      ...WDO_FINDINGS,
      wdo_finding: 'No visible signs of WDO observed',
      wdo_damage: 'Galleries in sill plate',
    };
    const project = wdoProject({
      findings,
      wdo_signature: JSON.stringify({
        image: PNG_DATA_URL,
        signer_name: 'A',
        content_hash: expectedContentHash(findings, '2026-06-10'),
      }),
    });
    const projectRead = chain({ first: jest.fn().mockResolvedValue(project) });
    db.mockImplementation((table) => {
      if (table === 'projects') return projectRead;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1/send-with-invoice`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const body = await res.json();
      expect(res.status).toBe(422);
      expect(body.code).toBe('contradictory_findings');
    });
  });

  // Section 2 completeness gate: the core finding must be present — and a
  // "visible activity" finding must carry a description — or the official form
  // files with a blank Section 2. Hard 422, never overridable (an override
  // reason is supplied here to prove it does NOT slip through).
  test('/send 422s incomplete_findings when no Section 2 finding was captured', async () => {
    // Only the auto-filled Section-1 administrative fields — exactly the
    // empty-inspection-body case that filed a blank FDACS-13645.
    const findings = {
      property_address: '123 Test St, Bradenton, FL 34211',
      structures_inspected: 'Single-family home',
      requested_by: 'Realtor',
    };
    const project = wdoProject({
      findings,
      wdo_signature: JSON.stringify({
        image: PNG_DATA_URL,
        signer_name: 'A',
        content_hash: expectedContentHash(findings, '2026-06-10'),
      }),
    });
    const projectRead = chain({ first: jest.fn().mockResolvedValue(project) });
    db.mockImplementation((table) => {
      if (table === 'projects') return projectRead;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1/send`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ override_reason: 'realtor in a hurry' }),
      });
      const body = await res.json();
      expect(res.status).toBe(422);
      expect(body.code).toBe('incomplete_findings');
    });
  });

  test('/send-with-invoice 422s incomplete_findings when a visible finding has no description', async () => {
    const findings = {
      property_address: '123 Test St',
      wdo_finding: 'Visible evidence of WDO observed',
      // no live_wdo / wdo_evidence / wdo_damage — box would print over blank lines
    };
    const project = wdoProject({
      findings,
      wdo_signature: JSON.stringify({
        image: PNG_DATA_URL,
        signer_name: 'A',
        content_hash: expectedContentHash(findings, '2026-06-10'),
      }),
    });
    const projectRead = chain({ first: jest.fn().mockResolvedValue(project) });
    db.mockImplementation((table) => {
      if (table === 'projects') return projectRead;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1/send-with-invoice`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ override_reason: 'x' }),
      });
      const body = await res.json();
      expect(res.status).toBe(422);
      expect(body.code).toBe('incomplete_findings');
    });
  });

  test('/send 422s incomplete_findings when wdo_finding maps to no Section 2 box', async () => {
    // A non-canonical value (typo/legacy) the PDF mapper checks no box for —
    // a description does NOT rescue it; the form would file with Section 2 blank.
    const findings = {
      property_address: '123 Test St',
      wdo_finding: 'WDO present',
      wdo_evidence: 'Frass at garage door frame',
    };
    const project = wdoProject({
      findings,
      wdo_signature: JSON.stringify({
        image: PNG_DATA_URL,
        signer_name: 'A',
        content_hash: expectedContentHash(findings, '2026-06-10'),
      }),
    });
    const projectRead = chain({ first: jest.fn().mockResolvedValue(project) });
    db.mockImplementation((table) => {
      if (table === 'projects') return projectRead;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1/send`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ override_reason: 'x' }),
      });
      const body = await res.json();
      expect(res.status).toBe(422);
      expect(body.code).toBe('incomplete_findings');
    });
  });

  test('a fully described visible finding passes the completeness gate (reaches readiness)', async () => {
    // wdo_finding + a description present — the completeness gate must let it
    // through; the readiness gate (no `code`) then catches other missing fields.
    const findings = {
      wdo_finding: 'Visible evidence of WDO observed',
      wdo_evidence: 'Frass at garage door frame',
    };
    const project = wdoProject({
      findings,
      wdo_signature: JSON.stringify({
        image: PNG_DATA_URL,
        signer_name: 'A',
        content_hash: expectedContentHash(findings, '2026-06-10'),
      }),
    });
    const projectRead = chain({ first: jest.fn().mockResolvedValue(project) });
    const customerRead = chain({ first: jest.fn().mockResolvedValue({ id: 'customer-1', email: 'c@example.com' }) });
    db.mockImplementation((table) => {
      if (table === 'projects') return projectRead;
      if (table === 'customers') return customerRead;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1/send`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const body = await res.json();
      expect(res.status).toBe(422);
      expect(body.code).toBeUndefined();
      expect(body.missing.map((m) => m.key)).toEqual(expect.arrayContaining(['wdo_property_address']));
    });
  });

  test('"No visible signs" with clean Section 2.B lines passes the gate (reaches readiness)', async () => {
    // Same shape as the fresh-signature pass-through test: getting the
    // readiness 422 (no `code`) proves the contradiction gate let it through.
    const findings = { wdo_finding: 'No visible signs of WDO observed', live_wdo: '   ' };
    const project = wdoProject({
      findings,
      wdo_signature: JSON.stringify({
        image: PNG_DATA_URL,
        signer_name: 'A',
        content_hash: expectedContentHash(findings, '2026-06-10'),
      }),
    });
    const projectRead = chain({ first: jest.fn().mockResolvedValue(project) });
    const customerRead = chain({ first: jest.fn().mockResolvedValue({ id: 'customer-1', email: 'c@example.com' }) });
    db.mockImplementation((table) => {
      if (table === 'projects') return projectRead;
      if (table === 'customers') return customerRead;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1/send`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const body = await res.json();
      expect(res.status).toBe(422);
      expect(body.code).toBeUndefined();
      expect(body.missing.map((m) => m.key)).toEqual(expect.arrayContaining(['wdo_property_address']));
    });
  });

  test('DELETE wdo-signature rejects non-WDO projects and logs the clear on WDO', async () => {
    const nonWdoRead = chain({
      first: jest.fn().mockResolvedValue(wdoProject({ project_type: 'rodent_exclusion' })),
    });
    db.mockImplementation((table) => {
      if (table === 'projects') return nonWdoRead;
      throw new Error(`Unexpected table query: ${table}`);
    });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1/wdo-signature`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer admin' },
      });
      expect(res.status).toBe(400);
    });

    const signed = wdoProject({
      wdo_signature: JSON.stringify({ image: PNG_DATA_URL, signer_name: 'Adam Benetti', signed_at: '2026-06-10T12:00:00.000Z' }),
    });
    const projectRead = chain({ first: jest.fn().mockResolvedValue(signed) });
    const colInfo = chain();
    const clearUpdate = chain();
    const projectQueries = [projectRead, colInfo, chain(), clearUpdate]; // chain() = DELETE trx lock read
    const activityLog = chain();
    db.mockImplementation((table) => {
      if (table === 'projects') return projectQueries.shift();
      if (table === 'activity_log') return activityLog;
      throw new Error(`Unexpected table query: ${table}`);
    });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1/wdo-signature`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer admin' },
      });
      expect(res.status).toBe(200);
      expect(clearUpdate.update).toHaveBeenCalledWith(expect.objectContaining({ wdo_signature: null }));
      const actions = activityLog.insert.mock.calls.map(([row]) => row.action);
      expect(actions).toContain('project_wdo_signature_cleared');
    });
  });

  test('POST wdo-signature refuses incomplete or contradictory Section 2 findings (422 wdo_section_two_invalid)', async () => {
    const cases = [
      { wdo_finding: '' },
      { wdo_finding: 'Visible evidence of WDO observed' },
      { wdo_finding: 'No visible signs of WDO observed', live_wdo: 'Live termites in garage' },
    ];
    for (const badFindings of cases) {
      const projectRead = chain({ first: jest.fn().mockResolvedValue(wdoProject({ findings: badFindings })) });
      const colInfo = chain();
      const projectQueries = [projectRead, colInfo];
      db.mockImplementation((table) => {
        if (table === 'projects') return projectQueries.shift();
        throw new Error(`Unexpected table query: ${table}`);
      });
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/projects/project-1/wdo-signature`, {
          method: 'POST',
          headers: { Authorization: 'Bearer tech-1', 'Content-Type': 'application/json' },
          body: JSON.stringify({ signature: PNG_DATA_URL, signer_name: 'Adam Benetti', signer_id_card: 'JF000000' }),
        });
        const body = await res.json();
        expect(res.status).toBe(422);
        expect(body.code).toBe('wdo_section_two_invalid');
      });
    }
  });

  test('POST wdo-signature refuses an expired FDACS license (422 signer_license_expired)', async () => {
    const projectRead = chain({ first: jest.fn().mockResolvedValue(wdoProject()) });
    const colInfo = chain();
    const projectQueries = [projectRead, colInfo];
    db.mockImplementation((table) => {
      if (table === 'projects') return projectQueries.shift();
      if (table === 'technicians') {
        return chain({
          whereRaw: jest.fn().mockReturnThis(),
          whereIn: jest.fn().mockReturnThis(),
          select: jest.fn().mockResolvedValue([{
            id: 'tech-1',
            name: 'Alex',
            applicator_printed_name: 'Alex Inspector',
            fl_applicator_license: 'JF000000',
            license_expiry: '2020-01-15',
          }]),
        });
      }
      throw new Error(`Unexpected table query: ${table}`);
    });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1/wdo-signature`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tech-1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ signature: PNG_DATA_URL, signer_name: 'Alex Inspector', signer_id_card: 'JF000000' }),
      });
      const body = await res.json();
      expect(res.status).toBe(422);
      expect(body.code).toBe('signer_license_expired');
      expect(body.error).toContain('2020-01-15');
    });
  });

  test('GET fdacs-pdf allows an assigned field technician and fails closed (503) if all inspection photos fail to load', async () => {
    const project = wdoProject({ scheduled_service_id: 'svc-1', created_by_tech_id: 'tech-1' });
    const photoRow = { id: 'ph-1', s3_key: 'photos/1.jpg', caption: 'Garage tubes', category: 'wdo_evidence', visit: 'primary' };
    mockS3Send.mockRejectedValue(new Error('S3 unavailable'));
    db.mockImplementation((table) => {
      if (table === 'projects') return chain({ first: jest.fn().mockResolvedValue(project) });
      if (table === 'customers') return chain({ first: jest.fn().mockResolvedValue({ id: 'customer-1', address_line1: '100 Oak St' }) });
      if (table === 'project_photos') return chain({ orderBy: jest.fn().mockReturnThis(), select: jest.fn().mockResolvedValue([photoRow]) });
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue({ id: 'svc-1', technician_id: 'tech-1' }) });
      throw new Error(`Unexpected table query: ${table}`);
    });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1/fdacs-pdf`, {
        headers: { Authorization: 'Bearer tech-1' },
      });
      const body = await res.json();
      expect(res.status).toBe(503);
      expect(body.code).toBe('photo_addendum_failed');
    });

    // With zero photos attached, the assigned technician gets the filled PDF preview (200).
    db.mockImplementation((table) => {
      if (table === 'projects') return chain({ first: jest.fn().mockResolvedValue(project) });
      if (table === 'customers') return chain({ first: jest.fn().mockResolvedValue({ id: 'customer-1', address_line1: '100 Oak St' }) });
      if (table === 'project_photos') return chain({ orderBy: jest.fn().mockReturnThis(), select: jest.fn().mockResolvedValue([]) });
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue({ id: 'svc-1', technician_id: 'tech-1' }) });
      return chain({ first: jest.fn().mockResolvedValue(null), select: jest.fn().mockResolvedValue([]) });
    });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1/fdacs-pdf`, {
        headers: { Authorization: 'Bearer tech-1' },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('application/pdf');
    });
  });

  test('GET /:id resolves linked-visit technician printed name first and withholds expired license ID', async () => {
    const project = wdoProject({
      scheduled_service_id: 'svc-tech2',
      created_by_tech_id: 'admin-1',
      tech_name: 'Office Admin',
      findings: { wdo_finding: 'No visible signs of WDO observed' },
    });
    db.mockImplementation((table) => {
      if (table === 'projects as p' || table === 'projects') return chain({ first: jest.fn().mockResolvedValue(project) });
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue({ technician_id: 'tech-2' }) });
      if (table === 'technicians') {
        return chain({
          first: jest.fn().mockResolvedValue({
            id: 'tech-2',
            name: 'Sam',
            applicator_printed_name: 'Samuel Rivera',
            fl_applicator_license: 'JE99999',
            license_expiry: '2021-06-30',
          }),
        });
      }
      if (table === 'project_photos') return chain({ orderBy: jest.fn().mockResolvedValue([]) });
      if (table === 'project_prep_guides') return chain({ first: jest.fn().mockResolvedValue(null) });
      if (table === 'customers') return chain({ first: jest.fn().mockResolvedValue({ id: 'customer-1' }) });
      return chain({ first: jest.fn().mockResolvedValue(null), orderBy: jest.fn().mockResolvedValue([]) });
    });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1`, {
        headers: { Authorization: 'Bearer admin' },
      });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.project.wdo_applicator).toEqual({
        name: 'Samuel Rivera',
        idCardNo: '',
        licenseExpired: true,
        licenseExpiry: '2021-06-30',
        technicianId: 'tech-2',
      });
    });
  });

  test('POST wdo-signature rejects concurrent findings or project_date edits instead of rebinding the signature (409 wdo_content_changed)', async () => {
    const initial = wdoProject({
      project_date: '2026-06-10',
      findings: { wdo_finding: 'No visible signs of WDO observed' },
    });
    const concurrentRows = [
      {
        ...initial,
        findings: { wdo_finding: 'Visible evidence of WDO observed', live_wdo: 'Subterranean termites at garage door' },
      },
      {
        ...initial,
        project_date: '2026-06-11',
      },
    ];

    for (const lockedRow of concurrentRows) {
      const projectRead = chain({ first: jest.fn().mockResolvedValue(initial) });
      const colInfo = chain();
      const lockRead = chain({ first: jest.fn().mockResolvedValue(lockedRow) });
      const sigUpdate = chain();
      const projectQueries = [projectRead, colInfo, lockRead, sigUpdate];
      db.mockImplementation((table) => {
        if (table === 'projects') return projectQueries.shift();
        if (table === 'technicians') {
          return chain({
            whereRaw: jest.fn().mockReturnThis(),
            whereIn: jest.fn().mockReturnThis(),
            select: jest.fn().mockResolvedValue([]),
          });
        }
        return chain({ first: jest.fn().mockResolvedValue(null), select: jest.fn().mockResolvedValue([]) });
      });

      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/projects/project-1/wdo-signature`, {
          method: 'POST',
          headers: { Authorization: 'Bearer tech-1', 'Content-Type': 'application/json' },
          body: JSON.stringify({ signature: PNG_DATA_URL, signer_name: 'Adam Benetti', signer_id_card: 'JF000000' }),
        });
        const body = await res.json();
        expect(res.status).toBe(409);
        expect(body.code).toBe('wdo_content_changed');
        expect(sigUpdate.update).not.toHaveBeenCalled();
      });
    }
  });
});
