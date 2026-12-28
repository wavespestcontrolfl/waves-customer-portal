'use strict';

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const { __private: triggerPrivate } = require('../services/notification-triggers');
const { _private: l2cPrivate } = require('../services/lead-to-cash-invariants');

describe('Wave 2 admin alert guards', () => {
  describe('street-address redaction completeness', () => {
    const redact = (s) => triggerPrivate.redactSensitiveText(s);

    test('redacts Florida Loop, Trace, Pointe, Landing, Crossing, Cove, Grove, prefix Avenida/Calle/Via/VIA, and unit tails', () => {
      expect(redact('8532 Fixture Loop, Sarasota, FL 34240')).toBe('[address], Sarasota, FL 34240');
      expect(redact('17922 Example Loop, 34211')).toBe('[address], 34211');
      expect(redact('1234 Avenida Del Mar, Venice, FL 34285')).toBe('[address], Venice, FL 34285');
      expect(redact('800 Calle Sol, Sarasota, FL 34242')).toBe('[address], Sarasota, FL 34242');
      expect(redact('123 calle luna, Sarasota, FL')).toBe('[address], Sarasota, FL');
      expect(redact('123 Calle LUNA, Sarasota FL')).toBe('[address], Sarasota FL');
      expect(redact('410 Via Exemplo, Sarasota, FL 34231')).toBe('[address], Sarasota, FL 34231');
      expect(redact('123 VIA EXEMPLO, Venice, FL 34285')).toBe('[address], Venice, FL 34285');
      expect(redact('123 VIA EXEMPLO APT 4B, Venice, FL 34285')).toBe('[address], Venice, FL 34285');
      expect(redact('915 Sample Pointe Apt 4B, Bradenton, FL 34212')).toBe('[address], Bradenton, FL 34212');
      expect(redact('123 Example Loop Apt #4B, Parrish, FL 34219')).toBe('[address], Parrish, FL 34219');
      expect(redact('123 Example  Street, Parrish, FL 34219')).toBe('[address], Parrish, FL 34219');
      expect(redact('123 Oak Ridge West Blvd Unit 4B, Sarasota, FL 34240')).toBe('[address], Sarasota, FL 34240');
      expect(redact('123 Oak Ridge Village Blvd Unit 2, Sarasota, FL 34240')).toBe('[address], Sarasota, FL 34240');
      expect(redact('123 Dr. Martin Luther King Jr. Blvd, Sarasota, FL 34234')).toBe('[address], Sarasota, FL 34234');
      expect(redact('123 45 St W, Bradenton, FL 34209')).toBe('[address], Bradenton, FL 34209');
      expect(redact('123 NW 42 Street, Sarasota, FL 34234')).toBe('[address], Sarasota, FL 34234');
      expect(redact('Please quote 123 Old 41 Rd, Sarasota, FL')).toBe('Please quote [address], Sarasota, FL');
      expect(redact('123 Old 41 South Blvd, Venice, FL 34285')).toBe('[address], Venice, FL 34285');
      expect(redact('*123 Example St*')).toBe('*[address]*');
      expect(redact('123 Via Santa Maria Dr Unit 3, Sarasota, FL 34240')).toBe('[address], Sarasota, FL 34240');
      expect(redact('123-125 Main Street, Sarasota, FL 34240')).toBe('[address], Sarasota, FL 34240');
      expect(redact('123 Main St. Apt 4B, Sarasota, FL 34240')).toBe('[address], Sarasota, FL 34240');
      expect(redact('123 Main St Apt. 4B, Sarasota, FL 34240')).toBe('[address], Sarasota, FL 34240');
      expect(redact('123 Main St., Apt. #4B, Sarasota, FL 34240')).toBe('[address], Sarasota, FL 34240');
      expect(redact('Visit 123 Main St. Call me later.')).toBe('Visit [address]. Call me later.');
      expect(redact('620 Mock Trace #12, Parrish, FL 34219')).toBe('[address], Parrish, FL 34219');
    });

    test('redactStructuredAddress drops arbitrary street names and unit segments while preserving locality', () => {
      const redactStructured = triggerPrivate.redactStructuredAddress;
      expect(redactStructured('123 Example Path, Apt 4B, Parrish, FL 34219')).toBe('[address], Parrish, FL 34219');
      expect(redactStructured('123 Example Path, Bldg 2 Unit 4B, Parrish, FL 34219')).toBe('[address], Parrish, FL 34219');
      expect(redactStructured('450 Sunset Glade, Space 12, Bradenton, FL 34212')).toBe('[address], Bradenton, FL 34212');
      expect(redactStructured('450 Sunset Glade, Spc 3, Bradenton, FL 34212')).toBe('[address], Bradenton, FL 34212');
      expect(redactStructured('123 VIA ROMA, Unit 2, Venice, FL 34285')).toBe('[address], Venice, FL 34285');
      expect(redactStructured({ city: 'Parrish', state: 'FL', zip: '34219' })).toBe('[address], Parrish, FL 34219');
      expect(redactStructured('123 Example Loop, #3')).toBe('[address]');
      expect(redactStructured('123 Example Loop, Apt 4B')).toBe('[address]');
      expect(redactStructured('123 Example Loop, Unit B, FL')).toBe('[address]');
      expect(redactStructured('123 Example Loop, Rear Gate')).toBe('[address]');
      expect(redactStructured('123 Sample Ct, gate code is mango')).toBe('[address]');
      expect(redactStructured('123 Main St, gate code 12345')).toBe('[address]');
      expect(redactStructured('123 Example Path')).toBe('[address]');
    });

    test('leaves ordinary prose, area measurements, clock times, lowercase via phrases, and post-street instructions untouched', () => {
      expect(redact('Lawn is 1000 sq ft and sent 2 via email')).toBe('Lawn is 1000 sq ft and sent 2 via email');
      expect(redact('Call 941-555-0199 Via Text')).toBe('Call ***0199 Via Text');
      expect(redact('Call (941) 555 0199 Via Text')).toBe('Call (***0199 Via Text');
      expect(redact('Call (941) 555-0199 Via Text')).toBe('Call (***0199 Via Text');
      expect(redact('Call 941 555-0199 Via Text')).toBe('Call ***0199 Via Text');
      expect(redact('Call +1 (941) 555 0199 Via Text')).toBe('Call ***0199 Via Text');
      expect(redact('Call 941-555-0199. 1234 Example St')).toBe('Call ***0199. [address]');
      expect(redact('Call 941-555-0199. 123-125 Main St. Apt. 4B')).toBe('Call ***0199. [address]');
      expect(redact('Call 941-555-0199 at 123 Example Loop')).toBe('Call ***0199 at [address]');
      expect(redact('Monday at 8:00 AM at 421 Spring Loop')).toBe('Monday at 8:00 AM at [address]');
      expect(redact('2 dogs outside at 123 Example Loop')).toBe('2 dogs outside at [address]');
      expect(redact('2 dogs at 123 North Loop')).toBe('2 dogs at [address]');
      expect(redact('2 dogs please do not spray at 123 Example Loop')).toBe('2 dogs please do not spray at [address]');
      expect(redact('2 dogs do not enter through the alley')).toBe('2 dogs do not enter through the alley');
      expect(redact('123 Main St do not place bait')).toBe('[address] do not place bait');
      expect(redact('123 Main St Do Not Place Bait')).toBe('[address] Do Not Place Bait');
      expect(redact('123 Via Roma do not place bait')).toBe('[address] do not place bait');
      expect(redact('421 Spring Ave fleas in yard')).toBe('[address] fleas in yard');
      expect(redact('421 Spring Ave flooding near gate')).toBe('[address] flooding near gate');
      expect(redact('421 Spring Ave, FL 34240')).toBe('[address], FL 34240');
      expect(redact('123 Via Roma Do Not Spray')).toBe('[address] Do Not Spray');
      expect(redact('123 Via Roma Cancel Visit, thanks')).toBe('[address] Cancel Visit, thanks');
      expect(redact('123 Calle Luna do not spray')).toBe('[address] do not spray');
      expect(redact('123 Calle Luna DO NOT SPRAY')).toBe('[address] DO NOT SPRAY');
      expect(redact('123 VIA ROMA DO NOT SPRAY')).toBe('[address] DO NOT SPRAY');
      expect(redact('123 Calle Luna please cancel tomorrow')).toBe('[address] please cancel tomorrow');
    });
  });

  describe('officeLineWords and owner test-phone suppression', () => {
    const delivery = require('../services/sms-reply-alert-delivery');
    const origAdamPhone = process.env.ADAM_PHONE;

    afterEach(() => {
      if (origAdamPhone === undefined) delete process.env.ADAM_PHONE;
      else process.env.ADAM_PHONE = origAdamPhone;
    });

    test('does not double the word "line" for Waves Main Line', async () => {
      const triggers = require('../services/notification-triggers');
      const spy = jest.spyOn(triggers, 'triggerNotification').mockResolvedValue({ bellWritten: true });
      const nameSpy = jest.spyOn(require('../services/admin-alert-names'), 'nameOnFileForPhone').mockResolvedValue(null);
      try {
        await delivery.ringUnknownOfficeText({
          From: '+19415550199',
          To: '+19412975749',
          MessageSid: 'SM-main-line-test',
          message: 'Need pest control quote',
          customer: null,
          staffSender: false,
          smsReaction: false,
          courtesyOnly: false,
          isAiNumber: false,
          skipHouseholdLink: true,
          displayNameOverride: 'Test Lead',
          numberConfig: { type: 'location', label: 'Waves Main Line' },
        });
        expect(spy).toHaveBeenCalled();
        expect(spy.mock.calls[0][1].source).toBe('the Waves Main Line');
      } finally {
        spy.mockRestore();
        nameSpy.mockRestore();
      }
    });

    test('suppresses unknown-sender office bell and marks handled so webhook skips fallback Activity alert when From matches ADAM_PHONE', async () => {
      process.env.ADAM_PHONE = '+19415550142';
      const triggers = require('../services/notification-triggers');
      const spy = jest.spyOn(triggers, 'triggerNotification').mockResolvedValue({ bellWritten: true });
      try {
        const handled = await delivery.ringUnknownOfficeText({
          From: '+19415550142',
          To: '+19415550100',
          MessageSid: 'SM-owner-cell-test',
          message: 'shakedown test',
          customer: null,
          staffSender: false,
          smsReaction: false,
          courtesyOnly: false,
          isAiNumber: false,
          numberConfig: { type: 'location', label: 'Parrish (Pest)' },
        });
        expect(handled).toBe(true);
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    test('returns false for non-owner senders when preference suppression skips all channels so Activity fallback stays active', async () => {
      process.env.ADAM_PHONE = '+19415550142';
      const triggers = require('../services/notification-triggers');
      const spy = jest.spyOn(triggers, 'triggerNotification').mockResolvedValue({ suppressed: true });
      const nameSpy = jest.spyOn(require('../services/admin-alert-names'), 'nameOnFileForPhone').mockResolvedValue(null);
      try {
        const handled = await delivery.ringUnknownOfficeText({
          From: '+19415550199',
          To: '+19415550100',
          MessageSid: 'SM-non-owner-suppressed',
          message: 'Need a pest quote',
          customer: null,
          staffSender: false,
          smsReaction: false,
          courtesyOnly: false,
          isAiNumber: false,
          skipHouseholdLink: true,
          displayNameOverride: 'Test Lead',
          numberConfig: { type: 'location', label: 'Parrish (Pest)' },
        });
        expect(handled).toBe(false);
        expect(spy).toHaveBeenCalled();
      } finally {
        spy.mockRestore();
        nameSpy.mockRestore();
      }
    });
  });

  describe('lead-to-cash compact standing report', () => {
    test('omits OK lines, shortens full UUIDs to 8-char refs, and caps displayed refs at 5', () => {
      const uuids = Array.from({ length: 8 }, (_, i) => `1111111${i}-2222-4333-8444-555555555555`);
      const report = l2cPrivate.composeReport([
        { key: 'ok_check', label: 'Healthy check', href: '/admin', ok: true, unavailable: false, count: 0, sample: [], truncated: false, detail: null },
        {
          key: 'churned_live_state',
          label: 'Churned/inactive accounts still carrying live plan state',
          href: '/admin/customers',
          ok: false,
          unavailable: false,
          count: 8,
          sample: uuids,
          truncated: false,
          detail: { autopay_on: 2 },
        },
      ], { now: new Date('2026-12-20T15:00:00Z'), title: 'lead-to-cash standing list', compactStanding: true });

      expect(report.text).not.toContain('OK   ok_check');
      expect(report.text).toContain('- Churned/inactive accounts still carrying live plan state: 8');
      expect(report.text).toContain('Sample refs: 11111110, 11111111, 11111112, 11111113, 11111114 (+3 more)');
      expect(report.text).not.toContain('11111110-2222-4333-8444-555555555555');
    });
  });

  describe('tier badge auto-closer when drift resolves', () => {
    const tierButton = require('../services/account-integrity-tier-button');

    test('closes an open integrity-tier-badge bell once the customer has 2 active recurring services matching Silver', async () => {
      const updateFn = jest.fn(async () => 1);
      const mockDb = Object.assign(
        jest.fn((table) => {
          const chain = {
            where: jest.fn(() => chain),
            whereIn: jest.fn(() => chain),
            whereNull: jest.fn(() => chain),
            whereRaw: jest.fn(() => chain),
            leftJoin: jest.fn(() => chain),
            select: jest.fn(async () => {
              if (table === 'customers') {
                return [{ id: 'c-kristy', first_name: 'Kristy', last_name: 'Sample', waveguard_tier: 'Silver', active: true, deleted_at: null, churned_at: null }];
              }
              if (table.startsWith('scheduled_services')) {
                return [
                  { customer_id: 'c-kristy', scheduled_date: '2099-12-28', status: 'pending', is_recurring: true, service_key: 'pest_control_quarterly' },
                  { customer_id: 'c-kristy', scheduled_date: '2099-12-29', status: 'pending', is_recurring: true, service_key: 'lawn_care_6week' },
                ];
              }
              return [];
            }),
            update: updateFn,
          };
          return chain;
        }),
        { raw: jest.fn((sql) => sql) },
      );

      const res = await tierButton.closeResolvedTierBadgeBells({
        database: mockDb,
        openRows: [{ id: 'bell-kristy', metadata: { dedupeKey: 'integrity-tier-badge:c-kristy:Bronze', customerId: 'c-kristy', targetTier: 'Bronze' } }],
        now: new Date('2026-12-20T15:00:00Z'),
      });

      expect(res.closed).toBe(1);
      expect(res.resolvedCustomerIds.has('c-kristy')).toBe(true);
      expect(updateFn).toHaveBeenCalledTimes(1);
    });

    test('keeps an open integrity-tier-badge bell open when tier drift still exists for a different target tier', async () => {
      const updateFn = jest.fn(async () => 1);
      const mockDb = Object.assign(
        jest.fn((table) => {
          const chain = {
            where: jest.fn(() => chain),
            whereIn: jest.fn(() => chain),
            whereNull: jest.fn(() => chain),
            whereRaw: jest.fn(() => chain),
            leftJoin: jest.fn(() => chain),
            select: jest.fn(async () => {
              if (table === 'customers') {
                return [{ id: 'c-drift', first_name: 'Pat', last_name: 'Rivera', waveguard_tier: 'Gold', active: true, deleted_at: null, churned_at: null }];
              }
              if (table.startsWith('scheduled_services')) {
                return [
                  { customer_id: 'c-drift', scheduled_date: '2099-12-28', status: 'pending', is_recurring: true, service_key: 'pest_control_quarterly' },
                  { customer_id: 'c-drift', scheduled_date: '2099-12-29', status: 'pending', is_recurring: true, service_key: 'lawn_care_6week' },
                ];
              }
              return [];
            }),
            update: updateFn,
          };
          return chain;
        }),
        { raw: jest.fn((sql) => sql) },
      );

      const res = await tierButton.closeResolvedTierBadgeBells({
        database: mockDb,
        openRows: [{ id: 'bell-drift', metadata: { dedupeKey: 'integrity-tier-badge:c-drift:Bronze', customerId: 'c-drift', targetTier: 'Bronze' } }],
        now: new Date('2026-12-20T15:00:00Z'),
      });

      expect(res.closed).toBe(0);
      expect(res.resolvedCustomerIds.size).toBe(0);
      expect(updateFn).not.toHaveBeenCalled();
    });

    test('keeps an open integrity-tier-badge bell open when an active customer has zero upcoming recurring services', async () => {
      const updateFn = jest.fn(async () => 1);
      const mockDb = Object.assign(
        jest.fn((table) => {
          const chain = {
            where: jest.fn(() => chain),
            whereIn: jest.fn(() => chain),
            whereNull: jest.fn(() => chain),
            whereRaw: jest.fn(() => chain),
            leftJoin: jest.fn(() => chain),
            select: jest.fn(async () => (
              table === 'customers'
                ? [{ id: 'c-gap', first_name: 'Morgan', last_name: 'Lee', waveguard_tier: 'Silver', active: true, deleted_at: null, churned_at: null }]
                : []
            )),
            update: updateFn,
          };
          return chain;
        }),
        { raw: jest.fn((sql) => sql) },
      );

      const res = await tierButton.closeResolvedTierBadgeBells({
        database: mockDb,
        openRows: [{ id: 'bell-gap', metadata: { dedupeKey: 'integrity-tier-badge:c-gap:Bronze', customerId: 'c-gap', targetTier: 'Bronze' } }],
        now: new Date('2026-12-20T15:00:00Z'),
      });

      expect(res.closed).toBe(0);
      expect(res.resolvedCustomerIds.size).toBe(0);
      expect(updateFn).not.toHaveBeenCalled();
    });
  });

  describe('cross-trigger supersede for viewed hot quotes', () => {
    test('supersedes an open estimate_hot_view alert under a shared advisory lock when termite-quote-hot-unfollowed raises', async () => {
      const { runTermiteQuoteRescueSweep } = require('../services/termite-quote-rescue-alerts');
      const estId = '22222222-2222-4222-8222-222222222222';
      const now = new Date('2026-12-20T15:00:00Z');
      const supersededCalls = [];
      const lockCalls = [];
      const makeConn = () => Object.assign(
        jest.fn((table) => {
          const state = { table, whereRawSql: [] };
          const q = {
            leftJoin: jest.fn(() => q), join: jest.fn(() => q), groupBy: jest.fn(() => q),
            where: jest.fn(() => q),
            orWhere: jest.fn(() => q),
            whereIn: jest.fn(() => q),
            whereNotIn: jest.fn(() => q),
            whereNull: jest.fn(() => q),
            whereNotNull: jest.fn(() => q),
            whereNotExists: jest.fn(() => q),
            whereExists: jest.fn(() => q),
            whereRaw: jest.fn((sql, bindings) => {
              state.whereRawSql.push({ sql, bindings });
              return q;
            }),
            modify: jest.fn((fn) => { fn(q); return q; }),
            max: jest.fn(() => q),
            groupByRaw: jest.fn(() => q),
            orderBy: jest.fn(() => q),
            limit: jest.fn(() => q),
            select: jest.fn(() => q),
            first: jest.fn(async () => {
              if (table === 'notifications' && state.whereRawSql.some((w) => (w.bindings || []).flat().includes(`estimate_hot_view:${estId}`))) {
                return { id: 'hot-view-1' };
              }
              return null;
            }),
            pluck: jest.fn(async () => []),
            update: jest.fn(async (patch) => {
              supersededCalls.push({ table, patch, whereRawSql: state.whereRawSql });
              return 1;
            }),
            then(res, rej) {
              if (table.startsWith('estimates')) {
                return Promise.resolve([{
                  id: estId,
                  customer_id: '33333333-3333-4333-8333-333333333333',
                  first_name: 'Dan',
                  last_name: 'Rivera',
                  phone: '+19415550111',
                  service_interest: 'Termite Control',
                  status: 'viewed',
                  view_count: 4,
                  sent_at: '2026-12-18T12:00:00Z',
                  last_viewed_at: '2026-12-20T12:00:00Z',
                  created_at: '2026-12-18T12:00:00Z',
                  expires_at: '2026-12-25T12:00:00Z',
                  onetime_total: 1200,
                  estimate_data: { result: { oneTime: { items: [{ service: 'trenching', price: 1200 }] } } },
                }]).then(res, rej);
              }
              return Promise.resolve([]).then(res, rej);
            },
          };
          return q;
        }),
        {
          raw: jest.fn((sql, bindings) => {
            if (String(sql).includes('pg_advisory_xact_lock')) lockCalls.push({ sql, bindings });
            return { sql, bindings };
          }),
        },
      );
      const mockConn = makeConn();
      const trxConn = makeConn();
      mockConn.transaction = jest.fn(async (fn) => fn(trxConn));

      const notifyFn = jest.fn(async () => ({ id: 'rescue-row-1', deduped: false }));
      const summary = await runTermiteQuoteRescueSweep({ conn: mockConn, now, notifyFn });

      expect(summary.raised).toBe(1);
      expect(mockConn.transaction).toHaveBeenCalledTimes(1);
      expect(lockCalls).toHaveLength(1);
      expect(lockCalls[0].bindings).toEqual(['estimate-hot-quote-alert', estId]);
      expect(notifyFn.mock.calls[0][2].trx).toBe(trxConn);
      expect(supersededCalls).toHaveLength(1);
      expect(supersededCalls[0].patch.done_by).toBe('supersede');
      // "X viewed their estimate" is the same thing to do (owner 2026-12-27).
      expect(supersededCalls[0].whereRawSql.some((w) => (w.bindings || []).flat().includes(`estimate-viewed:${estId}`))).toBe(true);
      expect(supersededCalls[0].whereRawSql.some((w) => (w.bindings || []).flat().includes(`estimate_hot_view:${estId}`))).toBe(true);
    });

    test('maybeRaiseHotViewAlert suppresses under shared advisory lock when quote rescue alert is already open', async () => {
      const { maybeRaiseHotViewAlert } = require('../services/estimate-hot-view-alert');
      const estId = '22222222-2222-4222-8222-222222222222';
      const now = new Date('2026-12-20T15:00:00Z');
      const lockCalls = [];
      const trx = Object.assign(
        jest.fn(() => {
          const q = {
            where: jest.fn(() => q),
            whereNull: jest.fn(() => q),
            whereRaw: jest.fn(() => q),
            first: jest.fn(async () => ({ id: 'rescue-open-1' })),
          };
          return q;
        }),
        {
          raw: jest.fn((sql, bindings) => {
            lockCalls.push({ sql, bindings });
            return { sql, bindings };
          }),
        },
      );
      const dbh = Object.assign(jest.fn(), { transaction: jest.fn(async (fn) => fn(trx)) });
      const notify = jest.fn();

      const res = await maybeRaiseHotViewAlert({
        estimate: { id: estId, customer_id: 'cust-1', customer_name: 'Dan Rivera', address: '123 Example Loop, Parrish, FL 34219', monthly_total: 59 },
        sessions: [
          { startedAt: new Date(now.getTime() - 1 * 3600000) },
          { startedAt: new Date(now.getTime() - 2 * 3600000) },
          { startedAt: new Date(now.getTime() - 3 * 3600000) },
        ],
        rule: { params: { minSessions: 3, windowHours: 72 } },
        now,
        dbh,
        notify,
        episodesLive: () => false,
        categoryAllowed: async () => true,
      });

      expect(res).toEqual({ raised: false, reason: 'covered_by_rescue_alert' });
      expect(lockCalls).toHaveLength(1);
      expect(lockCalls[0].bindings).toEqual(['estimate-hot-quote-alert', estId]);
      expect(notify).not.toHaveBeenCalled();
    });

    test('propagates supersede SQL error to roll back one candidate, continues later candidates, and throws aggregate failure', async () => {
      const { runTermiteQuoteRescueSweep } = require('../services/termite-quote-rescue-alerts');
      const estFail = '22222222-2222-4222-8222-222222222221';
      const estOk = '22222222-2222-4222-8222-222222222222';
      const now = new Date('2026-12-20T15:00:00Z');
      const makeConn = (failOnUpdate) => Object.assign(
        jest.fn((table) => {
          const state = { table, whereRawSql: [] };
          const q = {
            leftJoin: jest.fn(() => q), join: jest.fn(() => q), groupBy: jest.fn(() => q),
            where: jest.fn(() => q),
            orWhere: jest.fn(() => q),
            whereIn: jest.fn(() => q),
            whereNotIn: jest.fn(() => q),
            whereNull: jest.fn(() => q),
            whereNotNull: jest.fn(() => q),
            whereNotExists: jest.fn(() => q),
            whereExists: jest.fn(() => q),
            whereRaw: jest.fn((sql, bindings) => { state.whereRawSql.push({ sql, bindings }); return q; }),
            orWhereRaw: jest.fn(() => q),
            modify: jest.fn((fn) => { fn(q); return q; }),
            max: jest.fn(() => q),
            groupByRaw: jest.fn(() => q),
            orderBy: jest.fn(() => q),
            limit: jest.fn(() => q),
            select: jest.fn(() => q),
            first: jest.fn(async () => {
              if (table === 'notifications' && state.whereRawSql.some((w) => (w.bindings || []).some((b) => String(b).startsWith('estimate_hot_view:')))) {
                return { id: 'hot-row' };
              }
              return null;
            }),
            pluck: jest.fn(async () => []),
            update: jest.fn(async () => {
              if (failOnUpdate) throw new Error('simulated supersede sql failure');
              return 1;
            }),
            then(res, rej) {
              if (table.startsWith('estimates')) {
                return Promise.resolve([estFail, estOk].map((id) => ({
                  id,
                  customer_id: '33333333-3333-4333-8333-333333333333',
                  first_name: 'Dan',
                  last_name: 'Rivera',
                  phone: '+19415550111',
                  service_interest: 'Termite Control',
                  status: 'viewed',
                  view_count: 4,
                  sent_at: '2026-12-18T12:00:00Z',
                  last_viewed_at: '2026-12-20T12:00:00Z',
                  created_at: '2026-12-18T12:00:00Z',
                  expires_at: '2026-12-25T12:00:00Z',
                  onetime_total: 1200,
                  estimate_data: { result: { oneTime: { items: [{ service: 'trenching', price: 1200 }] } } },
                }))).then(res, rej);
              }
              return Promise.resolve([]).then(res, rej);
            },
          };
          return q;
        }),
        { raw: jest.fn((sql, bindings) => ({ sql, bindings })) },
      );
      const mockConn = makeConn(false);
      let txCount = 0;
      mockConn.transaction = jest.fn(async (fn) => {
        txCount += 1;
        return fn(makeConn(txCount === 1));
      });
      const notifyFn = jest.fn(async () => ({ id: 'rescue-row', deduped: false }));

      let caught;
      try {
        await runTermiteQuoteRescueSweep({ conn: mockConn, now, notifyFn });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(caught.message).not.toContain('simulated supersede sql failure');
      expect(caught.summary).toEqual({ staleDrafts: 0, unfollowedHot: 2, raised: 1, failed: 1 });
      expect(mockConn.transaction).toHaveBeenCalledTimes(2);
    });

    test('treats a null notifyFn result as a dispatch failure while allowing explicit suppressed results', async () => {
      const { runTermiteQuoteRescueSweep } = require('../services/termite-quote-rescue-alerts');
      const estId = '22222222-2222-4222-8222-222222222229';
      const now = new Date('2026-12-20T15:00:00Z');
      const makeConn = () => Object.assign(
        jest.fn((table) => {
          const q = {
            leftJoin: jest.fn(() => q), join: jest.fn(() => q), where: jest.fn(() => q), orWhere: jest.fn(() => q),
            whereIn: jest.fn(() => q), whereNotIn: jest.fn(() => q), whereNull: jest.fn(() => q),
            whereNotNull: jest.fn(() => q), whereNotExists: jest.fn(() => q), whereExists: jest.fn(() => q),
            whereRaw: jest.fn(() => q), orWhereRaw: jest.fn(() => q), modify: jest.fn((fn) => { fn(q); return q; }),
            max: jest.fn(() => q), groupByRaw: jest.fn(() => q), orderBy: jest.fn(() => q), limit: jest.fn(() => q),
            select: jest.fn(() => q), first: jest.fn(async () => null), pluck: jest.fn(async () => []),
            update: jest.fn(async () => 0),
            then(res, rej) {
              if (table.startsWith('estimates')) {
                return Promise.resolve([{
                  id: estId, customer_id: '33333333-3333-4333-8333-333333333333',
                  first_name: 'Dan', last_name: 'Rivera', phone: '+19415550111',
                  service_interest: 'Termite Control', status: 'draft', view_count: 0,
                  sent_at: null, created_at: '2026-12-18T12:00:00Z', expires_at: '2026-12-25T12:00:00Z',
                  onetime_total: 1200,
                  estimate_data: { result: { oneTime: { items: [{ service: 'trenching', price: 1200 }] } } },
                }]).then(res, rej);
              }
              return Promise.resolve([]).then(res, rej);
            },
          };
          return q;
        }),
        { raw: jest.fn((sql, bindings) => ({ sql, bindings })) },
      );

      await expect(runTermiteQuoteRescueSweep({ conn: makeConn(), now, notifyFn: jest.fn(async () => null) }))
        .rejects.toThrow('notification_write_failed');
      const suppressed = await runTermiteQuoteRescueSweep({ conn: makeConn(), now, notifyFn: jest.fn(async () => ({ id: null, suppressed: true })) });
      expect(suppressed).toEqual({ staleDrafts: 1, unfollowedHot: 0, raised: 0 });
    });
  });
});
