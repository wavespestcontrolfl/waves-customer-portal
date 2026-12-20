process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const users = {
      admin: { id: 'admin-1', role: 'admin', email: 'owner@example.com', name: 'Owner' },
      tech: { id: 'tech-1', role: 'technician', email: 'tech@example.com', name: 'Tech' },
    };
    const user = users[token];
    if (!user) return res.status(401).json({ error: 'Admin authentication required' });
    req.technician = user;
    req.technicianId = user.id;
    req.techRole = user.role;
    return next();
  },
  requireAdmin: (req, res, next) => (
    req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })
  ),
}));
jest.mock('../services/sendgrid-mail', () => ({
  isConfigured: jest.fn(() => false),
  newsletterGroupId: jest.fn(() => null),
  serviceGroupId: jest.fn(() => null),
  unsubscribeUrl: jest.fn((token) => `https://example.com/unsubscribe/${token}`),
}));

const express = require('express');
const db = require('../models/db');
const emailTemplatesRouter = require('../routes/admin-email-templates');

function chain({
  result = [],
  first,
  returning,
  countFirst,
  columnInfo,
  updateResult = 1,
  deleteResult = 1,
} = {}) {
  const q = {};
  [
    'where',
    'whereIn',
    'whereRaw',
    'whereNull',
    'whereNotNull',
    'whereIn',
    'whereNotIn',
    'leftJoin',
    'join',
    'select',
    'orderBy',
    'groupBy',
    'limit',
    'max',
    'count',
    'forUpdate',
  ].forEach((method) => {
    q[method] = jest.fn(() => q);
  });
  q.modify = jest.fn((fn) => { if (typeof fn === 'function') fn(q); return q; });
  q.insert = jest.fn(() => q);
  q.update = jest.fn(() => q);
  q.del = jest.fn(async () => deleteResult);
  q.first = jest.fn(async () => (countFirst !== undefined ? countFirst : first));
  q.returning = jest.fn(async () => returning || []);
  q.columnInfo = jest.fn(async () => columnInfo || {});
  q.then = (resolve, reject) => Promise.resolve(result).then(resolve, reject);
  q.catch = (reject) => Promise.resolve(result).catch(reject);
  q.update.then = (resolve, reject) => Promise.resolve(updateResult).then(resolve, reject);
  return q;
}

function setDbQueues(queues) {
  const tableQueues = new Map(Object.entries(queues));
  db.mockImplementation((table) => {
    const queue = tableQueues.get(table);
    if (!queue || !queue.length) {
      throw new Error(`Unexpected db table ${table}`);
    }
    return queue.shift();
  });
  return tableQueues;
}

function setTransactionQueues(queues) {
  const tableQueues = new Map(Object.entries(queues));
  const trx = jest.fn((table) => {
    const queue = tableQueues.get(table);
    if (!queue || !queue.length) {
      throw new Error(`Unexpected trx table ${table}`);
    }
    return queue.shift();
  });
  db.transaction = jest.fn(async (fn) => fn(trx));
  return trx;
}

