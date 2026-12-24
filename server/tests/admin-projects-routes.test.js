process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

const mockS3Send = jest.fn();
const mockAnthropicCreate = jest.fn();

jest.mock('../models/db', () => {
  const mock = jest.fn();
  mock.fn = { now: jest.fn(() => 'NOW') };
  // Photo mutations wrap insert/update/delete + the WDO staleness flag in one
  // transaction; the mock trx dispatches through the same per-table map.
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
      'tech-2': { id: 'tech-2', role: 'technician' },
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
  PREP_TEMPLATE_BY_PROJECT_TYPE: { rodent_exclusion: 'prep.rodent' },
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
  sendPrepGuide: jest.fn(async () => ({ ok: true, messageId: 'sg-prep' })),
  sendPortalInvite: jest.fn(async () => ({ ok: true, messageId: 'sg-invite' })),
  prepTemplateForProjectType: jest.fn((projectType) => (
    projectType === 'rodent_exclusion' ? 'prep.rodent' : null
  )),
  isPrepTemplateKey: jest.fn((key) => [
    'prep.rodent',
    'prep.flea',
    'prep.mosquito',
    'prep.lawn',
    'prep.termite',
    'prep.interior_pest',
  ].includes(key)),
}));
jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn().mockImplementation(() => ({ send: mockS3Send })),
  PutObjectCommand: jest.fn(),
  GetObjectCommand: jest.fn(),
  DeleteObjectCommand: jest.fn(),
}));
jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: jest.fn().mockResolvedValue('https://signed.example/photo.jpg'),
}));
jest.mock('@anthropic-ai/sdk', () => jest.fn().mockImplementation(() => ({
  messages: { create: mockAnthropicCreate },
})));
jest.mock('../services/property-lookup/ai-property-lookup', () => ({
  lookupPropertyFromAITrio: jest.fn(),
}));

const express = require('express');
const db = require('../models/db');
const { etDateString } = require('../utils/datetime-et');
const { lookupPropertyFromAITrio } = require('../services/property-lookup/ai-property-lookup');
const ProjectEmail = require('../services/project-email');
const projectsRouter = require('../routes/admin-projects');
const { errorHandler } = require('../middleware/errors');

function chain(overrides = {}) {
  return {
    where: jest.fn().mockReturnThis(),
    whereRaw: jest.fn().mockReturnThis(),
    whereNot: jest.fn().mockReturnThis(),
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
    returning: jest.fn().mockResolvedValue([{ id: 'row-1' }]),
    del: jest.fn().mockResolvedValue(1),
    ...overrides,
  };
}

// appointmentManagedProjectTypes now runs two distinct() queries against
// service_completion_profiles (project_required rows = still-backed types,
// then service_report rows). Discriminate on the captured where() mode.
function modeAwareProfilesChain({ flipped = [], backed = [], first = null } = {}) {
  let mode = null;
  const c = chain({
    first: jest.fn().mockResolvedValue(first),
  });
  c.where = jest.fn((args) => {
    if (args && typeof args === 'object' && args.completion_mode) mode = args.completion_mode;
    return c;
  });
  // The still-backed query now uses whereIn('completion_mode', [...])
  // (project_required + special_project both override the code retirement).
  c.whereIn = jest.fn((col) => {
    if (col === 'completion_mode') mode = 'project_backed';
    return c;
  });
  c.distinct = jest.fn(async () => (mode === 'project_backed' ? backed : flipped));
  return c;
}

