'use strict';

// Verifies the ext_gp_perim v2 migration (retiring Demand CS / Alpine WSG)
// and the approved generic-name additions across protocols.json,
// tree-shrub-field-guide.json, and lawn-protocol-v13.json (owner 2026-12-02).

const migration = require('../models/migrations/20261202033000_protocol_template_ext_gp_perim_v2');
const protocols = require('../config/protocols.json');
const lawnV13 = require('../config/lawn-protocol-v13.json');
const tsGuide = require('../config/tree-shrub-field-guide.json');
const { treeShrubFieldGuide } = require('../services/tree-shrub-field-guide');

function makeFakeKnex(initial) {
  const tables = JSON.parse(JSON.stringify(initial));
  const rawCalls = [];
  const updateCalls = [];
  let seq = 0;

  function matches(row, filters) {
    return filters.every((f) => {
      if (f.type === 'in') return f.values.map(String).includes(String(row[f.col]));
      return Object.entries(f.obj).every(([k, v]) => (v == null ? row[k] == null : String(row[k]) === String(v)));
    });
  }

  function builder(table) {
    const filters = [];
    const b = {
      where(a, v) { filters.push({ type: 'eq', obj: typeof a === 'object' ? a : { [a]: v } }); return b; },
      whereIn(col, values) { filters.push({ type: 'in', col, values }); return b; },
      orderByRaw() { return b; },
      select() { return b; },
      first() {
        const hit = (tables[table] || []).filter((r) => matches(r, filters));
        return Promise.resolve(hit[0] ? JSON.parse(JSON.stringify(hit[0])) : undefined);
      },
      then(resolve, reject) {
        const hit = (tables[table] || []).filter((r) => matches(r, filters));
        return Promise.resolve(hit.map((r) => JSON.parse(JSON.stringify(r)))).then(resolve, reject);
      },
      insert(input) {
        const made = (Array.isArray(input) ? input : [input]).map((row) => {
          seq += 1;
          const next = { id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`, ...row };
          tables[table].push(next);
          return next;
        });
        const p = Promise.resolve(made.map((r) => r.id));
        p.returning = () => Promise.resolve(made.map((r) => JSON.parse(JSON.stringify(r))));
        return p;
      },
      update(patch) {
        updateCalls.push({ table, filters: JSON.parse(JSON.stringify(filters)), patch: { ...patch } });
        const hit = (tables[table] || []).filter((r) => matches(r, filters));
        hit.forEach((r) => Object.assign(r, patch));
        return Promise.resolve(hit.length);
      },
      del() {
        const before = tables[table].length;
        tables[table] = tables[table].filter((r) => !matches(r, filters));
        return Promise.resolve(before - tables[table].length);
      },
    };
    return b;
  }

  const knex = (table) => builder(table);
  knex.schema = {
    hasTable: async (table) => Object.prototype.hasOwnProperty.call(tables, table),
  };
  knex.fn = { now: () => '2026-12-02T08:30:00Z' };
  knex.raw = async (sql, bindings = []) => {
    rawCalls.push({ sql, bindings });
    if (/INSERT INTO protocol_template_service_types/i.test(sql)) {
      const [protocol_template_id, service_type] = bindings;
      const exists = tables.protocol_template_service_types.some(
        (r) => r.protocol_template_id === protocol_template_id && r.service_type === service_type,
      );
      if (!exists) tables.protocol_template_service_types.push({ protocol_template_id, service_type });
    }
  };
  knex.tables = tables;
  knex.rawCalls = rawCalls;
  knex.updateCalls = updateCalls;
  return knex;
}

function baseTables({ withTaurus = true, withTech = true } = {}) {
  const products = [
    { id: 'p-cross', name: 'LESCO Crosscheck Plus', active: true },
    { id: 'p-surf', name: 'LESCO 90/10 Nonionic Surfactant', active: true },
  ];
  if (withTaurus) products.push({ id: 'p-taurus', name: 'Taurus SC', active: true });
  return {
    products_catalog: products,
    technicians: withTech ? [{ id: 'tech-admin-1', role: 'admin', created_at: '2026-01-01T00:00:00Z' }] : [],
    protocol_templates: [
      {
        id: 'tpl-v1',
        protocol_key: 'ext_gp_perim',
        version: 'v1',
        display_name: 'Exterior General Pest Perimeter',
        service_type: 'General Pest Control',
        status: 'active',
      },
    ],
    protocol_template_products: [
      { protocol_template_id: 'tpl-v1', product_id: 'p-demand', product_name_snapshot: 'Demand CS' },
      { protocol_template_id: 'tpl-v1', product_id: 'p-alpine', product_name_snapshot: 'Alpine WSG' },
    ],
    protocol_template_areas: [],
    protocol_template_actions: [],
    protocol_template_service_types: [
      ...migration.GENERAL_ALIASES,
      ...migration.QUARTERLY_ALIASES,
    ].map((service_type) => ({ protocol_template_id: 'tpl-v1', service_type })),
    audit_log: [],
  };
}

describe('protocol_template ext_gp_perim v2 migration', () => {
  test('audit action fits audit_log.action (<= 96 chars) and aliases stay disjoint across 15 strings', () => {
    expect(migration.AUDIT_ACTION.length).toBeLessThanOrEqual(96);
    const all = [...migration.GENERAL_ALIASES, ...migration.QUARTERLY_ALIASES];
    expect(all).toHaveLength(15);
    expect(new Set(all).size).toBe(15);
  });

  test('production path retires v1 without touching updated_at, activates v2 (no Taurus) + quarterly v1 (with Taurus), and is idempotent', async () => {
    const knex = makeFakeKnex(baseTables({ withTaurus: true, withTech: true }));
    await migration.up(knex);

    const v1 = knex.tables.protocol_templates.find((r) => r.id === 'tpl-v1');
    const v2 = knex.tables.protocol_templates.find((r) => r.protocol_key === 'ext_gp_perim' && r.version === 'v2');
    const q1 = knex.tables.protocol_templates.find((r) => r.protocol_key === 'ext_gp_perim_quarterly' && r.version === 'v1');

    expect(v1.status).toBe('retired');
    expect(v1.retired_by).toBe('tech-admin-1');
    expect(v1.retired_at).toBeTruthy();

    // Critical trigger invariant: active -> retired UPDATE must NEVER touch updated_at.
    const retireUpdate = knex.updateCalls.find((u) => u.table === 'protocol_templates' && u.patch.status === 'retired');
    expect(retireUpdate).toBeDefined();
    expect(Object.keys(retireUpdate.patch).sort()).toEqual(['effective_to', 'retired_at', 'retired_by', 'status']);

    expect(v2.status).toBe('active');
    expect(v2.supersedes_protocol_template_id).toBe('tpl-v1');
    expect(q1.status).toBe('active');
    expect(q1.supersedes_protocol_template_id).toBe('tpl-v1');

    const v2Products = knex.tables.protocol_template_products.filter((p) => p.protocol_template_id === v2.id).map((p) => p.product_name_snapshot);
    const q1Products = knex.tables.protocol_template_products.filter((p) => p.protocol_template_id === q1.id).map((p) => p.product_name_snapshot);
    expect(v2Products).toEqual(['LESCO Crosscheck Plus', 'LESCO 90/10 Nonionic Surfactant']);
    expect(q1Products).toEqual(['LESCO Crosscheck Plus', 'Taurus SC', 'LESCO 90/10 Nonionic Surfactant']);

    // Zero active templates reference Demand CS or Alpine WSG.
    const activeIds = new Set(knex.tables.protocol_templates.filter((t) => t.status === 'active').map((t) => t.id));
    const activeProductNames = knex.tables.protocol_template_products
      .filter((p) => activeIds.has(p.protocol_template_id))
      .map((p) => p.product_name_snapshot);
    expect(activeProductNames).not.toContain('Demand CS');
    expect(activeProductNames).not.toContain('Alpine WSG');

    // Aliases split cleanly by cadence: 9 general -> v2, 6 quarterly/semiannual -> q1.
    const v2Aliases = knex.tables.protocol_template_service_types.filter((a) => a.protocol_template_id === v2.id).map((a) => a.service_type);
    const q1Aliases = knex.tables.protocol_template_service_types.filter((a) => a.protocol_template_id === q1.id).map((a) => a.service_type);
    expect(v2Aliases).toEqual(migration.GENERAL_ALIASES);
    expect(q1Aliases).toEqual(migration.QUARTERLY_ALIASES);

    expect(knex.tables.audit_log.filter((a) => a.action === migration.AUDIT_ACTION)).toHaveLength(1);

    // Second run is a clean no-op.
    const snapshotBefore = JSON.stringify(knex.tables);
    await migration.up(knex);
    expect(JSON.stringify(knex.tables)).toBe(snapshotBefore);
  });

  test('empty-DB path (0 technicians, no Taurus SC) retires v1 cleanly and routes all 15 routine aliases to ext_gp_perim v2', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const knex = makeFakeKnex(baseTables({ withTaurus: false, withTech: false }));
      await migration.up(knex);

      const v1 = knex.tables.protocol_templates.find((r) => r.id === 'tpl-v1');
      const v2 = knex.tables.protocol_templates.find((r) => r.protocol_key === 'ext_gp_perim' && r.version === 'v2');
      const q1 = knex.tables.protocol_templates.find((r) => r.protocol_key === 'ext_gp_perim_quarterly');

      expect(v1.status).toBe('retired');
      expect(v1.retired_by).toBeNull();
      expect(v2.status).toBe('active');
      expect(q1).toBeUndefined();

      const v2Aliases = knex.tables.protocol_template_service_types.filter((a) => a.protocol_template_id === v2.id).map((a) => a.service_type);
      expect(v2Aliases).toHaveLength(15);

      // Re-run without Taurus SC is a clean no-op (no duplicate log or writes).
      const logsAfterFirst = logSpy.mock.calls.length;
      const snapshotBefore = JSON.stringify(knex.tables);
      await migration.up(knex);
      expect(JSON.stringify(knex.tables)).toBe(snapshotBefore);
      expect(logSpy.mock.calls.length).toBe(logsAfterFirst);
    } finally {
      logSpy.mockRestore();
    }
  });
});

describe('approved generic names on protocol cards (brand names unchanged)', () => {
  test('protocols.json adds generic labels on mixRates without renaming product keys', () => {
    const pestV1 = protocols.pest.visits.find((v) => v.visit === 1);
    expect(pestV1.mixRates.find((r) => r.product === 'Navigator SC').generic).toBeUndefined(); // the plan names it itself (owner 2027-01-01)
    expect(pestV1.mixRates.find((r) => r.product === 'LESCO 90/10 Nonionic Surfactant').generic).toBe('Surf-AC 910');
    expect(pestV1.mixRates.find((r) => r.product === 'Atticus Antapex WSG').generic).toBe('formerly Alpine WSG');

    const roachV1 = protocols.cockroach.visits.find((v) => v.visit === 1);
    expect(roachV1.mixRates.find((r) => r.product === 'Advion Evolution Cockroach Gel Bait').generic).toBeUndefined();

    expect(protocols.rodent.notes.join(' ')).toMatch(/EVO station\. Contrac Blox \(second-generation; kills owls/); // JT Eaton 2G costs more a pound
    expect(protocols.termite.notes.join(' ')).toMatch(/Imidacloprid 2F Select T\/I/);
    expect(protocols.termite.notes.join(' ')).toMatch(/do not use T&O-only LESCO Bandit 2F on termite jobs/i);
  });

  test('tree-shrub-field-guide propagates approved generics onto mixRates without altering product names', () => {
    expect(tsGuide.products.acelepryn.name).toBe('Acelepryn Insecticide');
    expect(tsGuide.products.acelepryn.generic).toBe('Atticus Asenra SC');
    expect(tsGuide.products.distance.generic).toBe('Atticus Defiance 0.86 EC');
    expect(tsGuide.products.merit.generic).toBe('LESCO Bandit 2F');
    expect(tsGuide.products.floramite.mixRates[0]).toMatchObject({ product: 'Floramite SC', generic: 'Bifenamite 2SC', perGallon: { amount: 0.04, amountMax: 0.08 } });
    expect(tsGuide.products.reliant.generic).toBeUndefined(); // Fungi-Phite has no Florida registration

    const guide = treeShrubFieldGuide({
      month: 'May',
      fieldGuide: {
        title: 'Test',
        routine: [{ key: 'reliant', where: 'foliar' }],
        conditional: [{ key: 'acelepryn', where: 'caterpillars' }],
        dont: [],
        palm: false,
      },
    });
    expect(guide.mixRates.find((r) => r.product === 'Reliant Systemic Fungicide').generic).toBeUndefined();
    expect(guide.mixRates.find((r) => r.product === 'Acelepryn Insecticide').generic).toBe('Atticus Asenra SC');
  });

  test('lawn-protocol-v13.json keeps exact catalog names before em-dash and shows approved generics identically across all 3 tracks', () => {
    for (const track of ['st_augustine', 'bermuda', 'zoysia']) {
      expect(lawnV13[track].notes.join(' ')).toMatch(/Atticus Sertay/);
      // Vendra II's label has no St. Augustine use (owner 2026-12-24): beds only.
      expect(lawnV13[track].notes.join(' ')).toMatch(/Fusilade II \(no generic: Vendra II is for landscape beds only\)/);
      expect(lawnV13[track].notes.join(' ')).not.toMatch(/Myclobutanil 20EW T&O/); // Gravex costs less
      expect(lawnV13[track].notes.join(' ')).toMatch(/Quali-Pro Prodiamine 4L/);
      for (const visit of lawnV13[track].visits) {
        for (const field of ['primary', 'secondary']) {
          for (const line of String(visit[field] || '').split('\n')) {
            if (!line.includes(' — ')) continue;
            const beforeDash = line.split(' — ')[0];
            expect(beforeDash).not.toMatch(/\(or /);
          }
        }
      }
    }
  });
});