function appServer() {
  const app = express();
  app.use(express.json());
  app.use('/admin/email-templates', emailTemplatesRouter);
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

function authHeaders(extra = {}) {
  return {
    Authorization: 'Bearer admin',
    ...extra,
  };
}

describe('admin email template routes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.schema = { hasTable: jest.fn() };
    db.raw = jest.fn((sql) => sql);
    db.transaction = jest.fn();
  });

  test('requires an admin user before route handlers run', async () => {
    await withServer(async (baseUrl) => {
      const unauthenticated = await fetch(`${baseUrl}/admin/email-templates`);
      expect(unauthenticated.status).toBe(401);
      expect(await unauthenticated.json()).toEqual({ error: 'Admin authentication required' });

      const technician = await fetch(`${baseUrl}/admin/email-templates`, {
        headers: { Authorization: 'Bearer tech' },
      });
      expect(technician.status).toBe(403);
      expect(await technician.json()).toEqual({ error: 'Admin access required' });
      expect(db).not.toHaveBeenCalled();
    });
  });

  test('returns recent email template render issues', async () => {
    const auditQuery = chain({
      result: [{
        id: 'audit-1',
        created_at: '2026-05-25T12:00:00.000Z',
        metadata: {
          template_key: 'estimate.expiring_notice',
          event_type: 'missing_payload',
          workflow: 'estimate.expiring_notice:est-1',
          entity_type: 'estimate',
          entity_id: '11111111-1111-1111-1111-111111111111',
          reason: 'Missing required variables: expires_at',
          unresolved_placeholders: ['expires_at'],
        },
      }],
    });
    setDbQueues({
      audit_log: [auditQuery],
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/email-templates/issues?limit=10`, {
        headers: authHeaders(),
      });
      expect(res.status).toBe(200);
      expect(auditQuery.limit).toHaveBeenCalledWith(10);
      expect(await res.json()).toEqual({
        issues: [{
          id: 'audit-1',
          created_at: '2026-05-25T12:00:00.000Z',
          template_key: 'estimate.expiring_notice',
          event_type: 'missing_payload',
          workflow: 'estimate.expiring_notice:est-1',
          entity_type: 'estimate',
          entity_id: '11111111-1111-1111-1111-111111111111',
          reason: 'Missing required variables: expires_at',
          unresolved_placeholders: ['expires_at'],
        }],
      });
    });
  });

  test('clamps email template issue limit to a positive integer', async () => {
    const auditQuery = chain({ result: [] });
    db.mockImplementation(() => auditQuery);

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/email-templates/issues?limit=-5`, {
        headers: authHeaders(),
      });
      expect(res.status).toBe(200);
      expect(auditQuery.limit).toHaveBeenCalledWith(1);
    });
  });

  test('updates template settings and normalizes variable contracts', async () => {
    const existing = {
      id: 'template-1',
      template_key: 'estimate.expiring_notice',
      name: 'Old name',
      mode: 'service',
      purpose: 'estimate',
      legal_classification: 'transactional_relationship',
      audience: 'customer',
      message_priority: 'normal',
      content_sensitivity: 'normal',
      send_stream: 'service_operational',
      suppression_group_key: 'service_operational',
      layout_wrapper_id: 'service_default_v1',
      from_name: 'Waves Pest Control',
      from_email: 'contact@wavespestcontrol.com',
      reply_to: 'contact@wavespestcontrol.com',
      allowed_variables: '[]',
      required_variables: '[]',
      optional_variables: '[]',
      status: 'draft',
    };
    const loadQuery = chain({ first: existing });
    const updateQuery = chain();
    const updatedQuery = chain({
      first: {
        ...existing,
        name: 'Estimate Expiring Notice',
        allowed_variables: '["first_name","estimate_url"]',
      },
    });
    // Lock, read, write and re-read in ONE transaction (Codex #4918 r18):
    // the row is locked before it is read, so an edit waiting behind a
    // migration merges onto what that migration wrote.
    setTransactionQueues({
      email_templates: [loadQuery, updateQuery, updatedQuery],
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/email-templates/estimate.expiring_notice`, {
        method: 'PUT',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          name: 'Estimate Expiring Notice',
          mode: 'service',
          sendStream: 'service_operational',
          defaultCtaLabel: 'View estimate',
          defaultCtaUrlVariable: 'estimate_url',
          allowedVariables: 'first_name, estimate_url',
          requiredVariables: ['first_name'],
          optionalVariables: '["estimate_url"]',
          fromEmail: 'Service@Example.COM',
          suppressionGroupKey: null,
        }),
      });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.template.name).toBe('Estimate Expiring Notice');
      expect(db.transaction).toHaveBeenCalledTimes(1);
      expect(loadQuery.where).toHaveBeenCalledWith({ template_key: 'estimate.expiring_notice' });
      expect(loadQuery.forUpdate).toHaveBeenCalled();
      expect(loadQuery.forUpdate.mock.invocationCallOrder[0]).toBeLessThan(loadQuery.first.mock.invocationCallOrder[0]);
      expect(updateQuery.update).toHaveBeenCalledWith(expect.objectContaining({
        name: 'Estimate Expiring Notice',
        from_email: 'service@example.com',
        default_cta_label: 'View estimate',
        default_cta_url_variable: 'estimate_url',
        suppression_group_key: null,
        allowed_variables: '["first_name","estimate_url"]',
        required_variables: '["first_name"]',
        optional_variables: '["estimate_url"]',
      }));
    });
  });

  test('a new template starts off, because it has no published version yet', async () => {
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/email-templates`, {
        method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ template_key: 'example.new', name: 'Example', status: 'active' }),
      });
      expect(res.status).toBe(409);
    });
    expect(db).not.toHaveBeenCalled();
  });

  test.each([
    ['a template with no published version', { status: 'draft', active_version_id: null }, 409],
    ['a template with a published version', { status: 'paused', active_version_id: 'version-1' }, 200],
    ['a template that is on already', { status: 'active', active_version_id: null }, 200],
  ])('turning on %s', async (_label, row, status) => {
    const existing = { id: 'template-1', template_key: 'example.notice', name: 'Example', mode: 'service', send_stream: 'service_operational', ...row };
    const updateQuery = chain();
    setTransactionQueues({ email_templates: [chain({ first: existing }), updateQuery, chain({ first: { ...existing, status: 'active' } })] });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/email-templates/example.notice`, {
        method: 'PUT', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ status: 'active' }),
      });
      expect(res.status).toBe(status);
      if (status === 409) expect((await res.json()).error).toBe('Publish a version before you turn this template on.');
    });
    expect(updateQuery.update).toHaveBeenCalledTimes(status === 409 ? 0 : 1);
  });

  test('rejects invalid template settings before writing', async () => {
    const loadQuery = chain({
      first: {
        id: 'template-1',
        template_key: 'bad.settings',
        name: 'Bad settings',
        mode: 'service',
        send_stream: 'service_operational',
      },
    });
    const trx = setTransactionQueues({ email_templates: [loadQuery] });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/email-templates/bad.settings`, {
        method: 'PUT',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ sendStream: 'raw_provider_stream' }),
      });
      const body = await res.json();

      expect(res.status).toBe(400);
      expect(body.error).toMatch(/sendStream must be one of/);
      expect(trx).toHaveBeenCalledTimes(1); // the locked read only — nothing written
      expect(loadQuery.update).not.toHaveBeenCalled();
    });
  });

  test('rejects invalid template keys on create', async () => {
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/email-templates`, {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ templateKey: '../bad', name: 'Bad template' }),
      });
      const body = await res.json();

      expect(res.status).toBe(400);
      expect(body.error).toMatch(/templateKey must be a stable key/);
      expect(db).not.toHaveBeenCalled();
    });
  });

  test('reads a template detail payload with versions and fixtures', async () => {
    const template = { id: 'template-1', template_key: 'estimate.expiring_notice', name: 'Estimate expiring' };
    const versions = [{ id: 'version-1', template_id: 'template-1', status: 'active' }];
    const fixtures = [{ id: 'fixture-1', template_id: 'template-1', name: 'Default', is_default: true }];
    setDbQueues({
      email_templates: [chain({ first: template })],
      email_template_versions: [chain({ result: versions })],
      email_template_fixtures: [chain({ result: fixtures })],
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/email-templates/estimate.expiring_notice`, {
        headers: authHeaders(),
      });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body).toEqual({ template, versions, fixtures });
    });
  });

  test('creates a default fixture and clears the previous default in one transaction', async () => {
    const template = { id: 'template-1', template_key: 'estimate.expiring_notice' };
    const clearDefaultQuery = chain();
    const insertQuery = chain({
      returning: [{ id: 'fixture-1', template_id: 'template-1', name: 'Happy path', is_default: true }],
    });
    setDbQueues({
      email_templates: [chain({ first: template })],
    });
    setTransactionQueues({
      email_template_fixtures: [clearDefaultQuery, insertQuery],
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/email-templates/estimate.expiring_notice/fixtures`, {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          name: 'Happy path',
          isDefault: true,
          payload: { first_name: 'Sam', estimate_url: 'https://example.com/estimate' },
        }),
      });
      const body = await res.json();

      expect(res.status).toBe(201);
      expect(body.fixture.id).toBe('fixture-1');
      expect(clearDefaultQuery.where).toHaveBeenCalledWith({ template_id: 'template-1' });
      expect(clearDefaultQuery.update).toHaveBeenCalledWith(expect.objectContaining({ is_default: false }));
      expect(insertQuery.insert).toHaveBeenCalledWith(expect.objectContaining({
        template_id: 'template-1',
        name: 'Happy path',
        is_default: true,
        payload: JSON.stringify({ first_name: 'Sam', estimate_url: 'https://example.com/estimate' }),
      }));
    });
  });

  test('updates fixture payloads and default state', async () => {
    const existing = {
      id: 'fixture-1',
      template_id: 'template-1',
      template_key: 'estimate.expiring_notice',
      name: 'Old fixture',
      is_default: false,
    };
    const clearDefaultQuery = chain();
    const updateFixtureQuery = chain({
      returning: [{ ...existing, name: 'Updated fixture', is_default: true }],
    });
    setDbQueues({
      'email_template_fixtures as f': [chain({ first: existing })],
    });
    setTransactionQueues({
      email_template_fixtures: [clearDefaultQuery, updateFixtureQuery],
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/email-templates/fixtures/fixture-1`, {
        method: 'PUT',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          name: 'Updated fixture',
          isDefault: true,
          payload: { first_name: 'Lee' },
        }),
      });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.fixture.name).toBe('Updated fixture');
      expect(clearDefaultQuery.where).toHaveBeenCalledWith({ template_id: 'template-1' });
      expect(updateFixtureQuery.where).toHaveBeenCalledWith({ id: 'fixture-1' });
      expect(updateFixtureQuery.update).toHaveBeenCalledWith(expect.objectContaining({
        name: 'Updated fixture',
        is_default: true,
        payload: JSON.stringify({ first_name: 'Lee' }),
      }));
    });
  });

  test('rejects fixture payloads that are not JSON objects', async () => {
    setDbQueues({
      email_templates: [chain({ first: { id: 'template-1', template_key: 'estimate.expiring_notice' } })],
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/email-templates/estimate.expiring_notice/fixtures`, {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ name: 'Bad payload', payload: ['not', 'an', 'object'] }),
      });
      const body = await res.json();

      expect(res.status).toBe(400);
      expect(body.error).toBe('payload must be a JSON object');
      expect(db.transaction).not.toHaveBeenCalled();
    });
  });

  test('deletes a default fixture and promotes the oldest fallback', async () => {
    const existing = {
      id: 'fixture-1',
      template_id: 'template-1',
      template_key: 'estimate.expiring_notice',
      is_default: true,
    };
    const deleteQuery = chain();
    const fallbackQuery = chain({ first: { id: 'fixture-2', template_id: 'template-1' } });
    const promoteQuery = chain();
    setDbQueues({
      'email_template_fixtures as f': [chain({ first: existing })],
    });
    setTransactionQueues({
      email_template_fixtures: [deleteQuery, fallbackQuery, promoteQuery],
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/email-templates/fixtures/fixture-1`, {
        method: 'DELETE',
        headers: authHeaders(),
      });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body).toEqual({ deleted: true });
      expect(deleteQuery.where).toHaveBeenCalledWith({ id: 'fixture-1' });
      expect(deleteQuery.del).toHaveBeenCalled();
      expect(fallbackQuery.where).toHaveBeenCalledWith({ template_id: 'template-1' });
      expect(promoteQuery.where).toHaveBeenCalledWith({ id: 'fixture-2' });
      expect(promoteQuery.update).toHaveBeenCalledWith(expect.objectContaining({ is_default: true }));
    });
  });

  test('protects operational email templates from hard delete', async () => {
    const lockQuery = chain({
      first: {
        id: 'template-1',
        template_key: 'estimate.delivery',
        status: 'active',
      },
    });
    setTransactionQueues({
      email_templates: [lockQuery],
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/email-templates/estimate.delivery`, {
        method: 'DELETE',
        headers: authHeaders(),
      });
      const body = await res.json();

      expect(res.status).toBe(409);
      expect(body).toEqual({ error: 'template is protected from hard delete' });
      expect(lockQuery.forUpdate).toHaveBeenCalled();
      expect(lockQuery.del).not.toHaveBeenCalled();
    });
  });

  test('requires email templates to be draft or archived before hard delete', async () => {
    const lockQuery = chain({
      first: {
        id: 'template-1',
        template_key: 'custom.active',
        status: 'active',
      },
    });
    setTransactionQueues({
      email_templates: [lockQuery],
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/email-templates/custom.active`, {
        method: 'DELETE',
        headers: authHeaders(),
      });
      const body = await res.json();

      expect(res.status).toBe(409);
      expect(body).toEqual({ error: 'template must be draft or archived before hard delete' });
      expect(lockQuery.forUpdate).toHaveBeenCalled();
      expect(lockQuery.del).not.toHaveBeenCalled();
    });
  });

  test('cleans up legacy email_template_automations rows when deleting a draft/archived template (#8620 deadlock fix)', async () => {
    const lockQuery = chain({ first: { id: 'template-1', template_key: 'custom.orphan', status: 'draft' } });
    const deleteAutomationsQuery = chain();
    const deleteTemplateQuery = chain();
    setTransactionQueues({
      email_template_automations: [deleteAutomationsQuery],
      email_templates: [lockQuery, deleteTemplateQuery],
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/email-templates/custom.orphan`, {
        method: 'DELETE',
        headers: authHeaders(),
      });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body).toEqual({ deleted: true });
      expect(lockQuery.forUpdate).toHaveBeenCalled();
      expect(deleteAutomationsQuery.where).toHaveBeenCalledWith({ template_key: 'custom.orphan' });
      expect(deleteAutomationsQuery.del).toHaveBeenCalled();
      expect(deleteTemplateQuery.where).toHaveBeenCalledWith({ id: 'template-1' });
      expect(deleteTemplateQuery.del).toHaveBeenCalled();
    });
  });

  test('deletes an unreferenced email template inside a transaction', async () => {
    const lockQuery = chain({ first: { id: 'template-1', template_key: 'orphan.template', status: 'draft' } });
    const deleteAutomationsQuery = chain();
    const deleteQuery = chain();
    setTransactionQueues({
      email_template_automations: [deleteAutomationsQuery],
      email_templates: [lockQuery, deleteQuery],
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/email-templates/orphan.template`, {
        method: 'DELETE',
        headers: authHeaders(),
      });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body).toEqual({ deleted: true });
      expect(lockQuery.forUpdate).toHaveBeenCalled();
      expect(deleteAutomationsQuery.where).toHaveBeenCalledWith({ template_key: 'orphan.template' });
      expect(deleteAutomationsQuery.del).toHaveBeenCalled();
      expect(deleteQuery.where).toHaveBeenCalledWith({ id: 'template-1' });
      expect(deleteQuery.del).toHaveBeenCalled();
    });
  });

  test('enriches suppressions with the matching customer and blocked-send tallies', async () => {
    const suppressionRows = [
      {
        id: 'sup-1',
        email: 'Bad@Example.com',
        group_key: null,
        suppression_type: 'bounce',
        status: 'active',
        suppressed_at: '2026-07-01T00:00:00.000Z',
      },
      {
        id: 'sup-2',
        email: 'orphan@example.com',
        group_key: null,
        suppression_type: 'bounce',
        status: 'active',
        suppressed_at: '2026-07-02T00:00:00.000Z',
      },
    ];
    const customerRows = [
      {
        id: 'cust-1',
        first_name: 'Pat',
        last_name: 'Jones',
        phone: '+19415550100',
        pipeline_stage: 'active_customer',
        email: 'bad@example.com',
        service_contact_email: null,
        service_contact2_email: null,
        service_contact3_email: null,
      },
    ];
    const blockedRows = [
      { email_lc: 'bad@example.com', blocked_count: '3', last_blocked_at: '2026-07-06T14:00:00.000Z' },
    ];
    const customersQuery = chain({ result: customerRows });
    setDbQueues({
      'email_suppressions as s': [chain({ result: suppressionRows })],
      customers: [customersQuery],
      'notification_prefs as np': [chain({ result: [] })],
      email_messages: [chain({ result: blockedRows })],
      email_suppressions: [chain({ result: [{ group_key: null, suppression_type: 'bounce', count: '2' }] })],
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/email-templates/suppressions`, {
        headers: authHeaders(),
      });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.suppressions).toHaveLength(2);
      const [matched, orphan] = body.suppressions;
      expect(matched.customer).toEqual({
        id: 'cust-1',
        first_name: 'Pat',
        last_name: 'Jones',
        phone: '+19415550100',
        pipeline_stage: 'active_customer',
        matched_field: 'email',
      });
      expect(matched.blocked_count).toBe(3);
      expect(matched.last_blocked_at).toBe('2026-07-06T14:00:00.000Z');
      expect(orphan.customer).toBeNull();
      expect(orphan.blocked_count).toBe(0);
      expect(orphan.last_blocked_at).toBeNull();
      expect(body.stats).toEqual([{ group_key: null, suppression_type: 'bounce', count: 2 }]);
      expect(customersQuery.whereNull).toHaveBeenCalledWith('deleted_at');
    });
  });

  test('falls back to notification_prefs.billing_email when no customers column matches', async () => {
    const suppressionRows = [
      {
        id: 'sup-1',
        email: 'Billing@Example.com',
        group_key: null,
        suppression_type: 'bounce',
        status: 'active',
        suppressed_at: '2026-07-01T00:00:00.000Z',
      },
    ];
    const billingRows = [
      {
        id: 'cust-2',
        first_name: 'Robin',
        last_name: 'Vale',
        phone: '+19415550111',
        pipeline_stage: 'active_customer',
        billing_email_lc: 'billing@example.com',
      },
    ];
    const billingQuery = chain({ result: billingRows });
    setDbQueues({
      'email_suppressions as s': [chain({ result: suppressionRows })],
      customers: [chain({ result: [] })],
      'notification_prefs as np': [billingQuery],
      email_messages: [chain({ result: [] })],
      email_suppressions: [chain({ result: [] })],
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/email-templates/suppressions`, {
        headers: authHeaders(),
      });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.suppressions).toHaveLength(1);
      expect(body.suppressions[0].customer).toEqual({
        id: 'cust-2',
        first_name: 'Robin',
        last_name: 'Vale',
        phone: '+19415550111',
        pipeline_stage: 'active_customer',
        matched_field: 'billing_email',
      });
      expect(billingQuery.join).toHaveBeenCalledWith('customers as c', 'c.id', 'np.customer_id');
      expect(billingQuery.whereNull).toHaveBeenCalledWith('c.deleted_at');
    });
  });
});

