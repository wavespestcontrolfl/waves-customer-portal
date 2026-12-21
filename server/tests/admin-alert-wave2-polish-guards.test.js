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
      expect(redact('8532 Anthirium Loop, Sarasota, FL 34240')).toBe('[address], Sarasota, FL 34240');
      expect(redact('17922 Cherished Loop, 34211')).toBe('[address], 34211');
      expect(redact('1234 Avenida Del Sol, Venice, FL 34285')).toBe('[address], Venice, FL 34285');
      expect(redact('800 Calle Miramar, Sarasota, FL 34242')).toBe('[address], Sarasota, FL 34242');
      expect(redact('410 Via Roma, Sarasota, FL 34231')).toBe('[address], Sarasota, FL 34231');
      expect(redact('123 VIA ROMA, Venice, FL 34285')).toBe('[address], Venice, FL 34285');
      expect(redact('915 Pelican Pointe Apt 4B, Bradenton, FL 34212')).toBe('[address], Bradenton, FL 34212');
      expect(redact('620 Cypress Trace #12, Parrish, FL 34219')).toBe('[address], Parrish, FL 34219');
    });

    test('redactStructuredAddress drops arbitrary street names and unit segments while preserving locality', () => {
      const redactStructured = triggerPrivate.redactStructuredAddress;
      expect(redactStructured('123 Example Path, Apt 4B, Parrish, FL 34219')).toBe('[address], Parrish, FL 34219');
      expect(redactStructured('123 VIA ROMA, Unit 2, Venice, FL 34285')).toBe('[address], Venice, FL 34285');
      expect(redactStructured('123 Example Path')).toBe('[address]');
    });

    test('leaves ordinary prose, area measurements, clock times, and lowercase via phrases untouched', () => {
      expect(redact('Lawn is 1000 sq ft and sent 2 via email')).toBe('Lawn is 1000 sq ft and sent 2 via email');
      expect(redact('Monday at 8:00 AM at 421 Spring Loop')).toBe('Monday at 8:00 AM at [address]');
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

    test('suppresses unknown-sender office bell when From matches ADAM_PHONE', async () => {
      process.env.ADAM_PHONE = '+19415993489';
      const triggers = require('../services/notification-triggers');
      const spy = jest.spyOn(triggers, 'triggerNotification').mockResolvedValue({ bellWritten: true });
      try {
        const rung = await delivery.ringUnknownOfficeText({
          From: '+19415993489',
          To: '+19412975749',
          MessageSid: 'SM-adam-cell-test',
          message: 'shakedown test',
          customer: null,
          staffSender: false,
          smsReaction: false,
          courtesyOnly: false,
          isAiNumber: false,
          numberConfig: { type: 'location', label: 'Parrish (Pest)' },
        });
        expect(rung).toBe(false);
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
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
  });

  describe('cross-trigger supersede for viewed hot quotes', () => {
    test('supersedes an open estimate_hot_view alert when termite-quote-hot-unfollowed raises for the same estimate', async () => {
      const { runTermiteQuoteRescueSweep } = require('../services/termite-quote-rescue-alerts');
      const estId = '22222222-2222-4222-8222-222222222222';
      const now = new Date('2026-12-20T15:00:00Z');
      const supersededCalls = [];
      const mockConn = Object.assign(
        jest.fn((table) => {
          const state = { table, whereRawSql: [] };
          const q = {
            leftJoin: jest.fn(() => q),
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
            first: jest.fn(async () => null),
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
              if (table === 'notifications') {
                const likeBind = state.whereRawSql.flatMap((x) => x.bindings || []).find((b) => typeof b === 'string' && b.includes('estimate_hot_view:'));
                if (likeBind) return Promise.resolve([{ dedupe_key: `estimate_hot_view:${estId}` }]).then(res, rej);
              }
              return Promise.resolve([]).then(res, rej);
            },
          };
          return q;
        }),
        { raw: jest.fn((sql, bindings) => ({ sql, bindings })) },
      );

      const notifyFn = jest.fn(async () => ({ id: 'rescue-row-1', deduped: false }));
      const summary = await runTermiteQuoteRescueSweep({ conn: mockConn, now, notifyFn });

      expect(summary.raised).toBe(1);
      expect(supersededCalls).toHaveLength(1);
      expect(supersededCalls[0].patch.done_by).toBe('supersede');
      expect(supersededCalls[0].whereRawSql.some((w) => (w.bindings || []).includes(`estimate_hot_view:${estId}`))).toBe(true);
    });
  });
});
