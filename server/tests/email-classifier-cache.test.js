jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/llm/call', () => ({ dispatchWithFallback: jest.fn() }));

const db = require('../models/db');
const { dispatchWithFallback } = require('../services/llm/call');
const { classifyEmailContent } = require('../services/email/email-classifier');

describe('email-classifier prompt caching layout', () => {
  beforeEach(() => {
    db.mockReset();
    dispatchWithFallback.mockReset();
  });

  function mockVendorRows(rows) {
    db.mockImplementation((table) => {
      if (table !== 'vendor_email_domains') throw new Error(`unexpected table ${table}`);
      return { select: jest.fn(async () => rows) };
    });
  }

  test('places static rules and deterministically sorted vendor domains in system with cacheTtl 1h, and per-email fields in text', async () => {
    mockVendorRows([
      { domain: 'zeta.com', vendor_name: 'Zeta' },
      { domain: 'alpha.com', vendor_name: 'Alpha' },
    ]);
    dispatchWithFallback.mockResolvedValue({ ok: true, json: { category: 'lead_inquiry', confidence: 0.9 } });

    await classifyEmailContent({
      id: 'e-1',
      from_name: 'Jane Doe',
      from_address: 'jane@example.com',
      subject: 'Ants in kitchen',
      body_text: 'Need quote for pest control at 123 Main St.',
    });

    expect(dispatchWithFallback).toHaveBeenCalledTimes(1);
    const payload = dispatchWithFallback.mock.calls[0][1];
    expect(payload.laneId).toBe('email_classify');
    expect(payload.cacheTtl).toBe('1h');
    expect(payload.system).toContain('KNOWN VENDOR DOMAINS: alpha.com (Alpha), zeta.com (Zeta)');
    expect(payload.system).toContain('Categories:');
    expect(payload.system).toContain('Respond ONLY in JSON, no markdown:');
    expect(payload.system).not.toContain('jane@example.com');
    expect(payload.system).not.toContain('Ants in kitchen');
    expect(payload.system).not.toContain('123 Main St.');

    expect(payload.text).toContain('FROM: Jane Doe <jane@example.com>');
    expect(payload.text).toContain('SUBJECT: Ants in kitchen');
    expect(payload.text).toContain('SENDER DOMAIN: example.com');
    expect(payload.text).toContain('Need quote for pest control at 123 Main St.');

    // Reversed DB row order yields byte-identical system prompt for stable cache prefix
    mockVendorRows([
      { domain: 'alpha.com', vendor_name: 'Alpha' },
      { domain: 'zeta.com', vendor_name: 'Zeta' },
    ]);
    await classifyEmailContent({
      id: 'e-2',
      from_name: 'Bob',
      from_address: 'bob@other.com',
      subject: 'Second email',
      body_text: 'Body two',
    });
    expect(dispatchWithFallback.mock.calls[1][1].system).toBe(payload.system);
  });
});
