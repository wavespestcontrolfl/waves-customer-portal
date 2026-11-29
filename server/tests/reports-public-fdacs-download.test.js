const { Readable } = require('stream');

jest.mock('../models/db', () => {
  const mock = jest.fn();
  mock.fn = { now: jest.fn(() => 'NOW') };
  return mock;
});
jest.mock('../config', () => ({
  s3: { bucket: 'test-bucket', region: 'us-east-1' },
}));
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));
const mockS3Send = jest.fn();
jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn().mockImplementation(() => ({ send: mockS3Send })),
  GetObjectCommand: jest.fn(),
}));
jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: jest.fn(),
}));

const express = require('express');
const db = require('../models/db');
const reportsRouter = require('../routes/reports-public');

function chain(overrides = {}) {
  return {
    where: jest.fn().mockReturnThis(),
    leftJoin: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    first: jest.fn(),
    ...overrides,
  };
}

async function withServer(fn) {
  const app = express();
  app.use('/reports', reportsRouter);
  app.use((err, _req, res, _next) => {
    res.status(err.status || 500).json({ error: err.message });
  });
  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('public WDO /fdacs-pdf Content-Disposition', () => {
  test('defaults to inline and switches to attachment on ?download=1', async () => {
    const cleanProject = {
      id: 'project-3',
      customer_id: 'customer-1',
      report_token: '0123456789abcdef0123456789abcdef',
      project_type: 'wdo_inspection',
      status: 'sent',
      wdo_sent_filings: JSON.stringify([{
        s3_key: 'wdo/clean.pdf',
        pdf_renderer: 'wdo-report-pdf',
        findings: { comments: 'Clean.' },
      }]),
    };
    mockS3Send.mockImplementation(async () => ({ Body: Readable.from([Buffer.from('%PDF-1.4\n')]) }));
    db.mockImplementation((table) => {
      if (table === 'projects as p' || table === 'projects') return chain({ first: jest.fn().mockResolvedValue(cleanProject) });
      if (table === 'service_records') return chain();
      throw new Error(`Unexpected table query: ${table}`);
    });

    await withServer(async (baseUrl) => {
      const inlineRes = await fetch(`${baseUrl}/reports/project/0123456789abcdef0123456789abcdef/fdacs-pdf`);
      expect(inlineRes.status).toBe(200);
      expect(inlineRes.headers.get('content-disposition')).toBe('inline; filename="FDACS-13645.pdf"');

      const downloadRes = await fetch(`${baseUrl}/reports/project/0123456789abcdef0123456789abcdef/fdacs-pdf?download=1`);
      expect(downloadRes.status).toBe(200);
      expect(downloadRes.headers.get('content-disposition')).toBe('attachment; filename="FDACS-13645.pdf"');
    });
  });
});
