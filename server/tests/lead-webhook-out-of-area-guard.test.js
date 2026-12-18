/**
 * Tests for server-side out-of-service-area lead intake guard
 * (POST /api/leads & POST /api/webhooks/lead, including tokenless hold).
 *
 * Owner ruling 2026-12-17: furthest north right now is Palmetto, Parrish,
 * and Duette. Synthetic test fixtures only (555 phone numbers, fictional
 * names and addresses).
 */
const http = require('http');
const express = require('express');
const {
  OUT_OF_AREA_ERROR_MESSAGE,
  detectDefinitiveOutOfAreaLead,
  inferredLeadZipCity,
  rejectOutOfAreaLeadIfApplicable,
} = require('../services/lead-service-area-guard');
const { isInServiceAreaBox, SERVICE_AREA_BOUNDS } = require('../services/service-area');

function postJson(app, urlPath, payload, headers = {}) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', async () => {
      try {
        const { port } = server.address();
        const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify(payload),
        });
        const body = await res.json().catch(() => null);
        resolve({ status: res.status, body });
      } catch (err) {
        reject(err);
      } finally {
        server.close();
      }
    });
  });
}

describe('lead-service-area-guard unit rules (owner 2026-12-17)', () => {
  test.each([
    ['Riverview 33578', { normalizedAddress: { city: 'Riverview', state: 'FL', zip: '33578' }, rawAddress: '100 Sample Oak Ct, Riverview, FL 33578' }, 'excluded_zip', 'Riverview', '33578'],
    ['explicit zip code 33578 label', { normalizedAddress: { city: '', state: 'FL', zip: '33578' }, rawAddress: '100 Sample St, zip code 33578' }, 'excluded_zip', 'Riverview', '33578'],
    ['Ruskin 33570', { normalizedAddress: { city: 'Ruskin', state: 'FL', zip: '33570' } }, 'excluded_zip', 'Ruskin', '33570'],
    ['Apollo Beach 33572', { normalizedAddress: { city: 'Apollo Beach', state: 'FL', zip: '33572' } }, 'excluded_zip', 'Apollo Beach', '33572'],
    ['Sun City Center 33573', { normalizedAddress: { city: 'Sun City Center', state: 'FL', zip: '33573' } }, 'excluded_zip', 'Sun City Center', '33573'],
    ['Wimauma 33598 (shared ZIP, excluded town)', { normalizedAddress: { city: 'Wimauma', state: 'FL', zip: '33598' } }, 'excluded_locality', 'Wimauma', '33598'],
    ['Gibsonton 33534', { normalizedAddress: { city: 'Gibsonton', state: 'FL', zip: '33534' } }, 'excluded_zip', 'Gibsonton', '33534'],
    ['Arcadia DeSoto 34266', { normalizedAddress: { city: 'Arcadia', state: 'FL', zip: '34266' } }, 'excluded_zip', 'Arcadia', '34266'],
    ['Punta Gorda 33950', { normalizedAddress: { city: 'Punta Gorda', state: 'FL', zip: '33950' } }, 'excluded_zip', 'Punta Gorda', '33950'],
    ['Punta Gorda on shared ZIP 33980', { normalizedAddress: { city: 'Punta Gorda', state: 'FL', zip: '33980' } }, 'excluded_locality', 'Punta Gorda', '33980'],
    ['Punta Gorda inside Charlotte County', { normalizedAddress: { city: 'Punta Gorda', state: 'FL', zip: '33950' }, body: { county: 'Charlotte' } }, 'excluded_punta_gorda', 'Punta Gorda', '33950'],
  ])('rejects listed Florida exclusion: %s', (_label, input, reason, city, zip) => {
    expect(detectDefinitiveOutOfAreaLead(input)).toEqual({ city, zip, reason });
  });

  test('passes Manatee northern edge (Palmetto, Parrish, Duette) and Riverview street names in Manatee', () => {
    const allowed = [
      { normalizedAddress: { city: 'Palmetto', state: 'FL', zip: '34221' }, rawAddress: '100 Sample Shellmore Ave, Palmetto, FL 34221' },
      { normalizedAddress: { city: 'Parrish', state: 'FL', zip: '34219' }, rawAddress: '200 Sample Oak Dr, Parrish, FL 34219' },
      { normalizedAddress: { city: 'Duette', state: 'FL', zip: '34219' }, rawAddress: '300 Sample Ranch Rd, Duette, FL 34219' },
      { normalizedAddress: { city: 'Duette', state: 'FL', zip: '33598' }, rawAddress: '300 Sample Ranch Rd, Duette, FL 33598' },
      { normalizedAddress: { city: 'Bradenton', state: 'FL', zip: '34209' }, rawAddress: '100 Riverview Blvd, Bradenton, FL 34209' },
      { normalizedAddress: { city: 'Bradenton', state: 'FL', zip: '34205' }, rawAddress: '200 Riverview Blvd, Bradenton, FL 34205' },
      { normalizedAddress: { city: 'Ellenton', state: 'FL', zip: '34222' }, rawAddress: '300 Riverview Dr, Ellenton, FL 34222' },
    ];
    for (const input of allowed) {
      expect(detectDefinitiveOutOfAreaLead(input)).toBeNull();
    }
  });

  test('shared ZIP 33598: Manatee County or blank city stays fail-open, Wimauma or Hillsborough County rejects', () => {
    expect(detectDefinitiveOutOfAreaLead({
      normalizedAddress: { city: '', state: 'FL', zip: '33598' },
      body: { county: 'Manatee' },
    })).toBeNull();
    expect(detectDefinitiveOutOfAreaLead({
      normalizedAddress: { city: '', state: 'FL', zip: '33598' },
      rawAddress: '400 Sample Rd, FL 33598',
    })).toBeNull();
    expect(detectDefinitiveOutOfAreaLead({
      normalizedAddress: { city: '', state: 'FL', zip: '33598' },
      body: { county: 'Hillsborough' },
    })).toEqual({ city: 'Wimauma', zip: '33598', reason: 'excluded_county' });
    // Town-only submissions on shared ZIPs still reject while ZIP-only stays fail-open
    expect(detectDefinitiveOutOfAreaLead({
      normalizedAddress: { line1: 'Wimauma', city: '', state: 'FL', zip: '33598' },
      rawAddress: 'Wimauma, FL 33598',
    })).toEqual({ city: 'Wimauma', zip: '33598', reason: 'excluded_locality' });
    expect(detectDefinitiveOutOfAreaLead({
      normalizedAddress: { line1: 'Punta Gorda', city: '', state: 'FL', zip: '33982' },
      rawAddress: 'Punta Gorda, FL 33982',
    })).toEqual({ city: 'Punta Gorda', zip: '33982', reason: 'excluded_locality' });
    // Shared ZIP 33598 never infers excluded Wimauma onto cityless leads
    expect(inferredLeadZipCity('33598')).toBe('');
    expect(inferredLeadZipCity('34219')).toBe('Parrish');
  });

  test('explicit non-Florida states stay fail-open even when city names overlap Florida exclusions', () => {
    const nonFlCases = [
      { normalizedAddress: { city: 'Riverview', state: 'MI', zip: '48193' }, rawAddress: '100 Sample St, Riverview, MI 48193' },
      { normalizedAddress: { city: 'Arcadia', state: 'CA', zip: '91006' }, rawAddress: '200 Sample Ave, Arcadia, CA 91006' },
      { rawAddress: '300 Sample Rd, Riverview, MI 48193' },
      { normalizedAddress: { city: 'Ruskin', state: 'NE', zip: '68974' } },
      { normalizedAddress: { city: 'Punta Gorda', zip: '' }, body: { state: 'GA' } },
    ];
    for (const input of nonFlCases) {
      expect(detectDefinitiveOutOfAreaLead(input)).toBeNull();
    }
  });

  test('conflicting served signals stay fail-open (including raw Sarasota + stale Riverview fields, Manatee + 33950, and Port Charlotte + 33950)', () => {
    const cases = [
      { normalizedAddress: { city: 'Port Charlotte', state: 'FL', zip: '33950' }, body: { county: 'Charlotte' } },
      { normalizedAddress: { city: '', state: 'FL', zip: '33950' }, body: { county: 'Manatee' } },
      {
        normalizedAddress: { city: 'Riverview', state: 'FL', zip: '33578' },
        intake: { rawAddress: '100 Main St, Sarasota, FL 34236', fullAddress: '100 Main St, Riverview, FL 33578' },
        body: { address: '100 Main St, Sarasota, FL 34236', city: 'Riverview', zip: '33578' },
      },
      {
        normalizedAddress: { city: 'Punta Gorda', state: 'FL', zip: '33983' },
        rawAddress: '100 Sample Way, Deep Creek, FL 33983',
      },
      {
        normalizedAddress: { city: 'Punta Gorda', state: 'FL', zip: '33980' },
        rawAddress: '200 Sample Way, Charlotte Harbor, FL 33980',
      },
      // 5-digit unit or gate codes (including punctuated/word separators) must not trigger false ZIP rejections or log access codes
      { normalizedAddress: { city: '', state: '', zip: '33578' }, rawAddress: '100 Sample St, Apt 33578' },
      { normalizedAddress: { city: '', state: '', zip: '33578' }, rawAddress: '100 Sample St, gate code 33578' },
      { normalizedAddress: { city: '', state: '', zip: '33578' }, rawAddress: '100 Sample St, gate code: 33578' },
      { normalizedAddress: { city: '', state: '', zip: '33578' }, rawAddress: '100 Sample St, Gate: 33578' },
      { normalizedAddress: { city: '', state: '', zip: '33578' }, rawAddress: '100 Sample St, access code is 33578' },
      { normalizedAddress: { city: '', state: '', zip: '33578' }, rawAddress: '100 Sample St, gate code - 33578' },
      { normalizedAddress: { city: 'Sarasota', state: 'FL', zip: '33578' } },
      { normalizedAddress: { city: 'Riverview', state: 'FL', zip: '34219' } },
      { normalizedAddress: { city: '', state: '', zip: '' }, rawAddress: '' },
      { normalizedAddress: { city: '', state: 'FL', zip: '3420' }, rawAddress: '100 Sample St, 3420' },
      { normalizedAddress: { city: 'Tampa', state: 'FL', zip: '33602' }, rawAddress: '100 Sample St, Tampa, FL 33602' },
    ];
    for (const input of cases) {
      expect(detectDefinitiveOutOfAreaLead(input)).toBeNull();
    }
  });

  test('rejected lead logging and response emit only canonical allowlisted geography (never raw caller text)', () => {
    const logger = { info: jest.fn() };
    const status = jest.fn();
    const json = jest.fn();
    const res = { status: (code) => { status(code); return { json }; } };

    const rejected = rejectOutOfAreaLeadIfApplicable({
      res,
      normalizedAddress: { city: '123 Sample Person Private Street', state: 'FL', zip: '33578' },
      source: 'lead_webhook',
      logger,
    });

    expect(rejected).toBe(true);
    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({
      error: OUT_OF_AREA_ERROR_MESSAGE,
      code: 'out_of_area',
      outOfArea: { city: 'Riverview', zip: '33578' },
    });
    expect(logger.info).toHaveBeenCalledWith('[lead-webhook] Rejected out-of-area lead', {
      city: 'Riverview',
      zip: '33578',
      source: 'lead_webhook',
      reason: 'excluded_zip',
    });
    const logged = JSON.stringify(logger.info.mock.calls);
    expect(logged).not.toContain('Sample Person');
    expect(logged).not.toContain('Private Street');
  });

  test('SERVICE_AREA_BOUNDS latMax 27.66 keeps northernmost Palmetto/Parrish/Duette inside and excludes Riverview and explicit Hillsborough County', () => {
    expect(SERVICE_AREA_BOUNDS.latMax).toBe(27.66);
    expect(isInServiceAreaBox(27.6390248, -82.517)).toBe(true);
    expect(isInServiceAreaBox(27.58, -82.42)).toBe(true);
    expect(isInServiceAreaBox(27.866, -82.326)).toBe(false);
    expect(isInServiceAreaBox(27.72, -82.43)).toBe(false);
    expect(isInServiceAreaBox(27.65, -82.37, { county: 'Hillsborough County' })).toBe(false);
    expect(isInServiceAreaBox(27.65, -82.37, { county: 'Hillsborough' })).toBe(false);
    expect(isInServiceAreaBox(27.6390248, -82.517, { county: 'Manatee County' })).toBe(true);
  });
});

