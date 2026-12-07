'use strict';

const mockWarn = jest.fn();
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: mockWarn, error: jest.fn() }));
jest.mock('../services/audit-log', () => ({ recordAuditEvent: jest.fn(async () => {}) }));

const mockDb = jest.fn();
mockDb.raw = jest.fn((sql, bindings) => ({ __raw: sql, bindings }));
mockDb.fn = { now: jest.fn(() => 'NOW()') };
jest.mock('../models/db', () => mockDb);

const migration = require('../models/migrations/20261206210000_voicemail_quote_link_address_reply_copy');
const { recordAuditEvent } = require('../services/audit-log');
const { voicemailAddressDraftLive } = require('../config/feature-gates');
const { mintLeadPrefillToken } = require('../utils/lead-prefill-token');
const publicPropertyLookup = require('../routes/public-property-lookup');

describe('GATE_VOICEMAIL_ADDRESS_DRAFT dark default reader', () => {
  test('defaults dark and requires exact string "true"', () => {
    expect(voicemailAddressDraftLive({})).toBe(false);
    expect(voicemailAddressDraftLive({ GATE_VOICEMAIL_ADDRESS_DRAFT: '1' })).toBe(false);
    expect(voicemailAddressDraftLive({ GATE_VOICEMAIL_ADDRESS_DRAFT: 'false' })).toBe(false);
    expect(voicemailAddressDraftLive({ GATE_VOICEMAIL_ADDRESS_DRAFT: 'true' })).toBe(true);
  });
});

describe('20261206210000 voicemail_quote_link address-reply SMS template migration', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  function makeKnex({ templates = [], variants = [], hasVariants = true, updateCount = 1 } = {}) {
    const updates = [];
    const knex = jest.fn((table) => {
      const chain = {
        _where: null,
        where: jest.fn((w) => { chain._where = w; return chain; }),
        select: jest.fn(async () => (table === 'sms_templates' ? templates : variants)),
        update: jest.fn(async (patch) => {
          updates.push({ table, where: chain._where, patch });
          return updateCount;
        }),
      };
      return chain;
    });
    knex.schema = {
      hasTable: jest.fn(async (t) => (t === 'sms_template_variants' ? hasVariants : true)),
    };
    knex.fn = { now: jest.fn(() => 'NOW()') };
    return { knex, updates };
  }

  test('guard: approved copy uses Waves brand, invites street-address reply, keeps placeholders and ASCII GSM-7, and audit action <= 96 chars', () => {
    const next = migration._NEXT_BODY;
    expect(next).toBe(
      "Hi {first_name}, it's Waves. Got your {service_label} message. Reply with your street address for a quote, or finish here: {quote_url}\n\nReply STOP to opt out.",
    );
    expect(next).toContain('{first_name}');
    expect(next).toContain('{service_label}');
    expect(next).toContain('{quote_url}');
    expect(next).toMatch(/street address/i);
    expect(next).not.toMatch(/Waves Pest Control/i);
    expect(/^[\x20-\x7E\n]+$/.test(next)).toBe(true);
    expect(migration._AUDIT_ACTION.length).toBeLessThanOrEqual(96);
  });

  test('swaps matching default body via exact-body CAS and writes an audit event', async () => {
    const { knex, updates } = makeKnex({
      templates: [{ id: 'tmpl-1', template_key: 'voicemail_quote_link', body: migration._PRIOR_BODY }],
      variants: [],
    });
    await migration.up(knex);
    expect(updates).toHaveLength(1);
    expect(updates[0].where).toEqual({ id: 'tmpl-1', body: migration._PRIOR_BODY });
    expect(updates[0].patch.body).toBe(migration._NEXT_BODY);
    expect(recordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: migration._AUDIT_ACTION,
      resource_type: 'sms_templates',
      resource_id: 'tmpl-1',
    }));
  });

  test('preserves operator-edited template copy and is idempotent on already-updated rows', async () => {
    const { knex, updates } = makeKnex({
      templates: [
        { id: 'tmpl-custom', template_key: 'voicemail_quote_link', body: 'Custom operator copy' },
        { id: 'tmpl-done', template_key: 'voicemail_quote_link', body: migration._NEXT_BODY },
      ],
    });
    await migration.up(knex);
    expect(updates).toHaveLength(0);
    expect(recordAuditEvent).not.toHaveBeenCalled();
  });

  test('down() is a non-destructive no-op', async () => {
    const { knex, updates } = makeKnex();
    await migration.down(knex);
    expect(updates).toHaveLength(0);
    expect(knex).not.toHaveBeenCalled();
  });
});

describe('public-property-lookup signed-token-only attach and PII-free error logging', () => {
  const { attachByPrefillOrQuizToken } = publicPropertyLookup._test;
  const LEAD_UUID = '11111111-2222-4333-8444-555555555555';
  const BASE_ARGS = {
    body: {},
    normPhone: '+19415550199',
    firstName: 'Jordan',
    lastName: 'Lee',
    email: 'jordan@example.test',
    lookupAddress: '101 Sample Way, Bradenton, FL 34202',
    normalizedAddress: { street_line_1: '101 Sample Way', city: 'Bradenton', zip: '34202' },
    serviceInterest: 'Recurring Lawn Care',
    declaredUrgency: null,
    anonId: null,
    wizardHeardAbout: { heardAbout: null, heardAboutPrompt: null },
    startedStage: { stage: 'property_lookup_started' },
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockDb.mockReset();
  });

  test('refuses to update any lead when signed token is missing or invalid (no phone fallback)', async () => {
    await expect(attachByPrefillOrQuizToken(BASE_ARGS)).resolves.toBeNull();
    await expect(attachByPrefillOrQuizToken({
      ...BASE_ARGS,
      body: { prefill_lead_id: LEAD_UUID, prefill_token: 'invalid-token' },
    })).resolves.toBeNull();
    expect(mockDb).not.toHaveBeenCalled();
  });

  test('sanitizes DB attach errors so customer PII in query bindings is never logged', async () => {
    const prevSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = 'test-secret-for-unit-only';
    try {
      const token = mintLeadPrefillToken(LEAD_UUID);
      mockDb.mockImplementation(() => {
        const chain = {
          where: jest.fn(() => chain),
          modify: jest.fn(() => chain),
          update: jest.fn(async () => {
            const err = new Error('update leads set email = jordan@example.test, phone = +19415550199 failed');
            err.code = '23505';
            throw err;
          }),
        };
        return chain;
      });
      await expect(attachByPrefillOrQuizToken({
        ...BASE_ARGS,
        body: { prefill_lead_id: LEAD_UUID, prefill_token: token },
      })).resolves.toBeNull();
      expect(mockWarn).toHaveBeenCalledTimes(1);
      const logged = String(mockWarn.mock.calls[0][0]);
      expect(logged).toContain('23505');
      expect(logged).not.toContain('jordan@example.test');
      expect(logged).not.toContain('9415550199');
    } finally {
      if (prevSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = prevSecret;
    }
  });
});
