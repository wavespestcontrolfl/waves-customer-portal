'use strict';

const fs = require('fs');
const path = require('path');

jest.mock('../services/audit-log', () => ({
  recordAuditEvent: jest.fn(async ({ actor_type, action, resource_type, resource_id, metadata, trx }) => {
    if (trx?.tables?.audit_log) {
      trx.tables.audit_log.push({
        id: `audit-${trx.tables.audit_log.length + 1}`,
        actor_type,
        action,
        resource_type,
        resource_id,
        metadata,
        created_at: new Date(Date.now() + trx.tables.audit_log.length).toISOString(),
      });
    }
  }),
}));

const ppeMig = require('../models/migrations/20261203211000_catalog_ppe_and_fertilizer_docs');

function makeFakeKnex(initial) {
  const tables = JSON.parse(JSON.stringify(initial));

  function matches(row, filters) {
    return filters.every((f) => {
      if (f.type === 'eq') return Object.entries(f.obj).every(([k, v]) => (v == null ? row[k] == null : String(row[k]) === String(v)));
      if (f.type === 'null') return row[f.col] == null;
      if (f.type === 'in') return f.vals.some((v) => String(row[f.col]) === String(v));
      if (f.type === 'or') return f.branches.some((branch) => matches(row, [branch]));
      if (f.type === 'like') {
        const re = new RegExp(`^${String(f.val).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*')}$`);
        return re.test(String(row[f.col] || ''));
      }
      return true;
    });
  }

  function builder(table) {
    const filters = [];
    let orderDesc = false;
    const b = {
      where(a, op, v) {
        if (typeof a === 'function') {
          const branches = [];
          const sub = {
            whereNull(col) { branches.push({ type: 'null', col }); return sub; },
            orWhereIn(col, vals) { branches.push({ type: 'in', col, vals }); return sub; },
          };
          a.call(sub, sub);
          filters.push({ type: 'or', branches });
        } else if (typeof a === 'object') {
          filters.push({ type: 'eq', obj: a });
        } else if (arguments.length === 2) {
          filters.push({ type: 'eq', obj: { [a]: op } });
        } else if (op === 'like') {
          filters.push({ type: 'like', col: a, val: v });
        }
        return b;
      },
      whereNull(col) { filters.push({ type: 'null', col }); return b; },
      orderBy(_col, dir) { orderDesc = String(dir || '').toLowerCase() === 'desc'; return b; },
      then(resolve, reject) {
        const list = (tables[table] || []).filter((r) => matches(r, filters));
        if (orderDesc) list.reverse();
        return Promise.resolve(list.map((r) => JSON.parse(JSON.stringify(r)))).then(resolve, reject);
      },
      update(patch) {
        const hit = (tables[table] || []).filter((r) => matches(r, filters));
        hit.forEach((r) => Object.assign(r, patch));
        const p = Promise.resolve(hit.length);
        p.returning = () => Promise.resolve(hit.map((r) => ({ id: r.id })));
        return p;
      },
    };
    return b;
  }

  const knex = (table) => builder(table);
  knex.schema = {
    hasTable: async (t) => Object.prototype.hasOwnProperty.call(tables, t),
    hasColumn: async (t, col) => Object.prototype.hasOwnProperty.call(tables, t) && (tables._cols?.[t]?.includes(col) ?? true),
  };
  knex.fn = { now: () => '2026-12-03T21:10:00Z' };
  knex.tables = tables;
  return knex;
}

