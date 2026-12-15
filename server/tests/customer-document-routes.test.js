process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

jest.mock('../middleware/auth', () => ({
  authenticate: (req, _res, next) => {
    req.customerId = 'cust-1';
    req.customer = { id: 'cust-1', first_name: 'Taylor', last_name: 'Morgan' };
    next();
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/photos', () => ({
  CUSTOMER_DWELL_TTL_SECONDS: 86400,
  getViewUrl: jest.fn(),
  getDownloadUrl: jest.fn(async () => 'https://storage.example/signed-download'),
}));
jest.mock('../models/db', () => jest.fn());

const express = require('express');
const db = require('../models/db');
const PhotoService = require('../services/photos');
const documentsRouter = require('../routes/documents');

let storedDocument = null;
let inserts = [];

function installDb() {
  db.mockImplementation((table) => {
    const q = {
      where() { return q; },
      first: jest.fn(async () => table === 'customer_documents' ? storedDocument : null),
      update: jest.fn(async () => 1),
      insert: jest.fn(async row => { inserts.push({ table, row }); return [row]; }),
    };
    return q;
  });
}

let server;
let base;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/documents', documentsRouter);
  server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  await new Promise(resolve => server.close(resolve));
});

beforeEach(() => {
  jest.clearAllMocks();
  inserts = [];
  storedDocument = null;
  installDb();
});

describe('stored customer document routes', () => {
  test('authenticated download redirects to signed private bytes', async () => {
    storedDocument = {
      id: 'doc-1',
      customer_id: 'cust-1',
      s3_key: 'customer-documents/cust-1/agreement.pdf',
      file_name: 'Agreement.pdf',
    };

    const response = await fetch(`${base}/api/documents/doc-1/download`, { redirect: 'manual' });

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('https://storage.example/signed-download');
    expect(PhotoService.getDownloadUrl).toHaveBeenCalledWith(
      'customer-documents/cust-1/agreement.pdf',
      'Agreement.pdf',
      900,
    );
  });

  test('a metadata-only row is not advertised as a working download', async () => {
    storedDocument = { id: 'doc-2', customer_id: 'cust-1', s3_key: null, file_name: 'Missing.pdf' };

    const response = await fetch(`${base}/api/documents/doc-2/download`, { redirect: 'manual' });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Document file is not available' });
    expect(PhotoService.getDownloadUrl).not.toHaveBeenCalled();
  });

  test('does not mint a public share token for a metadata-only row', async () => {
    storedDocument = { id: 'doc-3', customer_id: 'cust-1', s3_key: '', file_name: 'Missing.pdf' };

    const response = await fetch(`${base}/api/documents/share/doc-3`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'This document does not have a downloadable file yet.' });
    expect(inserts.some(row => row.table === 'document_share_links')).toBe(false);
  });

  test('never mints a public share token for an uploaded service_agreement document', async () => {
    storedDocument = {
      id: 'doc-4',
      customer_id: 'cust-1',
      document_type: 'service_agreement',
      s3_key: 'documents/uploads/cust-1/uuid.pdf',
      file_name: 'WaveGuard_Termite_Bond.pdf',
    };

    const response = await fetch(`${base}/api/documents/share/doc-4`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });

    expect(response.status).toBe(404);
    expect(inserts.some(row => row.table === 'document_share_links')).toBe(false);
  });

  test('screens pesticide_record copy on portal render while preserving state-form and agreement exemptions', () => {
    const pesticide = documentsRouter._test.formatStoredDocument({
      id: 'doc-p1',
      document_type: 'pesticide_record',
      title: 'Pet-safe treatment log',
      description: 'Gate code 4417 applied safely',
      s3_key: 'documents/uploads/cust-1/p1.pdf',
      file_name: 'Pet-safe-record.pdf',
    });
    expect(pesticide.title).toBe('Compliance / Pesticide Record');
    expect(pesticide.description).toBeNull();
    expect(pesticide.fileName).toBe('pesticide_record.pdf');

    const wdoStateForm = documentsRouter._test.formatStoredDocument({
      id: 'doc-w1',
      document_type: 'wdo_inspection',
      title: 'FDACS-13645 Infestation Inspection Report',
      description: 'Infestation findings on state form',
      s3_key: 'documents/wdo/cust-1/w1.pdf',
      file_name: 'wdo.pdf',
    });
    expect(wdoStateForm.title).toBe('FDACS-13645 Infestation Inspection Report');
    expect(wdoStateForm.description).toBe('Infestation findings on state form');

    const agreement = documentsRouter._test.formatStoredDocument({
      id: 'doc-a1',
      document_type: 'service_agreement',
      title: 'WaveGuard Service Agreement & Termite Guarantee',
      description: 'Signed guarantee copy',
      s3_key: 'documents/uploads/cust-1/a1.pdf',
      file_name: 'bond.pdf',
    });
    expect(agreement.title).toBe('WaveGuard Service Agreement & Termite Guarantee');
    expect(agreement.shareable).toBe(false);
  });
});