describe('POST /api/leads out-of-area enforcement (HTTP round-trip, uniform no-oracle contract)', () => {
  let savedTurnstile;
  let savedUnverifiedHold;

  beforeEach(() => {
    savedTurnstile = process.env.GATE_LEAD_TURNSTILE;
    savedUnverifiedHold = process.env.GATE_LEAD_UNVERIFIED_HOLD;
    delete process.env.GATE_LEAD_TURNSTILE;
    delete process.env.GATE_LEAD_UNVERIFIED_HOLD;
  });

  afterEach(() => {
    if (savedTurnstile === undefined) delete process.env.GATE_LEAD_TURNSTILE;
    else process.env.GATE_LEAD_TURNSTILE = savedTurnstile;
    if (savedUnverifiedHold === undefined) delete process.env.GATE_LEAD_UNVERIFIED_HOLD;
    else process.env.GATE_LEAD_UNVERIFIED_HOLD = savedUnverifiedHold;
  });

  function mountLeadWebhook({ turnstileEnforced = false, unverifiedHoldEnabled = false } = {}) {
    jest.resetModules();
    if (turnstileEnforced) process.env.GATE_LEAD_TURNSTILE = 'true';
    if (unverifiedHoldEnabled) process.env.GATE_LEAD_UNVERIFIED_HOLD = 'true';
    const inserts = [];
    const updates = [];
    const customerQueries = [];
    const sendCustomerMessage = jest.fn();
    const holdUnverifiedLead = jest.fn(async () => ({ held: true }));

    const makeChain = (table) => {
      const chain = {
        where: jest.fn(() => chain),
        whereNull: jest.fn(() => chain),
        whereNotIn: jest.fn(() => chain),
        whereRaw: jest.fn(() => chain),
        orWhere: jest.fn(() => chain),
        orderBy: jest.fn(() => chain),
        limit: jest.fn(() => chain),
        first: jest.fn(async () => {
          if (table === 'customers') customerQueries.push(table);
          return null;
        }),
        insert: jest.fn((row) => {
          inserts.push({ table, row });
          return { returning: async () => [{ id: `${table}_1`, ...row }] };
        }),
        update: jest.fn((row) => {
          updates.push({ table, row });
          return Promise.resolve(1);
        }),
        then: (resolve) => resolve([]),
      };
      return chain;
    };

    const db = jest.fn((table) => makeChain(table));
    db.raw = jest.fn(async () => ({ rows: [] }));
    db.fn = { now: () => 'NOW()' };

    jest.doMock('../models/db', () => db);
    jest.doMock('../services/lead-auto-reply', () => ({
      sendLeadAutoReplyOnce: sendCustomerMessage,
      sendCurrentCustomerQuoteText: sendCustomerMessage,
    }));
    jest.doMock('../utils/turnstile', () => ({
      verifyTurnstileToken: jest.fn(async () => ({
        ok: !turnstileEnforced,
        enforced: turnstileEnforced,
        reason: turnstileEnforced ? 'missing_token' : 'bypass',
      })),
    }));
    jest.doMock('../services/lead-unverified-hold', () => ({
      holdUnverifiedLead,
    }));
    jest.doMock('../services/notification-service', () => ({
      notifyAdmin: jest.fn(async () => null),
    }));

    const router = require('../routes/lead-webhook');
    const app = express();
    app.use(express.json());
    app.use('/api/leads', router);
    return { app, inserts, updates, customerQueries, sendCustomerMessage, holdUnverifiedLead };
  }

  test('new Riverview 33578 submission returns uniform 400 out_of_area before any DB lookup, write, or SMS', async () => {
    const { app, inserts, updates, customerQueries, sendCustomerMessage } = mountLeadWebhook();

    const res = await postJson(app, '/api/leads', {
      first_name: 'Alex',
      last_name: 'Sample',
      phone: '9415550199',
      email: 'alex.sample@example.com',
      address: '100 Sample Oak Ct, Riverview, FL 33578',
      service_interest: 'General Pest Control',
    });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: OUT_OF_AREA_ERROR_MESSAGE,
      code: 'out_of_area',
      outOfArea: { city: 'Riverview', zip: '33578' },
    });
    expect(customerQueries).toHaveLength(0);
    expect(inserts).toHaveLength(0);
    expect(updates).toHaveLength(0);
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('tokenless hold path applies the exact same uniform 400 out_of_area refusal with zero hold write or SMS', async () => {
    const { app, inserts, updates, customerQueries, sendCustomerMessage, holdUnverifiedLead } = mountLeadWebhook({
      turnstileEnforced: true,
      unverifiedHoldEnabled: true,
    });

    const res = await postJson(app, '/api/leads', {
      first_name: 'Jordan',
      last_name: 'Example',
      phone: '9415550142',
      address: '200 Sample Bay Rd, Ruskin, FL 33570',
      service_interest: 'General Pest Control',
    }, { Origin: 'https://www.wavespestcontrol.com' });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: OUT_OF_AREA_ERROR_MESSAGE,
      code: 'out_of_area',
      outOfArea: { city: 'Ruskin', zip: '33570' },
    });
    expect(holdUnverifiedLead).not.toHaveBeenCalled();
    expect(customerQueries).toHaveLength(0);
    expect(inserts).toHaveLength(0);
    expect(updates).toHaveLength(0);
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });
});
