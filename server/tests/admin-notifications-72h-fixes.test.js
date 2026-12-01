'use strict';

const { officeAlertBell } = require('../services/no-show-detector');
const migration = require('../models/migrations/20261201170000_quote_wizard_booking_invite_waves_only');

describe('no-show-detector officeAlertBell', () => {
  test('includes customer name and deep-links straight to the dispatch visit date & id', () => {
    const out = officeAlertBell(
      { id: 'visit-42', first_name: 'Taylor', last_name: 'Brooks', scheduled_date: '2026-12-01' },
      { scheduled_date: '2026-12-01' },
    );
    expect(out.title).toBe("Schedule — check Taylor Brooks's arrival");
    expect(out.title.length).toBeLessThanOrEqual(60);
    expect(out.link).toBe('/admin/dispatch?tab=schedule&date=2026-12-01&appointment=visit-42');
  });

  test('falls back safely when customer name or date is absent', () => {
    const out = officeAlertBell({ id: 'visit-99' }, {});
    expect(out.title).toBe('A promised arrival needs attention');
    expect(out.link).toBe('/admin/dispatch');
  });

  test('fits very long customer names within the 60-char headline cap and keeps UTC-midnight PG DATE exact', () => {
    const out = officeAlertBell(
      { id: 'v1', first_name: 'Alexandria', last_name: 'Montgomery-Weatherington-Smythe' },
      { scheduled_date: new Date('2026-12-01T00:00:00.000Z') },
    );
    expect(out.title.length).toBeLessThanOrEqual(60);
    expect(out.title).toMatch(/^Schedule — check /);
    expect(out.link).toBe('/admin/dispatch?tab=schedule&date=2026-12-01&appointment=v1');
  });
});

describe('quote_wizard_booking_invite_waves_only migration', () => {
  test('renders "Waves" only (never "Waves Pest Control") for Pest Control quotes and keeps all placeholders', () => {
    const [[key, before, after]] = migration._SWAPS;
    expect(key).toBe('quote_wizard_booking_invite');
    const rendered = after
      .replace('{first_name}', 'Taylor')
      .replace('{service_label}', 'Pest Control')
      .replace('{booking_url}', 'portal.wavespestcontrol.com/l/abc');
    expect(rendered).not.toMatch(/Waves Pest Control/i);
    expect(rendered).toContain('Waves quote for Pest Control');
    expect(rendered).toContain('Reply STOP to opt out.');
    expect(before).toContain('Waves {service_label}');
  });

  test('uses exact-body CAS and preserves admin-edited bodies', async () => {
    const [[, before, after]] = migration._SWAPS;
    const updates = [];
    const auditRows = [];
    const knex = (table) => {
      if (table === 'audit_log') {
        return { insert: async (r) => { auditRows.push(r); return [1]; } };
      }
      const state = {};
      const chain = {
        whereIn: () => chain,
        where: (w) => { Object.assign(state, w); return chain; },
        select: async () => (table === 'sms_templates'
          ? [
            { id: 'tpl-default', template_key: 'quote_wizard_booking_invite', body: before },
            { id: 'tpl-custom', template_key: 'quote_wizard_booking_invite', body: 'Custom admin copy' },
          ]
          : []),
        update: async (patch) => {
          updates.push({ table, where: state, patch });
          return 1;
        },
      };
      return chain;
    };
    knex.schema = { hasTable: async (t) => t !== 'audit_log' };
    knex.fn = { now: () => 'NOW' };

    await migration.up(knex);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toEqual({
      table: 'sms_templates',
      where: { id: 'tpl-default', body: before },
      patch: { body: after, updated_at: 'NOW' },
    });
    expect(auditRows).toHaveLength(0);
  });
});