function appServer() {
  const app = express();
  app.use(express.json());
  app.use('/admin/projects', projectsRouter);
  // The app's own handler: a stand-in that trusts err.status would hide a refusal
  // that production answers with "Internal server error".
  app.use(errorHandler);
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

describe('admin projects routes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.ANTHROPIC_API_KEY;
    db.fn.now.mockReturnValue('NOW');
    mockS3Send.mockResolvedValue({});
  });

  test('technician cannot read another technician project detail', async () => {
    const projectQuery = chain({
      first: jest.fn().mockResolvedValue({
        id: 'project-1',
        created_by_tech_id: 'tech-1',
        customer_id: 'customer-1',
      }),
    });
    db.mockImplementation((table) => {
      if (table === 'projects as p') return projectQuery;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1`, {
        headers: { Authorization: 'Bearer tech-2' },
      });
      const body = await res.json();
      expect(res.status).toBe(403);
      expect(body.error).toBe('Project access denied');
    });
  });

  test('technician cannot read another technician project activity', async () => {
    const projectRead = chain({
      first: jest.fn().mockResolvedValue({
        id: 'project-1',
        customer_id: 'customer-1',
        created_by_tech_id: 'tech-1',
      }),
    });
    db.mockImplementation((table) => {
      if (table === 'projects') return projectRead;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1/activity`, {
        headers: { Authorization: 'Bearer tech-2' },
      });
      const body = await res.json();
      expect(res.status).toBe(403);
      expect(body.error).toBe('Project access denied');
    });
  });

  test('admin can read project activity history', async () => {
    const projectRead = chain({
      first: jest.fn().mockResolvedValue({
        id: 'project-1',
        customer_id: 'customer-1',
        created_by_tech_id: 'tech-1',
      }),
    });
    const activityRows = [
      {
        id: 'activity-1',
        action: 'project_report_sent',
        description: 'Project report sent: Pest Inspection',
        metadata: { project_id: 'project-1' },
        created_at: '2026-05-06T12:00:00.000Z',
        admin_user_id: 'admin-1',
        actor_name: 'Admin User',
      },
    ];
    const activityRead = chain({
      limit: jest.fn().mockResolvedValue(activityRows),
    });
    db.mockImplementation((table) => {
      if (table === 'projects') return projectRead;
      if (table === 'activity_log as a') return activityRead;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1/activity`, {
        headers: { Authorization: 'Bearer admin' },
      });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.activity).toEqual(activityRows);
      expect(activityRead.whereRaw).toHaveBeenCalledWith("a.metadata->>'project_id' = ?", ['project-1']);
      // The storage clean-up note is not part of the report's history.
      expect(activityRead.whereNot).toHaveBeenCalledWith('a.action', 'project_photo_delete_orphaned');
      expect(activityRead.limit).toHaveBeenCalledWith(100);
    });
  });

  describe('a refusal reaches staff with its reason', () => {
    const uploadPhoto = (baseUrl, blob, name) => {
      const fd = new FormData();
      fd.append('photo', blob, name);
      return fetch(`${baseUrl}/admin/projects/project-1/photos`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tech-1' },
        body: fd,
      });
    };

    test('a photo over 15 MB', async () => {
      await withServer(async (baseUrl) => {
        const res = await uploadPhoto(baseUrl, pngBlob(15 * 1024 * 1024 + 1), 'large.png');
        expect(res.status).toBe(413);
        expect((await res.json()).error).toBe('The photo is larger than 15 MB');
      });
    });

    test('a file type that is not accepted', async () => {
      await withServer(async (baseUrl) => {
        const res = await uploadPhoto(baseUrl, new Blob(['%PDF-1.4'], { type: 'application/pdf' }), 'scan.pdf');
        expect(res.status).toBe(400);
        expect((await res.json()).error).toMatch(/Only JPEG, PNG, GIF, or WebP/);
      });
    });

    test('the AI writer is down', async () => {
      db.mockImplementation(() => chain({ first: jest.fn().mockResolvedValue(null) }));
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/projects/ai-write-preview`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ project_type: 'pest_inspection', findings: {}, recommendations: 'Sealed one gap.' }),
        });
        expect(res.status).toBe(503);
        expect((await res.json()).error).toMatch(/AI could not write this report right now/);
      });
    });

    test('an error this route did not write stays private, whatever status it carries', async () => {
      db.mockImplementation(() => chain({
        first: jest.fn().mockRejectedValue(Object.assign(new Error('storage key AKIA-EXAMPLE rejected'), { status: 403 })),
      }));
      const before = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        await withServer(async (baseUrl) => {
          const res = await fetch(`${baseUrl}/admin/projects/project-1/activity`, { headers: { Authorization: 'Bearer admin' } });
          expect(res.status).toBe(500);
          expect(await res.json()).toEqual({ error: 'Internal server error' });
        });
      } finally {
        process.env.NODE_ENV = before;
      }
    });
  });

  test('technician can update project linked to assigned service record', async () => {
    const projectRead = chain({
      first: jest.fn().mockResolvedValue({
        id: 'project-1',
        created_by_tech_id: 'admin-1',
        service_record_id: 'service-1',
      }),
    });
    const serviceRead = chain({
      first: jest.fn().mockResolvedValue({ id: 'service-1' }),
    });
    const projectUpdate = chain();
    const projectUpdated = chain({
      first: jest.fn().mockResolvedValue({
        id: 'project-1', title: 'Updated title', wdo_signature: { image: 'signature-image' }, wdo_sent_filings: ['filing-archive'],
      }),
    });
    // PUT persists inside a locked transaction now — the lock read consumes
    // one projects slot before the update.
    const projectQueries = [projectRead, chain(), projectUpdate, projectUpdated];
    db.mockImplementation((table) => {
      if (table === 'projects') return projectQueries.shift();
      if (table === 'service_records') return serviceRead;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1`, {
        method: 'PUT',
        headers: { Authorization: 'Bearer tech-2', 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Updated title' }),
      });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.project.title).toBe('Updated title');
      expect(projectUpdate.update).toHaveBeenCalledWith(expect.objectContaining({ title: 'Updated title' }));
      expect(JSON.stringify(body)).not.toMatch(/signature-image|filing-archive/);
    });
  });

  test('a technician never learns that another customer or visit exists', async () => {
    const rows = {
      customers: { id: 'customer-1' },
      service_records: { id: 'service-1', customer_id: 'customer-2', technician_id: 'tech-9' },
      scheduled_services: { id: 'visit-1', customer_id: 'customer-2', technician_id: 'tech-9' },
    };
    const links = { customers: {}, service_records: { service_record_id: 'service-1' }, scheduled_services: { scheduled_service_id: 'visit-1' } };
    // Each record missing, then each one belonging to somebody else.
    const cases = Object.keys(rows).flatMap((table) => [[table, { ...rows, [table]: null }], [table, rows]]);
    await withServer(async (baseUrl) => {
      for (const [table, found] of cases) {
        db.mockImplementation((name) => chain({ first: jest.fn().mockResolvedValue(found[name] || null) }));
        const res = await fetch(`${baseUrl}/admin/projects`, {
          method: 'POST',
          headers: { Authorization: 'Bearer tech-1', 'Content-Type': 'application/json' },
          body: JSON.stringify({ customer_id: 'customer-1', project_type: 'pest_inspection', ...links[table] }),
        });
        expect([table, res.status, (await res.json()).error]).toEqual([table, 403, 'Technician projects must be linked to an assigned visit']);
      }
    });
  });

  test('invalid image content is rejected on upload', async () => {
    const projectRead = chain({
      first: jest.fn().mockResolvedValue({ id: 'project-1', customer_id: 'customer-1', created_by_tech_id: 'tech-1' }),
    });
    db.mockImplementation((table) => {
      if (table === 'projects') return projectRead;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const fd = new FormData();
      fd.append('photo', new Blob(['<svg></svg>'], { type: 'image/png' }), 'bad.png');
      const res = await fetch(`${baseUrl}/admin/projects/project-1/photos`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tech-1' },
        body: fd,
      });
      const body = await res.json();
      expect(res.status).toBe(400);
      expect(body.error).toMatch(/not a supported image/);
    });
  });

  test('project create writes customer activity', async () => {
    const createdProject = {
      id: 'project-1',
      customer_id: 'customer-1',
      project_type: 'pest_inspection',
      status: 'draft',
      created_by_tech_id: 'admin-1',
    };
    const customerRead = chain({
      first: jest.fn().mockResolvedValue({ id: 'customer-1' }),
    });
    const projectInsert = chain({
      returning: jest.fn().mockResolvedValue([createdProject]),
    });
    const activityInsert = chain();
    db.mockImplementation((table) => {
      if (table === 'customers') return customerRead;
      if (table === 'projects') return projectInsert;
      if (table === 'activity_log') return activityInsert;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ customer_id: 'customer-1', project_type: 'pest_inspection' }),
      });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.project.id).toBe('project-1');
      expect(activityInsert.insert).toHaveBeenCalledWith(expect.objectContaining({
        admin_user_id: 'admin-1',
        customer_id: 'customer-1',
        action: 'project_created',
        metadata: expect.objectContaining({ project_id: 'project-1', project_type: 'pest_inspection' }),
      }));
    });
  });

  test('managed project type stays creatable for a linked project_required appointment', async () => {
    // Phase-1 cutover makes one_time_pest_treatment appointment-managed via
    // OTHER keys, but general_appointment stays project_required — its linked
    // appointments must keep the Projects flow (they need a project to complete).
    db.schema = { hasTable: jest.fn().mockResolvedValue(true) };
    const createdProject = { id: 'project-2', customer_id: 'customer-1', project_type: 'one_time_pest_treatment', status: 'draft' };
    const scheduledRead = chain({
      first: jest.fn().mockResolvedValue({
        id: 'svc-9', service_id: 'service-3', service_type: 'General Appointment',
        customer_id: 'customer-1', scheduled_date: '2026-06-11',
      }),
    });
    const profilesChain = modeAwareProfilesChain({
      flipped: [{ project_type: 'one_time_pest_treatment' }],
      backed: [{ project_type: 'one_time_pest_treatment' }],
      first: {
        service_key: 'general_appointment', completion_mode: 'project_required',
        project_type: 'one_time_pest_treatment', active: true,
      },
    });
    const projectInsert = chain({ returning: jest.fn().mockResolvedValue([createdProject]) });
    db.mockImplementation((table) => {
      if (table === 'customers') return chain({ first: jest.fn().mockResolvedValue({ id: 'customer-1' }) });
      if (table === 'scheduled_services') return scheduledRead;
      if (table === 'services') return chain({ first: jest.fn().mockResolvedValue({ service_key: 'general_appointment', name: 'General Appointment', category: 'specialty', billing_type: 'one_time' }) });
      if (table === 'service_completion_profiles') return profilesChain;
      if (table === 'projects') return projectInsert;
      if (table === 'activity_log') return chain();
      throw new Error(`Unexpected table query: ${table}`);
    });

    try {
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/projects`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ customer_id: 'customer-1', project_type: 'one_time_pest_treatment', scheduled_service_id: 'svc-9' }),
        });
        const body = await res.json();
        expect(res.status).toBe(200);
        expect(body.project.id).toBe('project-2');
      });
    } finally {
      delete db.schema;
    }
  });

  test('linked project_required appointment cannot create a DIFFERENT managed type', async () => {
    // The bypass is scoped to the linked profile's own type — linking a
    // general_appointment while submitting mosquito_event must still 422.
    db.schema = { hasTable: jest.fn().mockResolvedValue(true) };
    const profilesChain = modeAwareProfilesChain({
      flipped: [
        { project_type: 'one_time_pest_treatment' },
        { project_type: 'mosquito_event' },
      ],
      backed: [{ project_type: 'one_time_pest_treatment' }],
      first: {
        service_key: 'general_appointment', completion_mode: 'project_required',
        project_type: 'one_time_pest_treatment', active: true,
      },
    });
    db.mockImplementation((table) => {
      if (table === 'scheduled_services') return chain({
        first: jest.fn().mockResolvedValue({ id: 'svc-9', service_id: 'service-3', service_type: 'General Appointment', customer_id: 'customer-1' }),
      });
      if (table === 'services') return chain({ first: jest.fn().mockResolvedValue({ service_key: 'general_appointment', name: 'General Appointment', category: 'specialty', billing_type: 'one_time' }) });
      if (table === 'service_completion_profiles') return profilesChain;
      throw new Error(`Unexpected table query: ${table}`);
    });

    try {
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/projects`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ customer_id: 'customer-1', project_type: 'mosquito_event', scheduled_service_id: 'svc-9' }),
        });
        const body = await res.json();
        expect(res.status).toBe(422);
        expect(body.code).toBe('project_type_appointment_managed');
      });
    } finally {
      delete db.schema;
    }
  });

  test('service_record_id link to a typed completion is rejected too', async () => {
    // The route accepts service_record_id without scheduled_service_id —
    // that path must resolve the same profile guard (Codex P1 side door).
    db.schema = { hasTable: jest.fn().mockResolvedValue(true) };
    db.mockImplementation((table) => {
      if (table === 'service_records') return chain({
        first: jest.fn().mockResolvedValue({ scheduled_service_id: 'svc-7' }),
      });
      if (table === 'scheduled_services') return chain({
        first: jest.fn().mockResolvedValue({ id: 'svc-7', service_id: 'service-9', service_type: 'Rodent Trapping' }),
      });
      if (table === 'services') return chain({ first: jest.fn().mockResolvedValue({ service_key: 'rodent_trapping', name: 'Rodent Trapping', category: 'specialty', billing_type: 'one_time' }) });
      if (table === 'service_completion_profiles') return modeAwareProfilesChain({
        flipped: [{ project_type: 'rodent_trapping' }],
        backed: [],
        first: {
          service_key: 'rodent_trapping', completion_mode: 'service_report',
          project_type: 'rodent_trapping', active: true,
        },
      });
      throw new Error(`Unexpected table query: ${table}`);
    });

    try {
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/projects`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ customer_id: 'customer-1', project_type: 'rodent_trapping', service_record_id: 'rec-12' }),
        });
        const body = await res.json();
        expect(res.status).toBe(422);
        expect(body.code).toBe('scheduled_service_appointment_managed');
      });
    } finally {
      delete db.schema;
    }
  });

  test('managed project type is rejected for unlinked creations', async () => {
    db.schema = { hasTable: jest.fn().mockResolvedValue(true) };
    db.mockImplementation((table) => {
      if (table === 'service_completion_profiles') return modeAwareProfilesChain({
        flipped: [{ project_type: 'one_time_pest_treatment' }],
        backed: [],
      });
      throw new Error(`Unexpected table query: ${table}`);
    });

    try {
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/projects`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ customer_id: 'customer-1', project_type: 'one_time_pest_treatment' }),
        });
        const body = await res.json();
        expect(res.status).toBe(422);
        expect(body.code).toBe('project_type_appointment_managed');
      });
    } finally {
      delete db.schema;
    }
  });

  test('linked-only WDO create is rejected without a scheduled-visit link (owner ruling 2026-07-13)', async () => {
    // WDO + pre-treat certs are never done without something scheduled —
    // ad-hoc/unlinked creation 422s while the visit-linked door stays open.
    db.schema = { hasTable: jest.fn().mockResolvedValue(true) };
    db.mockImplementation((table) => {
      if (table === 'service_completion_profiles') return modeAwareProfilesChain({
        flipped: [],
        backed: [],
      });
      throw new Error(`Unexpected table query: ${table}`);
    });

    try {
      await withServer(async (baseUrl) => {
        for (const projectType of ['wdo_inspection', 'pre_treatment_termite_certificate']) {
          const res = await fetch(`${baseUrl}/admin/projects`, {
            method: 'POST',
            headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
            body: JSON.stringify({ customer_id: 'customer-1', project_type: projectType }),
          });
          const body = await res.json();
          expect(res.status).toBe(422);
          expect(body.code).toBe('project_type_linked_only');
        }
      });
    } finally {
      delete db.schema;
    }
  });

  test('unlinked one_time_pest_treatment create is rejected even while project_required keys keep it backed (owner ruling 2026-12-20)', async () => {
    db.schema = { hasTable: jest.fn().mockResolvedValue(true) };
    db.mockImplementation((table) => {
      if (table === 'service_completion_profiles') return modeAwareProfilesChain({
        flipped: [],
        backed: [{ project_type: 'one_time_pest_treatment' }],
      });
      throw new Error(`Unexpected table query: ${table}`);
    });

    try {
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/projects`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ customer_id: 'customer-1', project_type: 'one_time_pest_treatment' }),
        });
        const body = await res.json();
        expect(res.status).toBe(422);
        expect(body.code).toBe('project_type_linked_only');
      });
    } finally {
      delete db.schema;
    }
  });

  test('one_time_pest_treatment cannot bypass linked-only guard by linking a pre-treat visit', async () => {
    db.schema = { hasTable: jest.fn().mockResolvedValue(true) };
    db.mockImplementation((table) => {
      if (table === 'scheduled_services') return chain({
        first: jest.fn().mockResolvedValue({ id: 'svc-pretreat', service_id: null, service_type: 'Slab Pre-Treat Termite Service', customer_id: 'customer-1' }),
      });
      if (table === 'services') return chain({ first: jest.fn().mockResolvedValue(null) });
      if (table === 'service_completion_profiles') return modeAwareProfilesChain({
        flipped: [],
        backed: [{ project_type: 'one_time_pest_treatment' }],
        first: null,
      });
      throw new Error(`Unexpected table query: ${table}`);
    });

    try {
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/projects`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({
            customer_id: 'customer-1',
            project_type: 'one_time_pest_treatment',
            scheduled_service_id: 'svc-pretreat',
          }),
        });
        const body = await res.json();
        expect(res.status).toBe(422);
        expect(body.code).toBe('project_type_link_mismatch');
      });
    } finally {
      delete db.schema;
    }
  });

  test('linked-only WDO create passes with its scheduled-visit link', async () => {
    // The linked service's own special_project profile pointing at
    // wdo_inspection is the one door in — same bypass as the managed gate.
    db.schema = { hasTable: jest.fn().mockResolvedValue(true) };
    const createdProject = { id: 'project-3', customer_id: 'customer-1', project_type: 'wdo_inspection', status: 'draft' };
    const profilesChain = modeAwareProfilesChain({
      flipped: [],
      backed: [{ project_type: 'wdo_inspection' }],
      first: {
        service_key: 'wdo_inspection', completion_mode: 'special_project',
        project_type: 'wdo_inspection', active: true,
      },
    });
    db.mockImplementation((table) => {
      if (table === 'customers') return chain({ first: jest.fn().mockResolvedValue({ id: 'customer-1' }) });
      if (table === 'scheduled_services') return chain({
        first: jest.fn().mockResolvedValue({
          id: 'svc-11', service_id: 'service-5', service_type: 'WDO Inspection',
          customer_id: 'customer-1', scheduled_date: '2026-07-13',
        }),
      });
      if (table === 'services') return chain({ first: jest.fn().mockResolvedValue({ service_key: 'wdo_inspection', name: 'WDO Inspection', category: 'termite', billing_type: 'one_time' }) });
      if (table === 'service_completion_profiles') return profilesChain;
      if (table === 'projects') return chain({ returning: jest.fn().mockResolvedValue([createdProject]) });
      if (table === 'activity_log') return chain();
      throw new Error(`Unexpected table query: ${table}`);
    });

    try {
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/projects`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ customer_id: 'customer-1', project_type: 'wdo_inspection', scheduled_service_id: 'svc-11' }),
        });
        const body = await res.json();
        expect(res.status).toBe(200);
        expect(body.project.id).toBe('project-3');
      });
    } finally {
      delete db.schema;
    }
  });

  test('certificate create judges the final exterior date against the linked visit date when the body omits project_date', async () => {
    db.schema = { hasTable: jest.fn().mockResolvedValue(true) };
    const projects = chain({ returning: jest.fn().mockResolvedValue([{ id: 'project-9' }]) });
    const profilesChain = modeAwareProfilesChain({
      flipped: [],
      backed: [{ project_type: 'pre_treatment_termite_certificate' }],
      first: {
        service_key: 'termite_slab_pretreat', completion_mode: 'special_project',
        project_type: 'pre_treatment_termite_certificate', active: true,
      },
    });
    db.mockImplementation((table) => {
      if (table === 'customers') return chain({ first: jest.fn().mockResolvedValue({ id: 'customer-1' }) });
      if (table === 'scheduled_services') return chain({
        first: jest.fn().mockResolvedValue({
          id: 'svc-12', service_id: 'service-6', service_type: 'Termite Pre-Treatment',
          customer_id: 'customer-1', scheduled_date: '2026-07-13',
        }),
      });
      if (table === 'services') return chain({ first: jest.fn().mockResolvedValue({ service_key: 'termite_slab_pretreat', name: 'Termite Pre-Treatment', category: 'termite', billing_type: 'one_time' }) });
      if (table === 'service_completion_profiles') return profilesChain;
      if (table === 'projects') return projects;
      if (table === 'activity_log') return chain();
      throw new Error(`Unexpected table query: ${table}`);
    });

    try {
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/projects`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({
            customer_id: 'customer-1',
            project_type: 'pre_treatment_termite_certificate',
            scheduled_service_id: 'svc-12',
            findings: { final_exterior_date: '2026-07-10' },
          }),
        });
        const body = await res.json();
        expect(res.status).toBe(422);
        expect(body.code).toBe('final_exterior_date_invalid');
      });
      expect(projects.returning).not.toHaveBeenCalled();
    } finally {
      delete db.schema;
    }
  });

  test('linked-only gate accepts a legacy WDO visit that resolves no project-backed profile', async () => {
    // Legacy scheduled WDO rows (service_type text, no service_id) resolve
    // the DEFAULT generic profile — the gate requires the LINK, not a
    // resolved pointer, or real dispatched visits 422 (Codex P2).
    db.schema = { hasTable: jest.fn().mockResolvedValue(true) };
    const createdProject = { id: 'project-4', customer_id: 'customer-1', project_type: 'wdo_inspection', status: 'draft' };
    db.mockImplementation((table) => {
      if (table === 'customers') return chain({ first: jest.fn().mockResolvedValue({ id: 'customer-1' }) });
      if (table === 'scheduled_services') return chain({
        first: jest.fn().mockResolvedValue({
          id: 'svc-legacy', service_id: null, service_type: 'WDO Inspection',
          customer_id: 'customer-1', scheduled_date: '2026-07-13',
        }),
      });
      if (table === 'services') return chain({ first: jest.fn().mockResolvedValue(undefined) });
      if (table === 'service_completion_profiles') return modeAwareProfilesChain({
        flipped: [],
        backed: [],
        first: undefined,
      });
      if (table === 'projects') return chain({ returning: jest.fn().mockResolvedValue([createdProject]) });
      if (table === 'activity_log') return chain();
      throw new Error(`Unexpected table query: ${table}`);
    });

    try {
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/projects`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ customer_id: 'customer-1', project_type: 'wdo_inspection', scheduled_service_id: 'svc-legacy' }),
        });
        const body = await res.json();
        expect(res.status).toBe(200);
        expect(body.project.id).toBe('project-4');
      });
    } finally {
      delete db.schema;
    }
  });

  test('linked-only gate rejects a WDO create linked to an unrelated visit', async () => {
    // The link must be THE compliance visit (pointer match or legacy WDO
    // service text) — a stale client posting wdo_inspection against a lawn
    // visit must not attach a compliance report to the wrong appointment
    // (Codex r3).
    db.schema = { hasTable: jest.fn().mockResolvedValue(true) };
    db.mockImplementation((table) => {
      if (table === 'customers') return chain({ first: jest.fn().mockResolvedValue({ id: 'customer-1' }) });
      if (table === 'scheduled_services') return chain({
        first: jest.fn().mockResolvedValue({
          id: 'svc-lawn', service_id: null, service_type: 'Lawn Care Visit',
          customer_id: 'customer-1', scheduled_date: '2026-07-13',
        }),
      });
      if (table === 'services') return chain({ first: jest.fn().mockResolvedValue(undefined) });
      if (table === 'service_completion_profiles') return modeAwareProfilesChain({
        flipped: [],
        backed: [],
        first: undefined,
      });
      throw new Error(`Unexpected table query: ${table}`);
    });

    try {
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/projects`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ customer_id: 'customer-1', project_type: 'wdo_inspection', scheduled_service_id: 'svc-lawn' }),
        });
        const body = await res.json();
        expect(res.status).toBe(422);
        expect(body.code).toBe('project_type_link_mismatch');
      });
    } finally {
      delete db.schema;
    }
  });

  test('record-only linked WDO create persists the DERIVED scheduled_service_id', async () => {
    // The linked-only gate accepts a service_record_id link via the record's
    // scheduled_service_id — the insert must persist that derived id or the
    // schedule/tech continuation lookup (keyed on projects.scheduled_service_id)
    // never finds the report and the visit can mint a duplicate (Codex r2).
    db.schema = { hasTable: jest.fn().mockResolvedValue(true) };
    const createdProject = { id: 'project-5', customer_id: 'customer-1', project_type: 'wdo_inspection', status: 'draft' };
    const projectInsert = chain({ returning: jest.fn().mockResolvedValue([createdProject]) });
    db.mockImplementation((table) => {
      if (table === 'customers') return chain({ first: jest.fn().mockResolvedValue({ id: 'customer-1' }) });
      if (table === 'service_records') return chain({
        // The scope validator re-reads the record and pins customer
        // ownership — the mock must carry customer_id or the create 400s.
        first: jest.fn().mockResolvedValue({
          id: 'rec-9', customer_id: 'customer-1', technician_id: null,
          scheduled_service_id: 'svc-7',
        }),
      });
      if (table === 'scheduled_services') return chain({
        first: jest.fn().mockResolvedValue({
          id: 'svc-7', service_id: null, service_type: 'WDO Inspection',
          customer_id: 'customer-1', scheduled_date: '2026-07-13',
        }),
      });
      if (table === 'services') return chain({ first: jest.fn().mockResolvedValue(undefined) });
      if (table === 'service_completion_profiles') return modeAwareProfilesChain({
        flipped: [],
        backed: [],
        first: undefined,
      });
      if (table === 'projects') return projectInsert;
      if (table === 'activity_log') return chain();
      throw new Error(`Unexpected table query: ${table}`);
    });

    try {
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/projects`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ customer_id: 'customer-1', project_type: 'wdo_inspection', service_record_id: 'rec-9' }),
        });
        const body = await res.json();
        expect(res.status).toBe(200);
        expect(body.project.id).toBe('project-5');
        expect(projectInsert.insert).toHaveBeenCalledWith(expect.objectContaining({
          service_record_id: 'rec-9',
          scheduled_service_id: 'svc-7',
        }));
      });
    } finally {
      delete db.schema;
    }
  });

  test('wdo intelligence uses selected customer address and returns field suggestions', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    lookupPropertyFromAITrio.mockResolvedValue({
      propertyType: 'Single Family',
      squareFootage: 1840,
      yearBuilt: 2004,
      stories: 1,
      constructionMaterial: 'CBS',
      _aiConfidence: 'medium',
      _aiSourceUrl: 'https://example.test/property',
    });
    mockAnthropicCreate.mockResolvedValue({
      content: [{
        type: 'text',
        text: JSON.stringify({
          suggestedFindings: {
            property_address: '8920 Forty Ninth Ave Bradenton FL',
            structures_inspected: 'Main single-family residential structure and attached garage.',
            structure_type: 'Wood Frame',
            inspection_scope: 'Visible and readily accessible interior areas, garage, attic access, exterior perimeter, and accessible structural components.',
            previous_treatment_evidence: 'Yes',
            previous_treatment_notes: 'Photo appears to show a prior treatment notice near the garage.',
          },
          propertySummary: 'Single-family CBS home, approximately 1,840 square feet.',
          confidence: 'medium',
          reviewNotes: ['Verify any detached structures in the field.'],
        }),
      }],
    });

    const customerRead = chain({
      first: jest.fn().mockResolvedValue({
        id: 'customer-1',
        first_name: 'Van',
        last_name: 'Lee',
        address_line1: '8920 49th Ave E',
        city: 'Bradenton',
        state: 'FL',
        zip: '34211',
      }),
    });
    db.mockImplementation((table) => {
      if (table === 'customers') return customerRead;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/wdo-intelligence`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customer_id: 'customer-1',
          findings: { property_address: '' },
        }),
      });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(lookupPropertyFromAITrio).toHaveBeenCalledWith('8920 49th Ave E Bradenton, FL 34211');
      expect(body.suggestedFindings).toEqual(expect.objectContaining({
        property_address: '8920 49th Ave E Bradenton, FL 34211',
        structures_inspected: 'Main single-family residential structure and attached garage.',
        structure_type: 'CMU / Concrete Masonry Unit',
        inspection_scope: expect.stringContaining('Visible and readily accessible'),
      }));
      expect(body.suggestedFindings.property_address).toBe('8920 49th Ave E Bradenton, FL 34211');
      expect(body.suggestedFindings.previous_treatment_evidence).toBe('');
      expect(body.suggestedFindings.previous_treatment_notes).toBe('');
      expect(body.propertyProfile).toEqual(expect.objectContaining({
        propertyType: 'Single Family',
        squareFootage: 1840,
      }));
      // The chain runs under dispatchWithFallback's default budget, so the
      // Anthropic leg always carries per-request options (bounded timeout,
      // SDK retries off) — pinning the budgeted two-arg shape on a real lane.
      expect(mockAnthropicCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          model: expect.any(String),
          messages: expect.any(Array),
        }),
        expect.objectContaining({ maxRetries: 0, timeout: expect.any(Number) }),
      );
    });
    delete process.env.ANTHROPIC_API_KEY;
  });

  // Codex 07-18: /wdo-intelligence runs on a two-provider TEXT_POLICIES lane,
  // so the old Anthropic-only guard returned 400 "AI not configured" exactly
  // when the OpenAI failover leg should have carried the request.
  test('wdo intelligence 400s only when NEITHER provider key is configured', async () => {
    const savedOpenAI = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    try {
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/projects/wdo-intelligence`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ property_address: '100 Test St, Bradenton, FL 34202' }),
        });
        const body = await res.json();
        expect(res.status).toBe(400);
        expect(body.error).toBe('AI not configured');
      });
    } finally {
      if (savedOpenAI === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = savedOpenAI;
    }
  });

  test('wdo intelligence serves from the OpenAI leg when only OPENAI_API_KEY is configured', async () => {
    const savedOpenAI = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'openai-test';
    lookupPropertyFromAITrio.mockResolvedValue(null);
    const realFetch = global.fetch;
    // The route harness itself talks over fetch, so only intercept the OpenAI
    // Responses call; everything else (the local test server) passes through.
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation((url, opts) => {
      if (String(url).includes('api.openai.com')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            output_text: JSON.stringify({
              suggestedFindings: {
                inspection_scope: 'Visible and readily accessible interior areas, garage, and exterior perimeter.',
              },
              confidence: 'medium',
              reviewNotes: ['Verify detached structures in the field.'],
            }),
          }),
        });
      }
      return realFetch(url, opts);
    });

    try {
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/projects/wdo-intelligence`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ property_address: '100 Test St, Bradenton, FL 34202' }),
        });
        const body = await res.json();
        expect(res.status).toBe(200);
        expect(body.suggestedFindings.inspection_scope).toContain('Visible and readily accessible');
        expect(body.confidence).toBe('medium');
      });
      // The Anthropic leg had no key: it must fail closed, not be called.
      expect(mockAnthropicCreate).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      if (savedOpenAI === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = savedOpenAI;
    }
  });

  test('wdo intelligence blanks unsupported construction suggestions without supporting facts', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    lookupPropertyFromAITrio.mockResolvedValue({
      propertyType: 'Single Family',
      squareFootage: 1840,
      yearBuilt: 2004,
      stories: 1,
      _aiConfidence: 'medium',
    });
    mockAnthropicCreate.mockResolvedValue({
      content: [{
        type: 'text',
        text: JSON.stringify({
          suggestedFindings: {
            structures_inspected: 'Main single-family residential structure.',
            structure_type: 'Wood Frame',
            inspection_scope: 'Visible and readily accessible interior areas and exterior perimeter.',
          },
          confidence: 'medium',
        }),
      }],
    });

    const customerRead = chain({
      first: jest.fn().mockResolvedValue({
        id: 'customer-1',
        first_name: 'Van',
        last_name: 'Lee',
        address_line1: '8920 49th Ave E',
        city: 'Bradenton',
        state: 'FL',
        zip: '34211',
      }),
    });
    db.mockImplementation((table) => {
      if (table === 'customers') return customerRead;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/wdo-intelligence`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ customer_id: 'customer-1', findings: {} }),
      });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.suggestedFindings.structures_inspected).toBe('Main single-family residential structure.');
      expect(body.suggestedFindings.structure_type).toBe('');
    });
    delete process.env.ANTHROPIC_API_KEY;
  });

  test('wdo intelligence maps canonical wood-frame facts to dropdown value', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    lookupPropertyFromAITrio.mockResolvedValue({
      propertyType: 'Single Family',
      constructionMaterial: 'WOOD_FRAME',
      _aiConfidence: 'medium',
    });
    mockAnthropicCreate.mockResolvedValue({
      content: [{
        type: 'text',
        text: JSON.stringify({
          suggestedFindings: {
            structures_inspected: 'Main single-family residential structure.',
            structure_type: '',
            inspection_scope: 'Visible and readily accessible interior areas and exterior perimeter.',
          },
          confidence: 'medium',
        }),
      }],
    });

    const customerRead = chain({
      first: jest.fn().mockResolvedValue({
        id: 'customer-1',
        first_name: 'Van',
        last_name: 'Lee',
        address_line1: '8920 49th Ave E',
        city: 'Bradenton',
        state: 'FL',
        zip: '34211',
      }),
    });
    db.mockImplementation((table) => {
      if (table === 'customers') return customerRead;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/wdo-intelligence`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ customer_id: 'customer-1', findings: {} }),
      });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.suggestedFindings.structures_inspected).toBe('Main single-family residential structure.');
      expect(body.suggestedFindings.structure_type).toBe('Wood Frame');
    });
    delete process.env.ANTHROPIC_API_KEY;
  });

  test('wdo intelligence maps brick construction facts to the masonry dropdown value', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    lookupPropertyFromAITrio.mockResolvedValue({
      propertyType: 'Single Family',
      constructionMaterial: 'BRICK',
      _aiConfidence: 'medium',
    });
    mockAnthropicCreate.mockResolvedValue({
      content: [{
        type: 'text',
        text: JSON.stringify({
          suggestedFindings: {
            structures_inspected: 'Main single-family residential structure.',
            structure_type: '',
            inspection_scope: 'Visible and readily accessible interior areas and exterior perimeter.',
          },
          confidence: 'medium',
        }),
      }],
    });

    const customerRead = chain({
      first: jest.fn().mockResolvedValue({
        id: 'customer-1',
        first_name: 'Van',
        last_name: 'Lee',
        address_line1: '8920 49th Ave E',
        city: 'Bradenton',
        state: 'FL',
        zip: '34211',
      }),
    });
    db.mockImplementation((table) => {
      if (table === 'customers') return customerRead;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/wdo-intelligence`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ customer_id: 'customer-1', findings: {} }),
      });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.suggestedFindings.structure_type).toBe('CMU / Concrete Masonry Unit');
    });
    delete process.env.ANTHROPIC_API_KEY;
  });

  test('wdo intelligence requires technician project or assigned visit scope', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    const customerRead = chain({
      first: jest.fn().mockResolvedValue({ id: 'customer-1' }),
    });
    db.mockImplementation((table) => {
      if (table === 'customers') return customerRead;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/wdo-intelligence`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tech-1', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customer_id: 'customer-1',
          property_address: '8920 49th Ave E Bradenton, FL 34211',
          findings: {},
        }),
      });
      const body = await res.json();
      expect(res.status).toBe(403);
      expect(body.error).toBe('Technician projects must be linked to an assigned visit');
      expect(lookupPropertyFromAITrio).not.toHaveBeenCalled();
      expect(mockAnthropicCreate).not.toHaveBeenCalled();
    });
    delete process.env.ANTHROPIC_API_KEY;
  });

  test('wdo intelligence rejects oversized prior-treatment photos before AI review', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    db.mockImplementation((table) => {
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const fd = new FormData();
      fd.append('property_address', '8920 49th Ave E Bradenton, FL 34211');
      fd.append('findings', JSON.stringify({ property_address: '' }));
      fd.append('previous_treatment_photo', new Blob([new Uint8Array(5 * 1024 * 1024)], { type: 'image/png' }), 'large.png');

      const res = await fetch(`${baseUrl}/admin/projects/wdo-intelligence`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin' },
        body: fd,
      });
      const body = await res.json();
      expect(res.status).toBe(400);
      expect(body.error).toMatch(/too large/i);
      expect(lookupPropertyFromAITrio).not.toHaveBeenCalled();
      expect(mockAnthropicCreate).not.toHaveBeenCalled();
    });
    delete process.env.ANTHROPIC_API_KEY;
  });

  // A minimal buffer that passes the magic-byte image sniff as a PNG.
  function pngBlob(size = 1024) {
    const bytes = new Uint8Array(size);
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    return new Blob([bytes], { type: 'image/png' });
  }

  test('wdo treatment photo extraction transcribes a treatment sticker into the previous-treatment fields', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    mockAnthropicCreate.mockResolvedValue({
      content: [{
        type: 'text',
        text: JSON.stringify({
          suggestedFindings: {
            previous_treatment_evidence: 'Yes',
            previous_treatment_notes: 'Notice of Termite Protection sticker from Massey Services observed on the electrical panel: WDO inspection dated 8/18/15, materials used Bora-Care, treated for subterranean termites, lot #80.',
          },
          confidence: 'high',
          reviewNotes: ['Handwritten date partially smudged — confirm year on site.'],
        }),
      }],
    });
    db.mockImplementation((table) => {
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const fd = new FormData();
      fd.append('property_address', '8920 49th Ave E Bradenton, FL 34211');
      fd.append('previous_treatment_photo', pngBlob(), 'sticker.png');

      const res = await fetch(`${baseUrl}/admin/projects/wdo-treatment-photo`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin' },
        body: fd,
      });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.suggestedFindings.previous_treatment_evidence).toBe('Yes');
      expect(body.suggestedFindings.previous_treatment_notes).toContain('Massey Services');
      expect(body.suggestedFindings.previous_treatment_notes).toContain('Bora-Care');
      expect(body.confidence).toBe('high');
      expect(body.reviewNotes).toHaveLength(1);
      // Photo-only fast path: no property lookup, and the vision call carries the image.
      expect(lookupPropertyFromAITrio).not.toHaveBeenCalled();
      const request = mockAnthropicCreate.mock.calls[0][0];
      expect(request.messages[0].content.some((block) => block.type === 'image')).toBe(true);
    });
    delete process.env.ANTHROPIC_API_KEY;
  });

  test('wdo treatment photo extraction requires a photo', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    db.mockImplementation((table) => {
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const fd = new FormData();
      fd.append('property_address', '8920 49th Ave E Bradenton, FL 34211');

      const res = await fetch(`${baseUrl}/admin/projects/wdo-treatment-photo`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin' },
        body: fd,
      });
      const body = await res.json();
      expect(res.status).toBe(400);
      expect(body.error).toMatch(/photo required/i);
      expect(mockAnthropicCreate).not.toHaveBeenCalled();
    });
    delete process.env.ANTHROPIC_API_KEY;
  });

  test('wdo treatment photo extraction enforces technician visit scope', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    const customerRead = chain({
      first: jest.fn().mockResolvedValue({ id: 'customer-1' }),
    });
    db.mockImplementation((table) => {
      if (table === 'customers') return customerRead;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const fd = new FormData();
      fd.append('customer_id', 'customer-1');
      fd.append('previous_treatment_photo', pngBlob(), 'sticker.png');

      const res = await fetch(`${baseUrl}/admin/projects/wdo-treatment-photo`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tech-1' },
        body: fd,
      });
      const body = await res.json();
      expect(res.status).toBe(403);
      expect(body.error).toBe('Technician projects must be linked to an assigned visit');
      expect(mockAnthropicCreate).not.toHaveBeenCalled();
    });
    delete process.env.ANTHROPIC_API_KEY;
  });

  test('wdo treatment photo extraction rejects oversized photos before AI review', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    db.mockImplementation((table) => {
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const fd = new FormData();
      fd.append('previous_treatment_photo', pngBlob(5 * 1024 * 1024), 'large.png');

      const res = await fetch(`${baseUrl}/admin/projects/wdo-treatment-photo`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin' },
        body: fd,
      });
      const body = await res.json();
      expect(res.status).toBe(400);
      expect(body.error).toMatch(/too large/i);
      expect(mockAnthropicCreate).not.toHaveBeenCalled();
    });
    delete process.env.ANTHROPIC_API_KEY;
  });

  test('technician cannot create an ad hoc project without an assigned visit link', async () => {
    const customerRead = chain({
      first: jest.fn().mockResolvedValue({ id: 'customer-1' }),
    });
    db.mockImplementation((table) => {
      if (table === 'customers') return customerRead;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tech-1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ customer_id: 'customer-1', project_type: 'pest_inspection' }),
      });
      const body = await res.json();
      expect(res.status).toBe(403);
      expect(body.error).toMatch(/assigned visit/);
    });
  });

  test('project create rejects service links for a different customer', async () => {
    const customerRead = chain({
      first: jest.fn().mockResolvedValue({ id: 'customer-1' }),
    });
    const serviceRead = chain({
      first: jest.fn().mockResolvedValue({ id: 'service-1', customer_id: 'customer-2', technician_id: 'tech-1' }),
    });
    db.mockImplementation((table) => {
      if (table === 'customers') return customerRead;
      if (table === 'service_records') return serviceRead;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customer_id: 'customer-1',
          project_type: 'pest_inspection',
          service_record_id: 'service-1',
        }),
      });
      const body = await res.json();
      expect(res.status).toBe(400);
      expect(body.error).toMatch(/does not belong/);
    });
  });

  test('send persists channel delivery results for later admin reloads', async () => {
    const projectRead = chain({
      first: jest.fn().mockResolvedValue({
        id: 'project-1',
        customer_id: 'customer-1',
        project_type: 'pest_inspection',
        project_date: '2026-05-06',
        title: 'Inspection report',
        findings: { areas_inspected: 'Kitchen' },
        recommendations: 'Treat the documented pest activity and follow up if activity continues.',
        report_token: null,
        sent_at: null,
      }),
    });
    const markSent = chain();
    const updatedProjectRead = chain({
      first: jest.fn().mockImplementation(() => ({
        id: 'project-1',
        customer_id: 'customer-1',
        project_type: 'pest_inspection',
        project_date: '2026-05-06',
        title: 'Inspection report',
        findings: { areas_inspected: 'Kitchen' },
        recommendations: 'Treat the documented pest activity and follow up if activity continues.',
        report_token: String(markSent.update.mock.calls[0][0].report_token),
        sent_at: 'NOW',
      })),
    });
    const projectColumnInfo = chain({
      columnInfo: jest.fn().mockResolvedValue({}),
    });
    const sequenceRead = chain();
    const persistDelivery = chain();
    const activityInsert = chain();
    const customerRead = chain({
      first: jest.fn().mockResolvedValue({
        id: 'customer-1',
        first_name: 'Van',
        last_name: 'Lee',
        phone: null,
        email: null,
      }),
    });
    // sendClaim = the delivery_status 'sending' concurrency claim taken
    // before any side effect; its update resolving 1 means "claim won".
    // stillOwned = the pre-delivery ownership recheck (must find the row).
    const sendClaim = chain();
    const stillOwned = chain({ first: jest.fn().mockResolvedValue({ id: 'project-1' }) });
    const projectQueries = [projectRead, projectColumnInfo, sendClaim, markSent, updatedProjectRead, sequenceRead, stillOwned, persistDelivery];
    db.mockImplementation((table) => {
      if (table === 'projects') return projectQueries.shift();
      if (table === 'customers') return customerRead;
      if (table === 'activity_log') return activityInsert;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1/send`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin' },
      });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.report_url).toMatch(/^\/report\/project\/van-lee-[a-f0-9]{12}$/);
      expect(body.channels.sms).toEqual({ ok: false, error: 'No phone on file' });
      expect(body.channels.email).toEqual({ ok: false, error: 'No email on file' });
      expect(body.sent).toBe(false);
      expect(body.delivery_status).toBe('failed');
      expect(persistDelivery.update).toHaveBeenCalledWith(expect.objectContaining({
        delivery_channels: body.channels,
        delivery_status: 'failed',
        last_delivery_at: 'NOW',
      }));
      expect(persistDelivery.update.mock.calls[0][0]).not.toHaveProperty('status', 'sent');
      expect(activityInsert.insert).toHaveBeenCalledWith(expect.objectContaining({
        admin_user_id: 'admin-1',
        customer_id: 'customer-1',
        action: 'project_report_delivery_failed',
        metadata: expect.objectContaining({ project_id: 'project-1', channels: body.channels, delivery_status: 'failed' }),
      }));
    });
  });

  test('a migrated legacy_sent report keeps its issuance evidence when a resend delivers nothing (GH Codex #3893 r9 P2)', async () => {
    const projectRead = chain({
      first: jest.fn().mockResolvedValue({
        id: 'project-1',
        customer_id: 'customer-1',
        project_type: 'pest_inspection',
        project_date: '2026-05-06',
        title: 'Inspection report',
        findings: { areas_inspected: 'Kitchen' },
        recommendations: 'Treat the documented pest activity and follow up if activity continues.',
        report_token: null,
        sent_at: null,
        delivery_status: 'legacy_sent',
      }),
    });
    const markSent = chain();
    const updatedProjectRead = chain({
      first: jest.fn().mockImplementation(() => ({
        id: 'project-1',
        customer_id: 'customer-1',
        project_type: 'pest_inspection',
        project_date: '2026-05-06',
        title: 'Inspection report',
        findings: { areas_inspected: 'Kitchen' },
        recommendations: 'Treat the documented pest activity and follow up if activity continues.',
        report_token: String(markSent.update.mock.calls[0][0].report_token),
        sent_at: 'NOW',
      })),
    });
    const projectColumnInfo = chain({
      columnInfo: jest.fn().mockResolvedValue({}),
    });
    const sequenceRead = chain();
    const persistDelivery = chain();
    const activityInsert = chain();
    const customerRead = chain({
      first: jest.fn().mockResolvedValue({
        id: 'customer-1',
        first_name: 'Van',
        last_name: 'Lee',
        phone: null,
        email: null,
      }),
    });
    // sendClaim = the delivery_status 'sending' concurrency claim taken
    // before any side effect; its update resolving 1 means "claim won".
    // stillOwned = the pre-delivery ownership recheck (must find the row).
    const sendClaim = chain();
    const stillOwned = chain({ first: jest.fn().mockResolvedValue({ id: 'project-1' }) });
    const projectQueries = [projectRead, projectColumnInfo, sendClaim, markSent, updatedProjectRead, sequenceRead, stillOwned, persistDelivery];
    db.mockImplementation((table) => {
      if (table === 'projects') return projectQueries.shift();
      if (table === 'customers') return customerRead;
      if (table === 'activity_log') return activityInsert;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1/send`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin' },
      });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.report_url).toMatch(/^\/report\/project\/van-lee-[a-f0-9]{12}$/);
      expect(body.channels.sms).toEqual({ ok: false, error: 'No phone on file' });
      expect(body.channels.email).toEqual({ ok: false, error: 'No email on file' });
      expect(body.sent).toBe(false);
      expect(body.delivery_status).toBe('legacy_sent');
      expect(persistDelivery.update).toHaveBeenCalledWith(expect.objectContaining({
        delivery_channels: body.channels,
        delivery_status: 'legacy_sent',
        last_delivery_at: 'NOW',
      }));
      expect(persistDelivery.update.mock.calls[0][0]).not.toHaveProperty('status', 'sent');
      expect(activityInsert.insert).toHaveBeenCalledWith(expect.objectContaining({
        admin_user_id: 'admin-1',
        customer_id: 'customer-1',
        action: 'project_report_delivery_failed',
        metadata: expect.objectContaining({ project_id: 'project-1', channels: body.channels, delivery_status: 'legacy_sent' }),
      }));
    });
  });

  test('send uses the project report email template when email is available', async () => {
    const projectRead = chain({
      first: jest.fn().mockResolvedValue({
        id: 'project-1',
        customer_id: 'customer-1',
        project_type: 'rodent_exclusion',
        project_date: '2026-05-06',
        title: 'Rodent report',
        findings: { entry_points_found: 'Garage door seal' },
        recommendations: 'Seal entry points and monitor traps.',
        report_token: 'abcdef123456abcdef123456abcdef12',
        sent_at: null,
      }),
    });
    const markToken = chain();
    const updatedProjectRead = chain({
      first: jest.fn().mockResolvedValue({
        id: 'project-1',
        customer_id: 'customer-1',
        project_type: 'rodent_exclusion',
        project_date: '2026-05-06',
        title: 'Rodent report',
        findings: { entry_points_found: 'Garage door seal' },
        recommendations: 'Seal entry points and monitor traps.',
        report_token: 'abcdef123456abcdef123456abcdef12',
        sent_at: null,
      }),
    });
    const projectColumnInfo = chain({
      columnInfo: jest.fn().mockResolvedValue({}),
    });
    const sequenceRead = chain();
    const persistDelivery = chain();
    const activityInsert = chain();
    const customerRead = chain({
      first: jest.fn().mockResolvedValue({
        id: 'customer-1',
        first_name: 'Van',
        last_name: 'Lee',
        phone: null,
        email: 'van@example.com',
      }),
    });
    const sendClaim = chain();
    const stillOwned = chain({ first: jest.fn().mockResolvedValue({ id: 'project-1' }) });
    const projectQueries = [projectRead, projectColumnInfo, sendClaim, markToken, updatedProjectRead, sequenceRead, stillOwned, persistDelivery];
    db.mockImplementation((table) => {
      if (table === 'projects') return projectQueries.shift();
      if (table === 'customers') return customerRead;
      if (table === 'activity_log') return activityInsert;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1/send`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin' },
      });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.channels.email).toEqual({ ok: true, messageId: 'sg-report' });
      expect(ProjectEmail.sendProjectReportReady).toHaveBeenCalledWith(expect.objectContaining({
        project: expect.objectContaining({ id: 'project-1' }),
        customer: expect.objectContaining({ email: 'van@example.com' }),
        reportUrl: expect.stringContaining('/report/project/'),
        isResend: false,
      }));
      expect(persistDelivery.update).toHaveBeenCalledWith(expect.objectContaining({
        delivery_status: 'sent',
        status: 'sent',
      }));
    });
  });

  test('admin can send a project prep guide email', async () => {
    const projectRead = chain({
      first: jest.fn().mockResolvedValue({
        id: 'project-1',
        customer_id: 'customer-1',
        project_type: 'rodent_exclusion',
      }),
    });
    const customerRead = chain({
      first: jest.fn().mockResolvedValue({
        id: 'customer-1',
        first_name: 'Van',
        email: 'van@example.com',
      }),
    });
    const activityInsert = chain();
    db.mockImplementation((table) => {
      if (table === 'projects') return projectRead;
      if (table === 'customers') return customerRead;
      if (table === 'activity_log') return activityInsert;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1/send-prep-guide`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin' },
      });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body).toMatchObject({ sent: true, template_key: 'prep.rodent' });
      expect(ProjectEmail.sendPrepGuide).toHaveBeenCalledWith(expect.objectContaining({
        templateKey: 'prep.rodent',
        project: expect.objectContaining({ id: 'project-1' }),
        customer: expect.objectContaining({ id: 'customer-1' }),
      }));
      expect(activityInsert.insert).toHaveBeenCalledWith(expect.objectContaining({
        action: 'project_prep_guide_sent',
        metadata: expect.objectContaining({
          project_id: 'project-1',
          template_key: 'prep.rodent',
          channel: 'email',
        }),
      }));
    });
  });

  test('prep guide route rejects project types without a mapped guide', async () => {
    const projectRead = chain({
      first: jest.fn().mockResolvedValue({
        id: 'project-1',
        customer_id: 'customer-1',
        project_type: 'bed_bug',
      }),
    });
    const customerRead = chain({
      first: jest.fn().mockResolvedValue({ id: 'customer-1', email: 'van@example.com' }),
    });
    db.mockImplementation((table) => {
      if (table === 'projects') return projectRead;
      if (table === 'customers') return customerRead;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1/send-prep-guide`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin' },
      });
      const body = await res.json();
      expect(res.status).toBe(400);
      expect(body.error).toMatch(/No prep guide/);
      expect(ProjectEmail.sendPrepGuide).not.toHaveBeenCalled();
    });
  });

  test('admin can send a project portal invite email', async () => {
    const projectRead = chain({
      first: jest.fn().mockResolvedValue({
        id: 'project-1',
        customer_id: 'customer-1',
        project_type: 'pest_inspection',
      }),
    });
    const customerRead = chain({
      first: jest.fn().mockResolvedValue({
        id: 'customer-1',
        first_name: 'Van',
        email: 'van@example.com',
      }),
    });
    const activityInsert = chain();
    db.mockImplementation((table) => {
      if (table === 'projects') return projectRead;
      if (table === 'customers') return customerRead;
      if (table === 'activity_log') return activityInsert;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1/send-portal-invite`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin' },
      });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body).toMatchObject({ sent: true, template_key: 'portal.invite' });
      expect(ProjectEmail.sendPortalInvite).toHaveBeenCalledWith(expect.objectContaining({
        project: expect.objectContaining({ id: 'project-1' }),
        customer: expect.objectContaining({ id: 'customer-1' }),
      }));
      expect(activityInsert.insert).toHaveBeenCalledWith(expect.objectContaining({
        action: 'project_portal_invite_sent',
        metadata: expect.objectContaining({
          project_id: 'project-1',
          template_key: 'portal.invite',
          channel: 'email',
        }),
      }));
    });
  });

  test('send blocks incomplete reports unless an override reason is supplied', async () => {
    const projectRead = chain({
      first: jest.fn().mockResolvedValue({
        id: 'project-1',
        customer_id: 'customer-1',
        project_type: 'wdo_inspection',
        project_date: null,
        findings: { wdo_finding: 'No visible signs of WDO observed' },
        // A signed WDO project: the hard licensee-signature gate fires before
        // the overridable readiness check, so this fixture must carry a
        // signature to reach the gate under test. A legacy (unhashed, not
        // stale) signature is honored by wdoSignatureFreshness; the signature
        // gate itself is covered in wdo-signature-binding.test.js.
        wdo_signature: JSON.stringify({
          image: 'data:image/png;base64,AAAA',
          signer_name: 'Adam Benetti',
        }),
        recommendations: null,
        report_token: null,
        sent_at: null,
      }),
    });
    const customerRead = chain({
      first: jest.fn().mockResolvedValue({ id: 'customer-1', first_name: 'Van', last_name: 'Lee' }),
    });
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
      expect(body.error).toMatch(/missing required details/);
      expect(body.missing.map(item => item.key)).toEqual(expect.arrayContaining([
        'project_date',
        'wdo_property_address',
        'wdo_inspection_scope',
      ]));
      expect(body.missing.map(item => item.key)).not.toContain('photos');
      expect(body.missing.map(item => item.key)).not.toContain('recommendations');
      expect(projectRead.update).not.toHaveBeenCalled();
    });
  });

  test('photo captions are clamped to the 200-char column before insert', async () => {
    const projectRead = chain({
      first: jest.fn().mockResolvedValue({ id: 'project-1', customer_id: 'customer-1', created_by_tech_id: 'tech-1' }),
    });
    const photoInsert = chain({
      returning: jest.fn().mockResolvedValue([{ id: 'photo-1', category: 'other', visit: 'primary' }]),
    });
    const activityInsert = chain();
    db.mockImplementation((table) => {
      if (table === 'projects') return projectRead;
      if (table === 'project_photos') return photoInsert;
      if (table === 'activity_log') return activityInsert;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      // Valid 8-byte PNG signature plus padding so the magic-byte sniff passes.
      const pngBytes = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.alloc(16, 0),
      ]);
      const fd = new FormData();
      fd.append('photo', new Blob([pngBytes], { type: 'image/png' }), 'slab.png');
      fd.append('caption', 'x'.repeat(1200));
      const res = await fetch(`${baseUrl}/admin/projects/project-1/photos`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tech-1' },
        body: fd,
      });
      expect(res.status).toBe(200);
      expect(photoInsert.insert).toHaveBeenCalledWith(expect.objectContaining({
        caption: 'x'.repeat(200),
      }));
    });
  });

  // DB record first, bytes second: a storage failure AFTER the committed
  // delete leaves an orphaned S3 object (logged for cleanup), never a live
  // DB row pointing at permanently-gone evidence.
  test('photo delete commits the DB delete even when the storage delete fails', async () => {
    const projectRead = chain({
      first: jest.fn().mockResolvedValue({ id: 'project-1', customer_id: 'customer-1', created_by_tech_id: 'tech-1' }),
    });
    const photoRead = chain({
      first: jest.fn().mockResolvedValue({
        id: 'photo-1',
        project_id: 'project-1',
        s3_key: 'project-photos/project-1/photo.jpg',
      }),
    });
    const photoDelete = chain();
    const activityInsert = chain();
    const storageError = new Error('S3 timeout');
    mockS3Send.mockRejectedValue(storageError);

    const photoQueries = [photoRead, photoDelete];
    db.mockImplementation((table) => {
      if (table === 'projects') return projectRead;
      if (table === 'project_photos') return photoQueries.shift();
      if (table === 'activity_log') return activityInsert;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1/photos/photo-1`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer tech-1' },
      });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.ok).toBe(true);
      expect(photoDelete.del).toHaveBeenCalledTimes(1);
      const logger = require('../services/logger');
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('orphaned after delete'));
      // Durable tombstone: the orphaned key is recorded where a cleanup pass
      // can find it (the plaintext log above carries IDs only).
      expect(activityInsert.insert).toHaveBeenCalledWith(expect.objectContaining({
        action: 'project_photo_delete_orphaned',
        metadata: expect.objectContaining({ s3_key: 'project-photos/project-1/photo.jpg' }),
      }));
    });
  });

  test('photo delete removes database row when storage object is already missing', async () => {
    const projectRead = chain({
      first: jest.fn().mockResolvedValue({ id: 'project-1', customer_id: 'customer-1', created_by_tech_id: 'tech-1' }),
    });
    const photoRead = chain({
      first: jest.fn().mockResolvedValue({
        id: 'photo-1',
        project_id: 'project-1',
        s3_key: 'project-photos/project-1/missing.jpg',
      }),
    });
    const photoDelete = chain();
    const activityInsert = chain();
    const missingError = new Error('No such key');
    missingError.name = 'NoSuchKey';
    mockS3Send.mockRejectedValue(missingError);

    const photoQueries = [photoRead, photoDelete];
    db.mockImplementation((table) => {
      if (table === 'projects') return projectRead;
      if (table === 'project_photos') return photoQueries.shift();
      if (table === 'activity_log') return activityInsert;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1/photos/photo-1`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer tech-1' },
      });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.ok).toBe(true);
      expect(photoDelete.del).toHaveBeenCalledTimes(1);
      expect(activityInsert.insert).toHaveBeenCalledWith(expect.objectContaining({
        admin_user_id: 'tech-1',
        action: 'project_photo_deleted',
        metadata: expect.objectContaining({ photo_id: 'photo-1' }),
      }));
    });
  });

  test('applicators endpoint withholds expired license numbers and only defaults a tech to themselves', async () => {
    const technicianRows = [
      // Printed name set: certificates get the full legal name while the
      // casual display name rides along as legacyName for old-draft matching.
      { id: 'tech-1', name: 'Adam', applicator_printed_name: 'Adam Benetti', fl_applicator_license: 'JF111111', license_expiry: '2099-01-01' },
      { id: 'tech-2', name: 'Jose Alvarado', fl_applicator_license: 'JF222222', license_expiry: '2020-01-01' },
      { id: 'tech-3', name: 'Jacob Heaton', fl_applicator_license: 'JF333333', license_expiry: null },
      { id: 'tech-4', name: 'Sam Rivera', fl_applicator_license: '', license_expiry: null },
      // Expires today (ET): still valid through the end of the expiry day —
      // the date-only comparison must not flip early at UTC midnight.
      { id: 'tech-5', name: 'Dana Ortiz', fl_applicator_license: 'JF555555', license_expiry: etDateString() },
    ];
    db.mockImplementation((table) => {
      if (table === 'technicians') return chain({ select: jest.fn().mockResolvedValue(technicianRows) });
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/applicators`, {
        headers: { Authorization: 'Bearer tech-1' },
      });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.applicators).toEqual([
        // Printed name wins for the certificate; legacyName carries the old
        // display name so drafts saved as "Adam" still match and upgrade.
        { id: 'tech-1', name: 'Adam Benetti', legacyName: 'Adam', fdacsId: 'JF111111' },
        // Expired license: the tech stays pickable, the number is withheld.
        { id: 'tech-2', name: 'Jose Alvarado', legacyName: 'Jose Alvarado', fdacsId: null },
        // No expiry on file counts as active (same as admin-compliance-v2).
        { id: 'tech-3', name: 'Jacob Heaton', legacyName: 'Jacob Heaton', fdacsId: 'JF333333' },
        { id: 'tech-4', name: 'Sam Rivera', legacyName: 'Sam Rivera', fdacsId: null },
        { id: 'tech-5', name: 'Dana Ortiz', legacyName: 'Dana Ortiz', fdacsId: 'JF555555' },
      ]);
      expect(body.defaultTechnicianId).toBe('tech-1');
      expect(body.sessionTechnicianId).toBe('tech-1');

      const adminRes = await fetch(`${baseUrl}/admin/projects/applicators`, {
        headers: { Authorization: 'Bearer admin' },
      });
      const adminBody = await adminRes.json();
      expect(adminRes.status).toBe(200);
      expect(adminBody.defaultTechnicianId).toBe(null);
      // The certificate has no default for an admin; the WDO signature box still knows who is signing.
      expect(adminBody.sessionTechnicianId).toBeTruthy();
    });
  });

  test('GET /types tells the WDO form to look its property up by itself only while the switch is on', async () => {
    const before = process.env.GATE_WDO_AUTO_LOOKUP;
    try {
      await withServer(async (baseUrl) => {
        for (const [value, expected] of [[undefined, false], ['1', false], ['true', true]]) {
          if (value === undefined) delete process.env.GATE_WDO_AUTO_LOOKUP; else process.env.GATE_WDO_AUTO_LOOKUP = value;
          const res = await fetch(`${baseUrl}/admin/projects/types`, { headers: { Authorization: 'Bearer tech-1' } });
          expect(res.status).toBe(200);
          expect((await res.json()).wdoAutoLookup).toBe(expected);
        }
      });
    } finally {
      if (before === undefined) delete process.env.GATE_WDO_AUTO_LOOKUP; else process.env.GATE_WDO_AUTO_LOOKUP = before;
    }
  });

  // Applicator identity + Poison Control preview fields (Codex P1,
  // 2026-09-26) — GET /:id must carry the SAME resolved values as the
  // public report, computed via the shared resolveProjectReportPreviewFields.
  test('GET /:id resolves the applicator from the linked service_records technician, never the creator', async () => {
    const projectRead = chain({
      first: jest.fn().mockResolvedValue({
        id: 'project-1',
        customer_id: 'customer-1',
        project_type: 'termite_treatment',
        project_date: '2026-06-11',
        created_by_tech_id: 'tech-1',
        tech_name: 'Office Tech',
        service_record_id: 'sr-1',
        findings: { treatment_method: 'Trenching', epa_registration: '12345-6' },
      }),
    });
    const serviceRecordRead = chain({ first: jest.fn().mockResolvedValue({ technician_id: 'tech-performer' }) });
    const technicianRead = chain({
      first: jest.fn().mockResolvedValue({
        id: 'tech-performer', name: 'Taylor Performer', fl_applicator_license: 'FA-PERFORM', license_expiry: '2027-01-01',
      }),
    });
    db.mockImplementation((table) => {
      if (table === 'projects as p') return projectRead;
      if (table === 'project_photos') return chain({ orderBy: jest.fn().mockResolvedValue([]) });
      if (table === 'service_records') return serviceRecordRead;
      if (table === 'technicians') return technicianRead;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-1`, {
        headers: { Authorization: 'Bearer tech-1' },
      });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.project.applicator_name).toBe('Taylor Performer');
      expect(body.project.applicator_fdacs_id).toBe('FA-PERFORM');
      // tech_name (the creator join) is untouched.
      expect(body.project.tech_name).toBe('Office Tech');
    });
  });

  test('GET /:id poison_control reflects the canonical typed treatment verdict', async () => {
    const technicianRead = chain({
      first: jest.fn().mockResolvedValue({
        id: 'tech-1', name: 'Adam Benetti', fl_applicator_license: 'JF111111', license_expiry: null,
      }),
    });
    const deviceOnlyRead = chain({
      first: jest.fn().mockResolvedValue({
        id: 'project-2',
        customer_id: 'customer-1',
        project_type: 'termite_treatment',
        project_date: '2026-06-11',
        created_by_tech_id: 'tech-1',
        findings: { treatment_method: 'Bait station setup', epa_registration: '12345-6' },
      }),
    });
    db.mockImplementation((table) => {
      if (table === 'projects as p') return deviceOnlyRead;
      if (table === 'project_photos') return chain({ orderBy: jest.fn().mockResolvedValue([]) });
      if (table === 'technicians') return technicianRead;
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects/project-2`, {
        headers: { Authorization: 'Bearer tech-1' },
      });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.project.poison_control).toBe(false);
    });
  });
});