describe('20261203211000_catalog_ppe_and_fertilizer_docs', () => {
  const C = ppeMig._CONSTANTS;

  test('every PPE string fits <= 118 chars, avoids prohibited words, keeps EPA labels off SDS Section 8, and ships local PDFs', () => {
    for (const step of ['doc', 'ppe_epa', 'ppe_non_epa', 'down']) {
      expect(`${C.ACTION_PREFIX}:${step}`.length).toBeLessThanOrEqual(96);
    }
    for (const { epa, ppe } of C.EPA_LABEL_PPE) {
      expect([epa, ppe.length <= 118]).toEqual([epa, true]);
      expect(ppe).not.toMatch(/\(per SDS\)|safety glasses|pet-safe|epa-approved/i);
    }
    for (const { name, ppe } of C.NON_EPA_PPE) {
      expect([name, ppe.length <= 118]).toEqual([name, true]);
      expect(ppe).not.toMatch(/safety glasses|pet-safe|epa-approved/i);
      if (name !== 'LESCO 90/10 Nonionic Surfactant') expect([name, ppe]).toEqual([name, expect.stringContaining('(per SDS)')]);
    }
    expect(C.EPA_LABEL_PPE.find((x) => x.epa === '59639-96').ppe).toMatch(/chem-resistant gloves\/footwear\+socks; chem-resistant apron \(mix\/load\/clean\) & overhead headgear/i);
    expect(C.EPA_LABEL_PPE.find((x) => x.epa === '53883-279').ppe).toMatch(/eyewear \(rodding\/sub-slab\/unvented\), NIOSH respirator \(unvented\)/i);
    expect(C.EPA_LABEL_PPE.find((x) => x.epa === '7969-210').ppe).toMatch(/eyewear \(rodding\/sub-slab\/unvented\), NIOSH respirator \(unvented\)/i);
    expect(C.NON_EPA_PPE.find((x) => x.name === 'ArborJet Mn-Jet Fe Micros').ppe).toMatch(/splash goggles.*fitted approved particulate respirator/i);
    expect(C.NON_EPA_PPE.find((x) => x.name === 'Arborjet Palm-Jet Palm Nutrition').ppe).toMatch(/splash goggles\/face shield.*fitted approved particulate respirator/i);
    expect(C.NON_EPA_PPE.find((x) => x.name === 'Arborjet NUTRIROOT 1 gal').ppe).toMatch(/splash goggles\/face shield.*fitted approved particulate respirator/i);
    for (const { name, label_url, sds_url } of C.DOC_BACKFILL) {
      for (const url of [label_url, sds_url].filter(Boolean)) {
        if (url.startsWith('/labels/')) {
          expect([name, fs.existsSync(path.join(__dirname, '../../client/public', url))]).toEqual([name, true]);
        } else {
          expect([name, /^https:\/\/.+\.pdf$/i.test(url)]).toEqual([name, true]);
        }
      }
    }
  });

  test('fills only NULL fields on active rows, preserves owner edits and retired rows, is idempotent, and down() reverts cleanly', async () => {
    const knex = makeFakeKnex({
      products_catalog: [
        { id: 'p-10', name: C.DOC_BACKFILL[0].name, epa_reg_number: 'N/A', active: true, label_url: null, sds_url: null, ppe_text: null },
        { id: 'p-edit', name: C.DOC_BACKFILL[1].name, epa_reg_number: 'N/A', active: true, label_url: 'https://owner.example/custom.pdf', sds_url: null, ppe_text: 'Owner custom PPE' },
        { id: 'p-merit', name: 'Merit 2F', epa_reg_number: '101563-60', active: true, label_url: 'https://x.test/m.pdf', sds_url: 'https://x.test/m-sds.pdf', ppe_text: null },
        { id: 'p-delta', name: 'Delta Dust', epa_reg_number: '101563-6', active: true, label_url: 'https://x.test/d.pdf', sds_url: 'https://x.test/d-sds.pdf', ppe_text: null },
        { id: 'p-retired-doc', name: C.DOC_BACKFILL[0].name, epa_reg_number: 'N/A', active: false, label_url: null, sds_url: null, ppe_text: null },
        { id: 'p-retired-epa', name: 'Merit 2F Retired', epa_reg_number: '101563-60', active: false, label_url: null, sds_url: null, ppe_text: null },
        { id: 'p-epa-colliding-name', name: 'Arborjet NUTRIROOT 1 gal', epa_reg_number: '99999-1', active: true, label_url: null, sds_url: null, ppe_text: null },
      ],
      audit_log: [],
    });

    await ppeMig.up(knex);

    const p10 = knex.tables.products_catalog.find((r) => r.id === 'p-10');
    const pEdit = knex.tables.products_catalog.find((r) => r.id === 'p-edit');
    const pMerit = knex.tables.products_catalog.find((r) => r.id === 'p-merit');
    const pDelta = knex.tables.products_catalog.find((r) => r.id === 'p-delta');
    const pRetiredDoc = knex.tables.products_catalog.find((r) => r.id === 'p-retired-doc');
    const pRetiredEpa = knex.tables.products_catalog.find((r) => r.id === 'p-retired-epa');
    const pEpaName = knex.tables.products_catalog.find((r) => r.id === 'p-epa-colliding-name');

    expect(p10.label_url).toBe(C.DOC_BACKFILL[0].label_url);
    expect(p10.sds_url).toBe(C.DOC_BACKFILL[0].sds_url);
    expect(p10.ppe_text).toContain('(per SDS)');

    // Owner custom label_url and ppe_text are untouched; only NULL sds_url filled.
    expect(pEdit.label_url).toBe('https://owner.example/custom.pdf');
    expect(pEdit.ppe_text).toBe('Owner custom PPE');
    expect(pEdit.sds_url).toBe(C.DOC_BACKFILL[1].sds_url);

    // EPA pesticide gets verbatim label PPE; fail-closed product stays NULL.
    expect(pMerit.ppe_text).toMatch(/Non-WPS: shirt, pants, gloves, shoes plus socks/);
    expect(pDelta.ppe_text).toBeNull();

    // Retired (active: false) rows and EPA-registered rows colliding on a non-EPA product name stay untouched for docs and SDS PPE.
    expect(pRetiredDoc).toMatchObject({ label_url: null, sds_url: null, ppe_text: null });
    expect(pRetiredEpa).toMatchObject({ label_url: null, sds_url: null, ppe_text: null });
    expect(pEpaName).toMatchObject({ label_url: null, sds_url: null, ppe_text: null });

    // Idempotent second run.
    const snap = JSON.stringify(knex.tables.products_catalog);
    await ppeMig.up(knex);
    expect(JSON.stringify(knex.tables.products_catalog)).toBe(snap);

    // down() clears only values written by this migration, keeping owner values intact, and a second down() is a no-op.
    await ppeMig.down(knex);
    expect(knex.tables.products_catalog.find((r) => r.id === 'p-10')).toMatchObject({ label_url: null, sds_url: null, ppe_text: null });
    expect(knex.tables.products_catalog.find((r) => r.id === 'p-edit')).toMatchObject({ label_url: 'https://owner.example/custom.pdf', sds_url: null, ppe_text: 'Owner custom PPE' });
    expect(knex.tables.products_catalog.find((r) => r.id === 'p-merit').ppe_text).toBeNull();
    const downCount = knex.tables.audit_log.filter((a) => a.action === `${C.ACTION_PREFIX}:down`).length;
    await ppeMig.down(knex);
    expect(knex.tables.audit_log.filter((a) => a.action === `${C.ACTION_PREFIX}:down`).length).toBe(downCount);
  });

  test('fails closed without mutating products_catalog when audit_log table is absent', async () => {
    const knex = makeFakeKnex({
      products_catalog: [
        { id: 'p-10', name: C.DOC_BACKFILL[0].name, epa_reg_number: 'N/A', active: true, label_url: null, sds_url: null, ppe_text: null },
      ],
    });
    await expect(ppeMig.up(knex)).rejects.toThrow(/audit_log table is required/i);
    expect(knex.tables.products_catalog[0]).toMatchObject({ label_url: null, sds_url: null, ppe_text: null });
  });
});
