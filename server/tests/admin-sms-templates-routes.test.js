process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

jest.mock('../models/db', () => jest.fn());
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (token !== 'admin') return res.status(401).json({ error: 'Admin authentication required' });
    req.technician = { id: 'admin-1', role: 'admin' };
    req.technicianId = 'admin-1';
    req.techRole = 'admin';
    return next();
  },
  requireTechOrAdmin: (req, res, next) => (
    ['admin', 'technician'].includes(req.techRole)
      ? next()
      : res.status(403).json({ error: 'Admin access required' })
  ),
  requireAdmin: (req, res, next) => (
    req.techRole === 'admin'
      ? next()
      : res.status(403).json({ error: 'Admin access required' })
  ),
}));

const express = require('express');
const db = require('../models/db');
const smsTemplatesRouter = require('../routes/admin-sms-templates');

function chain({ result = [], first, deleteResult = 1 } = {}) {
  const q = {};
  ['where', 'orderBy', 'insert', 'onConflict', 'ignore', 'merge', 'limit'].forEach((method) => {
    q[method] = jest.fn(() => q);
  });
  q.update = jest.fn(() => q);
  q.first = jest.fn(async () => first);
  q.del = jest.fn(async () => deleteResult);
  q.returning = jest.fn(async () => result);
  q.select = jest.fn(async () => result);
  q.then = (resolve, reject) => Promise.resolve(result).then(resolve, reject);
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
}