// #2717 server hardening: one visit, one report. POST /admin/projects
// refuses a create for an already-reported visit with a 409
// visit_already_reported naming the existing project — a silent
// return-the-existing-row success would let the client discard freshly
// typed findings (Codex P2 on #2732). A lost create race (unique index
// 23505) resolves to the same contract.
describe('POST /admin/projects one-report-per-visit conflict', () => {
  afterEach(() => {
    delete db.schema;
  });

  const wdoBody = JSON.stringify({
    customer_id: 'customer-1',
    project_type: 'wdo_inspection',
    scheduled_service_id: 'svc-legacy',
  });

  function mockTables(projectsFactory) {
    db.mockImplementation((table) => {
      if (table === 'customers') return chain({ first: jest.fn().mockResolvedValue({ id: 'customer-1' }) });
      if (table === 'scheduled_services') return chain({
        first: jest.fn().mockResolvedValue({
          id: 'svc-legacy', service_id: null, service_type: 'WDO Inspection',
          customer_id: 'customer-1', scheduled_date: '2026-07-13',
        }),
      });
      if (table === 'services') return chain({ first: jest.fn().mockResolvedValue(undefined) });
      if (table === 'service_completion_profiles') return modeAwareProfilesChain({ flipped: [], backed: [], first: undefined });
      if (table === 'projects') return projectsFactory();
      if (table === 'activity_log') return chain();
      throw new Error(`Unexpected table query: ${table}`);
    });
  }

  test('409s with the existing linked project instead of inserting a duplicate', async () => {
    db.schema = { hasTable: jest.fn().mockResolvedValue(true) };
    const existing = {
      id: 'project-existing', customer_id: 'customer-1',
      project_type: 'wdo_inspection', status: 'draft', scheduled_service_id: 'svc-legacy',
    };
    const projectsInsert = jest.fn();
    mockTables(() => chain({
      first: jest.fn().mockResolvedValue(existing),
      insert: projectsInsert,
    }));

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: wdoBody,
      });
      const body = await res.json();
      expect(res.status).toBe(409);
      expect(body.code).toBe('visit_already_reported');
      expect(body.project.id).toBe('project-existing');
      expect(projectsInsert).not.toHaveBeenCalled();
    });
  });

  test('a legacy record-only report (NULL scheduled link) still blocks the visit', async () => {
    // Pre-hardening rows can carry scheduled_service_id = NULL while their
    // service record points at the visit — the direct-column lookup (and the
    // partial unique index) never see them (Codex round-2 P2). The lookup
    // must join the project's service record and OR its scheduled link into
    // the match, or the visit mints a second report.
    db.schema = { hasTable: jest.fn().mockResolvedValue(true) };
    const legacy = {
      id: 'project-record-only', customer_id: 'customer-1',
      project_type: 'wdo_inspection', status: 'sent',
      scheduled_service_id: null, service_record_id: 'rec-legacy',
    };
    const projectsInsert = jest.fn();
    const lookup = chain({
      first: jest.fn().mockResolvedValue(legacy),
      insert: projectsInsert,
    });
    mockTables(() => lookup);

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: wdoBody,
      });
      const body = await res.json();
      expect(res.status).toBe(409);
      expect(body.code).toBe('visit_already_reported');
      expect(body.project.id).toBe('project-record-only');
      expect(projectsInsert).not.toHaveBeenCalled();
      expect(lookup.leftJoin).toHaveBeenCalledWith('service_records', 'projects.service_record_id', 'service_records.id');
      const groupedWhere = lookup.where.mock.calls
        .map(([arg]) => arg)
        .find((arg) => typeof arg === 'function');
      expect(groupedWhere).toBeDefined();
      const grouped = { where: jest.fn(), orWhere: jest.fn() };
      grouped.where.mockReturnValue(grouped);
      grouped.orWhere.mockReturnValue(grouped);
      groupedWhere.call(grouped, grouped);
      expect(grouped.where).toHaveBeenCalledWith('projects.scheduled_service_id', 'svc-legacy');
      expect(grouped.orWhere).toHaveBeenCalledWith('service_records.scheduled_service_id', 'svc-legacy');
    });
  });

  test('a lost same-visit create race (unique-violation 23505) resolves to the winner', async () => {
    db.schema = { hasTable: jest.fn().mockResolvedValue(true) };
    const winner = {
      id: 'project-winner', customer_id: 'customer-1',
      project_type: 'wdo_inspection', status: 'draft', scheduled_service_id: 'svc-legacy',
    };
    let projectsCalls = 0;
    mockTables(() => {
      projectsCalls += 1;
      // 1st: pre-insert lookup misses (the race window); 2nd: insert hits
      // the partial unique index; 3rd: post-conflict lookup finds the winner.
      if (projectsCalls === 1) return chain({ first: jest.fn().mockResolvedValue(undefined) });
      if (projectsCalls === 2) {
        const dupErr = Object.assign(
          new Error('duplicate key value violates unique constraint "projects_scheduled_service_id_unique"'),
          { code: '23505' },
        );
        return chain({ returning: jest.fn().mockRejectedValue(dupErr) });
      }
      return chain({ first: jest.fn().mockResolvedValue(winner) });
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: wdoBody,
      });
      const body = await res.json();
      expect(res.status).toBe(409);
      expect(body.code).toBe('visit_already_reported');
      expect(body.project.id).toBe('project-winner');
    });
  });

  test('persists pre-save property_profile and wdo_history on WDO project creation', async () => {
    db.schema = { hasTable: jest.fn().mockResolvedValue(true) };
    const insertMock = jest.fn().mockReturnThis();
    let projectsCalls = 0;
    mockTables(() => {
      projectsCalls += 1;
      if (projectsCalls === 1) return chain({ first: jest.fn().mockResolvedValue(undefined) });
      if (projectsCalls === 2) {
        return chain({
          columnInfo: jest.fn().mockResolvedValue({ property_profile: {}, wdo_history: {} }),
        });
      }
      return chain({
        insert: insertMock,
        returning: jest.fn().mockResolvedValue([{
          id: 'project-with-cache',
          customer_id: 'customer-1',
          project_type: 'wdo_inspection',
          status: 'draft',
          scheduled_service_id: 'svc-legacy',
        }]),
      });
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/projects`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customer_id: 'customer-1',
          project_type: 'wdo_inspection',
          scheduled_service_id: 'svc-legacy',
          property_profile: { foundationType: 'Slab', yearBuilt: 2015 },
          wdo_history: { previousTreatment: 'no', permits: [] },
        }),
      });
      expect(res.status).toBe(200);
      expect(insertMock).toHaveBeenCalledWith(expect.objectContaining({
        property_profile: JSON.stringify({ foundationType: 'Slab', yearBuilt: 2015 }),
        wdo_history: JSON.stringify({ previousTreatment: 'no', permits: [] }),
      }));
    });
  });
});
