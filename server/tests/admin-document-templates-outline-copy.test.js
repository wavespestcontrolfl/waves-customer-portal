'use strict';

jest.setTimeout(15000);

jest.mock('../middleware/admin-auth', () => ({ adminAuthenticate: (_q, _s, n) => n(), requireAdmin: (_q, _s, n) => n() }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../utils/customer-comms-lock', () => ({ lockCustomerComms: jest.fn() }));
jest.mock('../services/new-construction-warranty', () => ({
  NEW_CONSTRUCTION_WARRANTY_KEY: 'service_agreement.termite_new_construction_warranty',
  assertConfirmedRender: jest.fn(),
  issueDeliveryState: jest.fn(),
  renderHash: jest.fn(),
  supersedeOpenNewConstructionWarranty: jest.fn(),
  templateIssueWithWarnings: jest.fn(async (_key, body) => ({ values: body?.values || {}, warnings: [] })),
}));
jest.mock('../services/document-template-bulk-send', () => ({}));

let state = {};
const mockDb = jest.fn((table) => {
  const name = table.split(' as ')[0];
  const b = {
    _where: {},
    where(arg) {
      if (arg && typeof arg === 'object') Object.assign(b._where, arg);
      return b;
    },
    whereNot() { return b; },
    whereNull() { return b; },
    leftJoin() { return b; },
    select() { return b; },
    forUpdate() {
      state.forUpdateTables.push(name);
      return b;
    },
    orderBy() { return b; },
    max() { return b; },
    first: jest.fn(async () => {
      if (name === 'document_templates') return state.template;
      if (name === 'document_template_versions') return state.version;
      if (name === 'customers') return state.customer;
      return null;
    }),
    insert: jest.fn((row) => ({
      returning: jest.fn(async () => {
        state.writes.push({ table: name, op: 'insert', row });
        return [{ id: `${name}-new`, ...row }];
      }),
    })),
    update: jest.fn((row) => ({
      returning: jest.fn(async () => {
        state.writes.push({ table: name, op: 'update', row });
        return [row];
      }),
    })),
  };
  return b;
});
mockDb.transaction = jest.fn(async (cb) => cb(mockDb));

jest.mock('../models/db', () => mockDb);

const express = require('express');
const router = require('../routes/admin-document-templates');

async function callRoute(method, path, body) {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/document-templates', router);
  app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/document-templates${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

beforeEach(() => {
  state = {
    template: {
      id: 'tpl-1',
      template_key: 'treatment_outline.drywood_termite_foam',
      name: 'Drywood Termite Outline',
      category: 'treatment_outline',
      document_type: 'treatment_outline',
      status: 'active',
      requires_signature: false,
      active_version_id: 'ver-1',
      active_version__id: 'ver-1',
      active_version__version_number: 1,
      active_version__title: 'Drywood Outline',
      active_version__body: 'Provide safe access.',
    },
    version: {
      id: 'ver-1',
      template_id: 'tpl-1',
      version_number: 1,
      title: 'Drywood Outline',
      body: 'Provide safe access.',
    },
    customer: {
      id: 'cust-1',
      first_name: 'Jordan',
      last_name: 'Example',
      address_line1: '100 Sample Test Ave',
      city: 'Bradenton',
      state: 'FL',
      zip: '34211',
    },
    writes: [],
    forUpdateTables: [],
  };
});

test('POST / rejects creating a new treatment outline with prohibited customer copy or signer disclosure', async () => {
  const res = await callRoute('POST', '/', {
    templateKey: 'treatment_outline.custom',
    name: 'Custom Outline',
    category: 'treatment_outline',
    documentType: 'treatment_outline',
    requiresSignature: false,
    title: 'Custom Outline',
    body: 'This treatment is guaranteed safe for kids.',
  });
  expect(res.status).toBe(400);
  expect(res.body.error).toMatch(/prohibited customer copy/i);
  expect(res.body.violations.length).toBeGreaterThan(0);

  const disclosureRes = await callRoute('POST', '/', {
    templateKey: 'treatment_outline.custom_signed',
    name: 'Custom Signed Outline',
    category: 'treatment_outline',
    documentType: 'treatment_outline',
    requiresSignature: true,
    title: 'Custom Signed Outline',
    body: 'Provide unobstructed access.',
    signerDisclosure: 'Wait 30 minutes before entering; this is guaranteed safe.',
  });
  expect(disclosureRes.status).toBe(400);
  expect(disclosureRes.body.violations).toContain('safe');
  expect(state.writes).toEqual([]);
});

test('POST /:key/versions and POST /versions/:id/publish reject prohibited outline copy', async () => {
  const versionRes = await callRoute('POST', '/treatment_outline.drywood_termite_foam/versions', {
    title: 'Drywood Outline',
    body: 'Provide safe access to attic.',
  });
  expect(versionRes.status).toBe(400);
  expect(versionRes.body.violations).toContain('safe');
  expect(state.forUpdateTables).toContain('document_templates');
  expect(state.writes).toEqual([]);

  const publishRes = await callRoute('POST', '/versions/ver-1/publish', {});
  expect(publishRes.status).toBe(400);
  expect(publishRes.body.violations).toContain('safe');
  expect(state.writes).toEqual([]);
});

test('PUT /:key allows archiving a legacy outline while blocking activation or recategorization of violating copy', async () => {
  const archiveRes = await callRoute('PUT', '/treatment_outline.drywood_termite_foam', {
    status: 'archived',
  });
  expect(archiveRes.status).toBe(200);
  expect(state.writes.some((w) => w.table === 'document_templates' && w.op === 'update' && w.row.status === 'archived')).toBe(true);

  state.writes = [];
  const reactivateRes = await callRoute('PUT', '/treatment_outline.drywood_termite_foam', {
    status: 'active',
  });
  expect(reactivateRes.status).toBe(400);
  expect(reactivateRes.body.violations).toContain('safe');
  expect(state.writes).toEqual([]);

  state.template = {
    ...state.template,
    category: 'service_agreement',
    document_type: 'service_agreement',
    requires_signature: true,
  };
  const res = await callRoute('PUT', '/treatment_outline.drywood_termite_foam', {
    category: 'treatment_outline',
    documentType: 'treatment_outline',
    requiresSignature: false,
  });
  expect(res.status).toBe(400);
  expect(res.body.violations).toContain('safe');
  expect(state.forUpdateTables).toContain('document_templates');
  expect(state.writes).toEqual([]);
});

test('POST /:key/preview and POST /:key/contracts refuse rendering prohibited copy or address access codes', async () => {
  const previewRes = await callRoute('POST', '/treatment_outline.drywood_termite_foam/preview', {
    draft: { title: 'Drywood Outline', body: 'Wait 30 minutes before entering treated area.' },
    context: { customer: { name: 'Jordan Example' } },
  });
  expect(previewRes.status).toBe(400);
  expect(previewRes.body.error).toMatch(/prohibited customer copy/i);

  const issueRes = await callRoute('POST', '/treatment_outline.drywood_termite_foam/contracts', {
    customerId: 'cust-1',
  });
  expect(issueRes.status).toBe(400);
  expect(issueRes.body.violations).toContain('safe');

  state.template.active_version__body = 'Property: {{customer.address}}';
  const addrRes = await callRoute('POST', '/treatment_outline.drywood_termite_foam/contracts', {
    customerId: 'cust-1',
    propertyAddress: '100 Test Way (gate code 4417)',
  });
  expect(addrRes.status).toBe(400);
  expect(addrRes.body.violations).toEqual(['access_code']);
  expect(state.writes).toEqual([]);
});