describe('onboarding audience checks in the existing admin preview', () => {
  const appointmentId = '00000000-0000-4000-8000-000000000101';
  const EmailTemplates = require('../services/email-template-library');
  const intro = require('../services/recurring-app-intro-email');
  let templateKey;

  beforeEach(() => {
    jest.clearAllMocks();
    templateKey = 'app_intro';
    jest.spyOn(EmailTemplates, 'renderVersion').mockResolvedValue({ html: '<p>Fixture content</p>', text: 'Fixture content' });
    jest.spyOn(EmailTemplates, 'loadVersion').mockImplementation(async () => ({ template: { template_key: templateKey } }));
    jest.spyOn(EmailTemplates, 'sendTemplate').mockResolvedValue({ sent: false });
    jest.spyOn(intro, 'appIntroEligibility').mockResolvedValue({ eligible: true, reason: 'first_visit' });
    jest.spyOn(intro, 'isEnabled').mockReturnValue(true);
    db.raw = jest.fn(sql => sql);
  });
  afterEach(() => jest.restoreAllMocks());

  test.each([false, true])('shows the widened intro audience for a non-member appointment (recurring %s)', async recurring => {
    const service = { id: appointmentId, customer_id: 'customer-1', is_recurring: recurring };
    setDbQueues({ scheduled_services: [chain({ first: service })], customers: [chain({ first: { id: 'customer-1', waveguard_tier: null } })] });
    await withServer(async baseUrl => {
      const res = await fetch(`${baseUrl}/admin/email-templates/versions/version-1/preview`, {
        method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ payload: {}, scheduledServiceId: appointmentId }),
      });
      expect(res.status).toBe(200);
      expect((await res.json()).audiencePreview).toMatchObject({ scheduledServiceId: appointmentId, templateKey, before: false, after: true, gateEnabled: true });
    });
    expect(intro.appIntroEligibility).toHaveBeenCalledWith(service);
    expect(EmailTemplates.sendTemplate).not.toHaveBeenCalled();
  });

  test('rejects a malformed appointment before reading or rendering', async () => {
    await withServer(async baseUrl => {
      const res = await fetch(`${baseUrl}/admin/email-templates/versions/version-1/preview`, {
        method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ scheduledServiceId: 'bad-id' }),
      });
      expect(res.status).toBe(400);
    });
    expect(db).not.toHaveBeenCalled();
    expect(EmailTemplates.renderVersion).not.toHaveBeenCalled();
  });

  test.each([null, 'tech'])('keeps the audience read admin-only: %s', async token => {
    await withServer(async baseUrl => {
      const res = await fetch(`${baseUrl}/admin/email-templates/versions/version-1/preview`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ scheduledServiceId: appointmentId }),
      });
      expect(res.status).toBe(token ? 403 : 401);
    });
    expect(db).not.toHaveBeenCalled();
    expect(EmailTemplates.renderVersion).not.toHaveBeenCalled();
  });
});

