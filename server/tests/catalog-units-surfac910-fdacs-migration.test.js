const migration = require('../models/migrations/20261219093000_catalog_units_surfac910_fdacs');
const { customerCopyViolations } = require('../services/service-report/technician-report-copy');
const { recordAuditEvent } = require('../services/audit-log');

jest.mock('../services/audit-log', () => ({
  recordAuditEvent: jest.fn(async () => ({ id: 'audit-1' })),
}));

function makeFakeKnex(initialRows, historyRows = []) {
  const rows = initialRows.map((r) => ({ ...r }));
  const pahRows = historyRows.map((r) => ({ ...r }));
  const cols = {
    products_catalog: new Set([
      'id', 'name', 'inventory_unit', 'default_rate', 'default_unit',
      'default_rate_per_1000', 'rate_unit', 'cost_unit', 'service_lines',
      'approved_for_service_report', 'customer_visibility', 'manufacturer',
      'public_summary', 'service_report_summary', 'customer_precaution_summary',
      'reentry_summary', 'reentry_text', 'pet_kid_guidance_text',
      'allows_surfactant', 'excluded_turf_species', 'compatibility_notes',
      'updated_at',
    ]),
    property_application_history: new Set(['id', 'customer_id']),
  };

  const knex = jest.fn((table) => {
    let filterFn = () => true;
    const chain = {
      whereRaw: jest.fn((sql, bindings) => {
        if (/LOWER\(name\)\s*=\s*LOWER\(\?\)/i.test(sql)) {
          const needle = String(bindings[0]).toLowerCase();
          const prev = filterFn;
          filterFn = (r) => prev(r) && String(r.name || '').toLowerCase() === needle;
        }
        return chain;
      }),
      where: jest.fn((cond) => {
        if (typeof cond === 'function') {
          const nonNullCols = [];
          const sub = { orWhereNotNull: (c) => { nonNullCols.push(c); return sub; } };
          cond.call(sub, sub);
          const prev = filterFn;
          filterFn = (r) => prev(r) && nonNullCols.some((c) => r[c] != null);
          return chain;
        }
        const prev = filterFn;
        filterFn = (r) => prev(r) && Object.entries(cond).every(([k, v]) => r[k] === v);
        return chain;
      }),
      first: jest.fn(async () => {
        const src = table === 'property_application_history' ? pahRows : rows;
        return src.find(filterFn) || null;
      }),
      select: jest.fn(async () => (table === 'products_catalog' ? rows.filter(filterFn).map((r) => ({ ...r })) : [])),
      update: jest.fn(async (patch) => {
        const matched = rows.filter(filterFn);
        for (const r of matched) Object.assign(r, patch);
        return matched.length;
      }),
      columnInfo: jest.fn(async () => Object.fromEntries([...(cols[table] || [])].map((c) => [c, {}]))),
    };
    return chain;
  });

  knex.fn = { now: () => 'NOW()' };
  knex.raw = jest.fn(async () => ({ rows: [] }));
  knex.schema = {
    hasTable: jest.fn(async (t) => t === 'products_catalog' || t === 'property_application_history' || t === 'audit_log'),
    hasColumn: jest.fn(async (t, c) => Boolean(cols[t]?.has(c))),
    alterTable: jest.fn(async (t, cb) => {
      const builder = {
        decimal: (c) => ({ nullable: () => { cols[t].add(c); } }),
        text: (c) => ({ nullable: () => { cols[t].add(c); } }),
        dropColumn: (c) => { cols[t].delete(c); },
      };
      cb(builder);
    }),
  };
  return { knex, rows, cols };
}