function appServer() {
  const app = express();
  app.use(express.json());
  app.use('/admin/sms-templates', smsTemplatesRouter);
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

describe('admin SMS template routes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.schema = {
      hasTable: jest.fn(async () => true),
      hasColumn: jest.fn(async () => true),
    };
  });

  test('GET / is a read only: one select of sms_templates, no table check, no DDL, no seeding insert', async () => {
    db.schema = { hasTable: jest.fn(), hasColumn: jest.fn(), createTable: jest.fn(), alterTable: jest.fn() };
    const list = chain({ result: [{ id: 'sms-1', template_key: 'appointment_reminder', name: 'Appointment reminder', category: 'service', body: 'Hi {first_name}', sort_order: 10 }] });
    setDbQueues({ sms_templates: [list] });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/sms-templates?category=service`, { headers: { Authorization: 'Bearer admin' } });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.templates).toEqual([expect.objectContaining({ id: 'sms-1', can_delete: false })]);
      expect(db).toHaveBeenCalledTimes(1);
      expect(list.insert).not.toHaveBeenCalled();
      expect(list.onConflict).not.toHaveBeenCalled();
      for (const method of ['hasTable', 'hasColumn', 'createTable', 'alterTable']) expect(db.schema[method]).not.toHaveBeenCalled();
    });
  });

  test('protects seeded SMS templates from hard delete', async () => {
    setDbQueues({
      sms_templates: [chain({
        first: {
          id: 'sms-1',
          template_key: 'invoice_sent',
          category: 'billing',
        },
      })],
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/sms-templates/sms-1`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer admin' },
      });
      const body = await res.json();

      expect(res.status).toBe(409);
      expect(body).toEqual({ error: 'template is protected from hard delete' });
      expect(db).toHaveBeenCalledTimes(1);
    });
  });

  test('deletes custom SMS templates', async () => {
    const deleteQuery = chain();
    setDbQueues({
      sms_templates: [
        chain({
          first: {
            id: 'sms-custom-1',
            template_key: 'custom_followup',
            category: 'custom',
          },
        }),
        deleteQuery,
      ],
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/sms-templates/sms-custom-1`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer admin' },
      });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body).toEqual({ success: true });
      expect(deleteQuery.where).toHaveBeenCalledWith({ id: 'sms-custom-1' });
      expect(deleteQuery.del).toHaveBeenCalled();
    });
  });

  test('rejects template body updates with undeclared placeholders', async () => {
    const updateQuery = chain();
    setDbQueues({
      sms_templates: [
        chain({
          first: {
            id: 'sms-1',
            template_key: 'invoice_sent',
            category: 'billing',
            variables: JSON.stringify(['first_name', 'pay_url']),
          },
        }),
        updateQuery,
      ],
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/sms-templates/sms-1`, {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer admin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ body: 'Hello {first_name}, pay here: {bad_url}' }),
      });
      const body = await res.json();

      expect(res.status).toBe(400);
      expect(body).toMatchObject({
        error: 'Template body contains unknown placeholders',
        unknown_placeholders: ['bad_url'],
        allowed_placeholders: ['first_name', 'pay_url'],
      });
      expect(updateQuery.update).not.toHaveBeenCalled();
    });
  });

  test('rejects a rain_out_moved_custom_v1 edit that drops a flow-required placeholder (codex #3363 r8)', async () => {
    // The render path refuses a body without {custom_message}/{new_option}/
    // {link_clause} (getTemplate requiredVars), so accepting this edit
    // would take the custom Quick Move offline while getOptions still
    // advertises it — reject at save time from the SAME shared map.
    const updateQuery = chain();
    setDbQueues({
      sms_templates: [
        chain({
          first: {
            id: 'sms-3',
            template_key: 'rain_out_moved_custom_v1',
            category: 'service',
            variables: JSON.stringify(['first_name', 'custom_message', 'service_type', 'new_option', 'link_clause']),
          },
        }),
        updateQuery,
      ],
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/sms-templates/sms-3`, {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer admin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ body: "Hi {first_name} - we've moved your {service_type} to {new_option}.{link_clause}" }),
      });
      const body = await res.json();

      expect(res.status).toBe(400);
      expect(body.missing_placeholders).toEqual(['custom_message']);
      expect(updateQuery.update).not.toHaveBeenCalled();
    });
  });

  test('rejects an autopay_setup_link body that drops {secure_link} — the link IS the text', async () => {
    const updateQuery = chain();
    setDbQueues({
      sms_templates: [
        chain({ first: { id: 'sms-9', template_key: 'autopay_setup_link', category: 'billing', variables: JSON.stringify(['first_name', 'secure_link']) } }),
        updateQuery,
      ],
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/sms-templates/sms-9`, {
        method: 'PUT',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: 'Hi {first_name}, set up Auto Pay with your saved card.' }),
      });
      const body = await res.json();

      expect(res.status).toBe(400);
      expect(body.missing_placeholders).toEqual(['secure_link']);
      expect(body.error).toMatch(/must keep \{secure_link\}/);
      expect(updateQuery.update).not.toHaveBeenCalled();
    });
  });

  test('rejects a hardcoded WaveGuard brand in autopay_pre_charge — {autopay_label} is per-customer (2026-07-30)', async () => {
    const updateQuery = chain();
    setDbQueues({
      sms_templates: [
        chain({
          first: {
            id: 'sms-2',
            template_key: 'autopay_pre_charge',
            category: 'autopay',
            variables: JSON.stringify(['first_name', 'charge_date', 'autopay_label']),
          },
        }),
        updateQuery,
      ],
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/sms-templates/sms-2`, {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer admin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ body: 'Hello {first_name}! Your WaveGuard Auto Pay will process on {charge_date}.' }),
      });
      const body = await res.json();

      // Spelling variants (Auto Pay / autopay / bare brand) are rejected too —
      // the check is on any hardcoded WaveGuard mention, not one phrase.
      expect(res.status).toBe(400);
      expect(body.error).toContain('{autopay_label}');
      expect(updateQuery.update).not.toHaveBeenCalled();
    });
  });

  // Pre-push Codex P1: lead_consultation_link's keep-list membership
  // (docs/sms-stop-line-policy.md — a first-contact lead text) makes
  // "Reply STOP to opt out." a required literal, not just a default an
  // admin happens to have kept — an edit that drops it must be rejected
  // at write time the same way a dropped {consultation_url} already is.
  test('rejects lead_consultation_link edits that drop "Reply STOP to opt out." — the keep-list disclosure', async () => {
    const updateQuery = chain();
    setDbQueues({
      sms_templates: [
        chain({
          first: {
            id: 'sms-4',
            template_key: 'lead_consultation_link',
            category: 'leads',
            variables: JSON.stringify(['first_name', 'consultation_url']),
          },
        }),
        updateQuery,
      ],
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/sms-templates/sms-4`, {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer admin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ body: "Hi {first_name}, it's Waves. Pick a time: {consultation_url}" }),
      });
      const body = await res.json();

      expect(res.status).toBe(400);
      expect(body.error).toMatch(/Reply STOP to opt out/);
      expect(updateQuery.update).not.toHaveBeenCalled();
    });
  });

  // assessment_report_link is on the same keep-list: its recipient is often
  // still a prospect, so the line is required on it too.
  test('rejects assessment_report_link edits that drop "Reply STOP to opt out.", and accepts one that keeps it', async () => {
    const updateQuery = chain();
    const template = { id: 'sms-9', template_key: 'assessment_report_link', category: 'estimates', variables: JSON.stringify(['first_name', 'assessment_label', 'report_url']) };
    const put = (baseUrl, body) => fetch(`${baseUrl}/admin/sms-templates/sms-9`, {
      method: 'PUT', headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' }, body: JSON.stringify({ body }),
    });

    setDbQueues({ sms_templates: [chain({ first: template }), updateQuery] });
    await withServer(async (baseUrl) => {
      const res = await put(baseUrl, "Hi {first_name}, it's Waves. Your {assessment_label} is ready: {report_url}");
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/Reply STOP to opt out/);
      expect(updateQuery.update).not.toHaveBeenCalled();
    });

    const kept = chain();
    setDbQueues({ sms_templates: [chain({ first: template }), kept] });
    await withServer(async (baseUrl) => {
      const res = await put(baseUrl, "Hi {first_name}, it's Waves. Your {assessment_label} is ready: {report_url}\n\nReply STOP to opt out.");
      expect(res.status).toBe(200);
      expect(kept.update).toHaveBeenCalled();
    });
  });

  // Pre-push Codex P1: the earlier detector checked `dropStop(body) !==
  // body` — dropStop also normalizes whitespace unrelated to the STOP
  // line (collapses 3+ newlines, trims trailing spaces before a newline,
  // trims trailing whitespace), so a body with a whitespace-only quirk and
  // NO STOP line at all still came out "changed" and was wrongly accepted.
  test('rejects a lead_consultation_link edit whose ONLY difference from a stripped body is whitespace, not the STOP line', async () => {
    const updateQuery = chain();
    setDbQueues({
      sms_templates: [
        chain({
          first: {
            id: 'sms-4',
            template_key: 'lead_consultation_link',
            category: 'leads',
            variables: JSON.stringify(['first_name', 'consultation_url']),
          },
        }),
        updateQuery,
      ],
    });

    await withServer(async (baseUrl) => {
      // Trailing whitespace before a newline, and no "Reply STOP to opt
      // out." anywhere — dropStop's whitespace normalization alone made
      // this differ from its own stripped form under the old heuristic.
      const res = await fetch(`${baseUrl}/admin/sms-templates/sms-4`, {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer admin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ body: "Hi {first_name}, it's Waves.   \nPick a time: {consultation_url}\n\n\n\nOr reply here." }),
      });
      const body = await res.json();

      expect(res.status).toBe(400);
      expect(body.error).toMatch(/Reply STOP to opt out/);
      expect(updateQuery.update).not.toHaveBeenCalled();
    });
  });

  test('accepts a lead_consultation_link edit that keeps "Reply STOP to opt out."', async () => {
    const updateQuery = chain();
    setDbQueues({
      sms_templates: [
        chain({
          first: {
            id: 'sms-4',
            template_key: 'lead_consultation_link',
            category: 'leads',
            variables: JSON.stringify(['first_name', 'consultation_url']),
          },
        }),
        updateQuery,
      ],
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/sms-templates/sms-4`, {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer admin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ body: "Hi {first_name}, it's Waves. Pick a time: {consultation_url}\n\nReply STOP to opt out." }),
      });

      expect(res.status).toBe(200);
      expect(updateQuery.update).toHaveBeenCalled();
    });
  });

  // Same validator, so a variant body is held to the same keep-list rule
  // (the task's "base + variants").
  test('rejects a lead_consultation_link VARIANT that drops "Reply STOP to opt out."', async () => {
    setDbQueues({
      sms_templates: [
        chain({
          first: {
            id: 'sms-4',
            template_key: 'lead_consultation_link',
            category: 'leads',
            variables: JSON.stringify(['first_name', 'consultation_url']),
          },
        }),
      ],
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/sms-templates/lead_consultation_link/variants`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer admin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ variantKey: 'friendlier', body: "Hi {first_name}! Pick a time: {consultation_url}" }),
      });
      const body = await res.json();

      expect(res.status).toBe(400);
      expect(body.error).toMatch(/Reply STOP to opt out/);
    });
  });

  test('accepts template body updates when placeholders are declared', async () => {
    const updateQuery = chain();
    setDbQueues({
      sms_templates: [
        chain({
          first: {
            id: 'sms-1',
            template_key: 'invoice_sent',
            category: 'billing',
            variables: JSON.stringify(['first_name', 'pay_url']),
          },
        }),
        updateQuery,
      ],
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/sms-templates/sms-1`, {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer admin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ body: 'Hello {first_name}, pay here: {pay_url}' }),
      });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body).toEqual({ success: true });
      expect(updateQuery.update).toHaveBeenCalledWith(expect.objectContaining({
        body: 'Hello {first_name}, pay here: {pay_url}',
      }));
    });
  });

  test('rejects variant bodies with undeclared placeholders', async () => {
    const variantQuery = chain();
    setDbQueues({
      sms_templates: [
        chain({
          first: {
            id: 'sms-1',
            template_key: 'invoice_sent',
            variables: ['first_name', 'pay_url'],
          },
        }),
      ],
      sms_template_variants: [variantQuery],
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/sms-templates/invoice_sent/variants`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer admin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          variantKey: 'short',
          body: 'Pay here: {bad_url}',
        }),
      });
      const body = await res.json();

      expect(res.status).toBe(400);
      expect(body.unknown_placeholders).toEqual(['bad_url']);
      expect(variantQuery.insert).not.toHaveBeenCalled();
    });
  });

  test('creates SMS template variants with declared placeholders', async () => {
    const variant = {
      id: 'var-1',
      template_key: 'invoice_sent',
      variant_key: 'short',
      name: 'Short',
      body: 'Pay here: {pay_url}',
      weight: 2,
      status: 'active',
      is_control: true,
    };
    const variantQuery = chain({ result: [variant] });
    setDbQueues({
      sms_templates: [
        chain({
          first: {
            id: 'sms-1',
            template_key: 'invoice_sent',
            variables: ['first_name', 'pay_url'],
          },
        }),
      ],
      sms_template_variants: [variantQuery],
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/sms-templates/invoice_sent/variants`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer admin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          variantKey: 'short',
          name: 'Short',
          body: 'Pay here: {pay_url}',
          weight: 2,
          isControl: true,
        }),
      });
      const body = await res.json();

      expect(res.status).toBe(201);
      expect(body.variant).toEqual(variant);
      expect(variantQuery.insert).toHaveBeenCalledWith(expect.objectContaining({
        template_key: 'invoice_sent',
        variant_key: 'short',
        body: 'Pay here: {pay_url}',
        weight: 2,
        is_control: true,
      }));
      expect(variantQuery.merge).toHaveBeenCalledWith(expect.objectContaining({
        body: 'Pay here: {pay_url}',
        weight: 2,
        is_control: true,
      }));
    });
  });

  test('updates SMS template variants with declared placeholders', async () => {
    const updated = {
      id: 'var-1',
      template_key: 'invoice_sent',
      variant_key: 'short',
      body: 'Hello {first_name}, pay here: {pay_url}',
      weight: 3,
      status: 'paused',
    };
    const updateQuery = chain({ result: [updated] });
    setDbQueues({
      sms_templates: [
        chain({
          first: {
            id: 'sms-1',
            template_key: 'invoice_sent',
            variables: ['first_name', 'pay_url'],
          },
        }),
      ],
      sms_template_variants: [updateQuery],
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/sms-templates/invoice_sent/variants/short`, {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer admin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          body: 'Hello {first_name}, pay here: {pay_url}',
          weight: 3,
          status: 'paused',
        }),
      });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.variant).toEqual(updated);
      expect(updateQuery.where).toHaveBeenCalledWith({
        template_key: 'invoice_sent',
        variant_key: 'short',
      });
      expect(updateQuery.update).toHaveBeenCalledWith(expect.objectContaining({
        body: 'Hello {first_name}, pay here: {pay_url}',
        weight: 3,
        status: 'paused',
      }));
    });
  });

  test('deletes SMS template variants', async () => {
    const deleteQuery = chain();
    setDbQueues({
      sms_template_variants: [deleteQuery],
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/sms-templates/invoice_sent/variants/short`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer admin' },
      });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body).toEqual({ success: true });
      expect(deleteQuery.where).toHaveBeenCalledWith({
        template_key: 'invoice_sent',
        variant_key: 'short',
      });
      expect(deleteQuery.del).toHaveBeenCalled();
    });
  });

  test('lists recent SMS template issues from audit log', async () => {
    const issue = {
      id: 'audit-1',
      metadata: {
        template_key: 'estimate_sent',
        event_type: 'inactive_template',
        reason: 'template inactive',
      },
      created_at: '2026-05-25T10:00:00.000Z',
    };
    const auditQuery = chain({ result: [issue] });
    setDbQueues({
      audit_log: [auditQuery],
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/sms-templates/issues?limit=5`, {
        headers: { Authorization: 'Bearer admin' },
      });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.issues).toEqual([issue]);
      expect(auditQuery.where).toHaveBeenCalledWith({
        action: 'notification_template.sms.render_issue',
      });
      expect(auditQuery.limit).toHaveBeenCalledWith(5);
      expect(auditQuery.select).toHaveBeenCalledWith('id', 'metadata', 'created_at');
    });
  });

  test('PUT /:id returns 404 when toggling is_active on a missing template row', async () => {
    const updateQuery = chain({ result: 0 });
    setDbQueues({
      sms_templates: [updateQuery],
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/sms-templates/missing-id`, {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer admin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ is_active: false }),
      });
      const body = await res.json();

      expect(res.status).toBe(404);
      expect(body).toEqual({ error: 'Template not found' });
      expect(updateQuery.update).toHaveBeenCalled();
    });
  });
});
