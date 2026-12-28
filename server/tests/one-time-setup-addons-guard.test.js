/**
 * Guard test for one-time setup and membership add-on keys (owner 2026-12-07).
 *
 * Proves that one-time setup add-ons (waveguard_initial_setup, waveguard_membership,
 * termite_installation_setup, rodent_bait_setup) are:
 *   1. Always due on the anchor visit date (so Visit 1 bills normally),
 *   2. Never cloned onto later recurring child visits even if recurring_pattern is NULL or 'monthly',
 *   3. Stamped with recurring_pattern = 'one_time' by default on insert, and
 *   4. Driven from ONE shared source of truth across admin-schedule, rate-review,
 *      cross-sell-rate, and recurring-template-overrides.
 */
jest.mock('../models/db', () => {
  const knex = () => ({ where: () => ({ first: async () => null }) });
  knex.raw = async () => ({ rows: [] });
  return knex;
});

const overrides = require('../services/recurring-template-overrides');
const scheduleRouter = require('../routes/admin-schedule');
const rateReview = require('../services/rate-review');
const fs = require('fs');
const path = require('path');

const {
  ONE_TIME_ADDON_SERVICE_KEY_LIST,
  ONE_TIME_ADDON_SERVICE_KEYS,
  isOneTimeOnlyAddonKey,
  defaultAddonRecurringPattern,
} = overrides;

const {
  lineDueOnRecurringDate,
  addonRecursAfterAnchor,
  filterAddonLinesForDate,
  insertScheduledServiceAddons,
} = scheduleRouter._test;

describe('One-time setup & membership add-on cloning guard', () => {
  const SETUP_KEYS = [
    'waveguard_membership',
    'waveguard_initial_setup',
    'termite_installation_setup',
    'rodent_bait_setup',
    'mud_dauber_removal',
  ];

  test.each(SETUP_KEYS)(
    '%s is due on the anchor visit only and never clones onto later recurring visits (even with NULL or monthly pattern)',
    (serviceKey) => {
      expect(isOneTimeOnlyAddonKey(serviceKey)).toBe(true);
      expect(defaultAddonRecurringPattern(serviceKey, null)).toBe('one_time');
      expect(defaultAddonRecurringPattern(serviceKey, 'monthly')).toBe('one_time');

      for (const recurringPattern of [null, undefined, 'monthly', 'quarterly']) {
        const line = { serviceKey, serviceName: 'Setup Line', price: 99, recurringPattern };
        // Visit 1 (anchor): still included so Visit 1 bills the setup fee.
        expect(lineDueOnRecurringDate(line, '2026-12-07', '2026-12-07')).toBe(true);
        // Visits 2, 3, 4: never cloned.
        expect(lineDueOnRecurringDate(line, '2026-12-07', '2027-01-04')).toBe(false);
        expect(lineDueOnRecurringDate(line, '2026-12-07', '2027-02-01')).toBe(false);
        expect(addonRecursAfterAnchor(line)).toBe(false);
        expect(filterAddonLinesForDate([line], '2026-12-07', '2027-01-04')).toEqual([]);
      }
    },
  );

  test('real recurring add-ons still clone onto child visits and keep their requested cadence', () => {
    const recurringLine = {
      serviceKey: 'termite_bait',
      serviceName: 'Termite Bait Station Service',
      price: 29,
      recurringPattern: null,
    };
    expect(isOneTimeOnlyAddonKey('termite_bait')).toBe(false);
    expect(defaultAddonRecurringPattern('termite_bait', null)).toBe(null);
    expect(defaultAddonRecurringPattern('termite_bait', 'quarterly')).toBe('quarterly');
    expect(lineDueOnRecurringDate(recurringLine, '2026-12-07', '2027-01-04')).toBe(true);
    expect(addonRecursAfterAnchor(recurringLine)).toBe(true);
    expect(filterAddonLinesForDate([recurringLine], '2026-12-07', '2027-01-04')).toHaveLength(1);
  });

  test('insertScheduledServiceAddons stamps recurring_pattern = one_time by default for setup keys', async () => {
    const inserted = [];
    const fakeTrx = (table) => ({
      insert: async (row) => {
        inserted.push({ table, row });
        return [row];
      },
    });
    const addonCols = {
      base_price: true,
      service_key_snapshot: true,
      service_category_snapshot: true,
      estimated_duration_minutes: true,
      recurring_pattern: true,
    };

    await insertScheduledServiceAddons(fakeTrx, 'svc-anchor-1', [
      {
        serviceId: 'svc-cat-setup',
        serviceName: 'WaveGuard Initial Setup Service',
        serviceKey: 'waveguard_initial_setup',
        serviceCategory: 'specialty',
        base: 99,
        price: 99,
        recurringPattern: null,
      },
      {
        serviceId: 'svc-cat-termite',
        serviceName: 'Termite Bait Station Service',
        serviceKey: 'termite_bait',
        serviceCategory: 'termite',
        base: 29,
        price: 29,
        recurringPattern: null,
      },
    ], addonCols);

    expect(inserted).toHaveLength(2);
    expect(inserted[0].row).toMatchObject({
      scheduled_service_id: 'svc-anchor-1',
      service_key_snapshot: 'waveguard_initial_setup',
      recurring_pattern: 'one_time',
    });
    expect(inserted[1].row.service_key_snapshot).toBe('termite_bait');
    expect(inserted[1].row.recurring_pattern).toBeUndefined();
  });

  test('all consumers share ONE canonical ONE_TIME_ADDON_SERVICE_KEYS source of truth', () => {
    expect([...ONE_TIME_ADDON_SERVICE_KEYS]).toEqual([...ONE_TIME_ADDON_SERVICE_KEY_LIST]);
    expect([...scheduleRouter._test.ONE_TIME_ADDON_SERVICE_KEYS]).toEqual([...ONE_TIME_ADDON_SERVICE_KEY_LIST]);
    expect([...rateReview._private.ONE_TIME_ADDON_SERVICE_KEYS]).toEqual([...ONE_TIME_ADDON_SERVICE_KEY_LIST]);
    const crossSellSrc = fs.readFileSync(path.join(__dirname, '../services/cross-sell-rate.js'), 'utf8');
    expect(crossSellSrc).toMatch(/ONE_TIME_ADDON_SERVICE_KEY_LIST[\s\S]*require\('\.\/recurring-template-overrides'\)/);
  });
});