describe('20261219093000_catalog_units_surfac910_fdacs migration', () => {
  beforeEach(() => {
    recordAuditEvent.mockClear();
  });

  test('every migration audit action fits audit_log.action varchar(96)', () => {
    for (const fix of migration.CATALOG_FIXES) {
      const action = `migration:${migration.MIGRATION}:${fix.tag}`;
      expect(action.length).toBeLessThanOrEqual(96);
    }
  });

  test('Surf-AC 910 customer copy has zero customerCopyViolations', () => {
    for (const [key, text] of Object.entries(migration.SURF_AC_COPY)) {
      expect([key, customerCopyViolations(text)]).toEqual([key, []]);
    }
  });

  test('applies guarded unit/rate fixes, unblocks Surf-AC 910, sets bait weights, and is idempotent', async () => {
    const { knex, rows, cols } = makeFakeKnex([
      { id: '1', name: 'Quali-Pro Strobe Pro SC', inventory_unit: null, rate_unit: 'fl oz' },
      { id: '2', name: 'In2Care In2Mix Refill Sachets', inventory_unit: null },
      {
        id: '3', name: 'Surf-AC 910 Nonionic Surfactant', inventory_unit: null,
        default_rate: null, default_unit: null, service_lines: null,
        approved_for_service_report: false, customer_visibility: 'internal_only',
        manufacturer: null, public_summary: null, service_report_summary: null,
        customer_precaution_summary: null, reentry_summary: null, reentry_text: null,
        pet_kid_guidance_text: null,
      },
      { id: '4', name: 'LESCO 90/10 Nonionic Surfactant', default_rate: '0.2', default_unit: 'fl_oz/gal' },
      {
        id: '5', name: 'Sedgehammer Plus Halosulfuron-Methyl 5% Post Emergent Soluble Herbicide',
        default_rate_per_1000: '0.5000', rate_unit: 'oz', default_rate: null, default_unit: null,
        allows_surfactant: null, compatibility_notes: null,
      },
      { id: '6', name: 'Certainty Turf Herbicide', default_rate_per_1000: null, rate_unit: null, default_rate: '1.25-2', default_unit: 'oz/acre' },
      { id: '7', name: 'Blindside Herbicide', excluded_turf_species: null, compatibility_notes: null },
      { id: '8', name: 'Contrac Blox', inventory_unit: 'lb', unit_weight_oz: null },
      { id: '9', name: 'Tomcat Bait Chunx with Bromethalin', inventory_unit: 'lb', unit_weight_oz: null },
      { id: '10', name: 'Gentrol Complete EC3', default_unit: 'oz/gal' },
      { id: '11', name: 'Scion Insecticide', cost_unit: 'oz' },
      { id: '12', name: 'Termite protection notice sticker 5.5x4', default_unit: 'oz' },
    ]);

    await migration.up(knex);

    expect(cols.products_catalog.has('unit_weight_oz')).toBe(true);
    expect(cols.property_application_history.has('product_name_snapshot')).toBe(true);
    expect(cols.property_application_history.has('site_address_snapshot')).toBe(true);

    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(byId['1']).toMatchObject({ inventory_unit: 'fl_oz', rate_unit: 'fl_oz' });
    expect(byId['2']).toMatchObject({ inventory_unit: 'each' });
    expect(byId['3']).toMatchObject({
      inventory_unit: 'fl_oz',
      default_rate: '0.32',
      default_unit: 'fl_oz/gal',
      service_lines: '["lawn"]',
      approved_for_service_report: true,
      customer_visibility: 'portal_only',
      manufacturer: 'Drexel Chemical',
    });
    expect(byId['4']).toMatchObject({ default_rate: '0.32' });
    expect(byId['5']).toMatchObject({
      default_rate_per_1000: 13.5,
      rate_unit: 'g',
      default_rate: '13.5',
      default_unit: 'g',
      allows_surfactant: false,
    });
    expect(byId['6']).toMatchObject({
      default_rate_per_1000: 0.8,
      rate_unit: 'g',
      default_rate: '0.8',
      default_unit: 'g',
    });
    expect(byId['7']).toMatchObject({ excluded_turf_species: '["bahia"]' });
    expect(byId['8']).toMatchObject({ unit_weight_oz: 1.0 });
    expect(byId['9']).toMatchObject({ unit_weight_oz: 1.0 });
    expect(byId['10']).toMatchObject({ default_unit: 'fl_oz/gal' });
    expect(byId['11']).toMatchObject({ cost_unit: 'fl_oz' });
    expect(byId['12']).toMatchObject({ default_unit: 'each' });
    expect(recordAuditEvent).toHaveBeenCalledTimes(12);

    // Re-running is a clean no-op (zero extra audit writes)
    recordAuditEvent.mockClear();
    await migration.up(knex);
    expect(recordAuditEvent).not.toHaveBeenCalled();

    // down() drops only the 3 added columns
    await migration.down(knex);
    expect(cols.products_catalog.has('unit_weight_oz')).toBe(false);
    expect(cols.property_application_history.has('product_name_snapshot')).toBe(false);
    expect(cols.property_application_history.has('site_address_snapshot')).toBe(false);
  });

  test('does not overwrite office edits or ambiguous duplicate names', async () => {
    const { knex, rows } = makeFakeKnex([
      { id: 'a', name: 'Certainty Turf Herbicide', default_rate_per_1000: '0.75', rate_unit: 'g' },
      { id: 'b', name: 'Contrac Blox', unit_weight_oz: null },
      { id: 'c', name: 'Contrac Blox', unit_weight_oz: null },
    ]);

    await migration.up(knex);

    expect(rows[0].default_rate_per_1000).toBe('0.75');
    expect(rows[1].unit_weight_oz).toBeNull();
    expect(rows[2].unit_weight_oz).toBeNull();
    expect(recordAuditEvent).not.toHaveBeenCalled();
  });

  test('down() refuses to drop FDACS snapshot columns once any recorded application has snapshot data', async () => {
    const { knex, cols } = makeFakeKnex([], [
      { id: 'pah-1', product_name_snapshot: 'Taurus SC', site_address_snapshot: '100 Main St Apt 2B, Bradenton, FL, 34205' },
    ]);
    await migration.up(knex);
    await expect(migration.down(knex)).rejects.toThrow(/cannot drop FDACS snapshot columns/i);
    expect(cols.property_application_history.has('product_name_snapshot')).toBe(true);
    expect(cols.property_application_history.has('site_address_snapshot')).toBe(true);
  });
});