// codex #6343 r1: migration 20261019200000 seeds estimate_pdf_note into the
// default fixtures. A test send never attaches a file, so it must not render
// the "a PDF is attached" line; the preview (mails nothing) keeps it.
describe('test sends and the estimate PDF-copy line', () => {
  const EmailTemplates = require('../services/email-template-library');
  const sendgrid = require('../services/sendgrid-mail');
  const NOTE = "Your estimate is attached as a PDF if the link won't open. Reply or call (941) 297-5749 to get started.";
  const post = (baseUrl, route, payload) => fetch(`${baseUrl}/admin/email-templates/versions/version-1/${route}`, {
    method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ payload, toEmail: 'contact@wavespestcontrol.com' }),
  });

  beforeEach(() => {
    jest.clearAllMocks();
    sendgrid.isConfigured.mockReturnValue(true);
    jest.spyOn(EmailTemplates, 'sendTemplate').mockResolvedValue({ sent: true, message: { id: 'm1' } });
    jest.spyOn(EmailTemplates, 'renderVersion').mockResolvedValue({ html: '<p>x</p>', text: 'x' });
  });
  afterEach(() => { jest.restoreAllMocks(); sendgrid.isConfigured.mockReturnValue(false); });

  test('a test send blanks the note and keeps every other fixture value', async () => {
    await withServer(async (baseUrl) => {
      const res = await post(baseUrl, 'test', { first_name: 'Sam', estimate_pdf_note: NOTE });
      expect(res.status).toBe(200);
    });
    expect(EmailTemplates.sendTemplate).toHaveBeenCalledTimes(1);
    const args = EmailTemplates.sendTemplate.mock.calls[0][0];
    expect(args.test).toBe(true);
    expect(args).not.toHaveProperty('attachments');
    expect(args.payload).toEqual({ first_name: 'Sam', estimate_pdf_note: '' });
  });

  test('a test send of any other template, or with no payload, is untouched', async () => {
    await withServer(async (baseUrl) => {
      await post(baseUrl, 'test', { first_name: 'Sam' });
      await post(baseUrl, 'test', undefined);
    });
    expect(EmailTemplates.sendTemplate.mock.calls[0][0].payload).toEqual({ first_name: 'Sam' });
    expect(EmailTemplates.sendTemplate.mock.calls[1][0].payload).toEqual({});
  });

  test('the preview still shows the note: it renders the layout of the attached-PDF send and mails nothing', async () => {
    await withServer(async (baseUrl) => {
      const res = await post(baseUrl, 'preview', { first_name: 'Sam', estimate_pdf_note: NOTE });
      expect(res.status).toBe(200);
    });
    expect(EmailTemplates.renderVersion).toHaveBeenCalledWith('version-1', { first_name: 'Sam', estimate_pdf_note: NOTE }, expect.any(Object));
    expect(EmailTemplates.sendTemplate).not.toHaveBeenCalled();
  });
});
