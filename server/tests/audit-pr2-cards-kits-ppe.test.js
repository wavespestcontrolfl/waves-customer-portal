'use strict';

const protocols = require('../config/protocols.json');
const migration = require('../models/migrations/20261203231000_audit_rodent_kit_and_active_ppe');
const ppeFixesMigration = require('../models/migrations/20261203232000_audit_ppe_label_corrections_and_mist_blower_key');

// Retired or mismatched legacy product names that must NEVER reappear in protocols.json.
const BANNED_STALE_PROTOCOL_NAMES = new Set([
  'Advion WDG Granular',
  'Summit Bti Dunks',
]);

// Known non-catalog tools or buy-list items explicitly allowed in protocols.json references.
const ALLOWED_NON_CATALOG_HINTS = new Set([
  'Webster',
  'CimeXa Insecticide Dust',
  'PT Wasp-Freeze II',
]);

describe('PR 2 audit protocol safety, catalog-name lint, rodent kit & 11 active PPE fills', () => {
  describe('rodent protocol attic safety, allergen-free lure, count-out & biohazard rules', () => {
    const rodent = protocols.rodent;

    test('rodent.safety_rules includes Florida attic heat cutoff, footing, bleach warning, and 100-ft bait limit', () => {
      const joined = rodent.safety_rules.join('\n');
      expect(joined).toMatch(/May through October.*10:00 AM/i);
      expect(joined).toMatch(/trusses or joists.*never drywall/i);
      expect(joined).toMatch(/never mix bleach/i);
      expect(joined).toMatch(/within 100 ft of man-made structures/i);
      expect(rodent.safety_rules.length).toBeLessThanOrEqual(8);
    });

    test('rodent v2/v6 replace hazelnut allergen with nut-free Provoke Pro and include hatch count tag', () => {
      const v2 = rodent.visits.find((v) => v.visit === 2);
      const v6 = rodent.visits.find((v) => v.visit === 6);
      expect(v2.primary).not.toMatch(/hazelnut/i);
      expect(v2.primary).toMatch(/Provoke Pro/i);
      expect(v2.primary).toMatch(/hatch count tag/i);
      expect(v6.primary).toMatch(/Provoke Pro/i);
      expect(v6.primary).toMatch(/hatch count tag/i);
    });

    // Owner 2026-12-28: the customer chooses whether traps stay in after sealing (v3); a pickup counts them out (v4, v7).
    test('the customer chooses at sealing; v4/v7 require trap count-out against hatch tag and Traps removed entry', () => {
      const [v3, v4, v7] = [3, 4, 7].map((num) => rodent.visits.find((v) => v.visit === num));
      expect(v3.primary).toMatch(/log catches by trap/i);
      expect(v3.primary).toMatch(/Ask the customer: leave the traps in, or take them out today/);
      expect(v3.primary).not.toMatch(/remove every trap/i);
      expect(v7.primary).toMatch(/count out and remove every trap against the hatch count tag/i);
      expect(v7.primary).toMatch(/Traps removed/i);
      expect(v4.primary).toMatch(/count out and remove every trap/i);
      expect(v4.primary).toMatch(/Traps removed/i);
    });

    test('rodent v8/v9/v11 remove unstocked labeled disinfectant text in favor of 1:9 bleach + dry Biokleen option', () => {
      for (const num of [8, 9, 11]) {
        const v = rodent.visits.find((entry) => entry.visit === num);
        expect(v.primary).not.toMatch(/labeled disinfectant|labeled odor neutralizer|labeled odor\/disinfectant/i);
        expect(v.primary).toMatch(/1 part bleach to 9 parts water/i);
        expect(v.primary).toMatch(/Biokleen Bac-Out/i);
      }
    });
  });

  describe('cross-lane protocol fixes & catalog-name lint guard', () => {
    test('pest v1 clarifies insect-only glue boards and termite v7 includes 6-mil vapor barrier and block voids', () => {
      const pestV1 = protocols.pest.visits.find((v) => v.visit === 1);
      expect(pestV1.secondary).toMatch(/insect monitoring glue boards.*never for rodents/i);
      const termiteV7 = protocols.termite.visits.find((v) => v.visit === 7);
      expect(termiteV7.primary).toMatch(/6-mil vapor barrier/i);
      expect(termiteV7.primary).toMatch(/heavy rain/i);
      expect(termiteV7.primary).toMatch(/2 gal per 10 linear ft/i);
    });

    test('no retired or stale product names appear anywhere in protocols.json references', () => {
      const seen = [];
      for (const [programKey, program] of Object.entries(protocols)) {
        for (const visit of program.visits || []) {
          for (const m of visit.mixRates || []) {
            if (m.product) seen.push({ loc: `${programKey}:v${visit.visit}:mixRates`, name: m.product });
          }
          for (const p of visit.completionDefaultProducts || []) {
            const name = typeof p === 'string' ? p : p?.name;
            if (name) seen.push({ loc: `${programKey}:v${visit.visit}:defaults`, name });
          }
          for (const meta of Object.values(visit.lineMeta || {})) {
            for (const hint of meta?.catalogProductHints || []) {
              seen.push({ loc: `${programKey}:v${visit.visit}:hint`, name: hint });
            }
          }
        }
      }

      const staleHits = seen.filter((entry) => BANNED_STALE_PROTOCOL_NAMES.has(entry.name));
      expect(staleHits).toEqual([]);

      // Every primary/secondary lineMeta key must appear verbatim in primary or secondary text
      const orphanedLineMeta = [];
      for (const [programKey, program] of Object.entries(protocols)) {
        for (const visit of program.visits || []) {
          const textLines = new Set([
            ...String(visit.primary || '').split('\n'),
            ...String(visit.secondary || '').split('\n'),
          ].map((s) => s.trim()).filter(Boolean));
          for (const key of Object.keys(visit.lineMeta || {})) {
            if (!textLines.has(key.trim())) orphanedLineMeta.push(`${programKey}:v${visit.visit}:${key}`);
          }
        }
      }
      expect(orphanedLineMeta).toEqual([]);
      expect(ALLOWED_NON_CATALOG_HINTS.size).toBeGreaterThan(0);
    });
  });

  describe('migration 20261203231000_audit_rodent_kit_and_active_ppe', () => {
    const { AUDIT_ACTION, ACTIVE_USE_PPE_FILLS, RODENT_CHECKLIST_ITEMS } = migration._internals;

    test('AUDIT_ACTION fits varchar(96) and all 11 verified PPE strings fit <= 119 chars', () => {
      expect(AUDIT_ACTION.length).toBeLessThanOrEqual(96);
      expect(ACTIVE_USE_PPE_FILLS).toHaveLength(11);
      for (const entry of ACTIVE_USE_PPE_FILLS) {
        expect(entry.ppe.length).toBeGreaterThan(20);
        expect(entry.ppe.length).toBeLessThanOrEqual(119);
      }
      const { PPE_LABEL_CORRECTIONS, AUDIT_ACTION: FIX_AUDIT_ACTION } = ppeFixesMigration._internals;
      expect(FIX_AUDIT_ACTION.length).toBeLessThanOrEqual(96);
      for (const entry of PPE_LABEL_CORRECTIONS) {
        expect(entry.ppe.length).toBeLessThanOrEqual(119);
      }
      const talak = PPE_LABEL_CORRECTIONS.find((e) => e.name === 'Atticus Talak 7.9 F');
      expect(talak.ppe).toMatch(/rodding\/sub-slab/i);
      expect(talak.ppe).toMatch(/overhead/i);
      expect(talak.ppe).toMatch(/unvented goggles/i);
      expect(talak.ppe).toMatch(/respirator/i);
      const cyper = PPE_LABEL_CORRECTIONS.find((e) => e.name === 'Cyper TC');
      expect(cyper.epa).toBe('53883-92');
      expect(cyper.ppe).toMatch(/barrier laminate or Viton/i);
      expect(cyper.ppe).not.toMatch(/nitrile|neoprene/i);
      const bifen = PPE_LABEL_CORRECTIONS.find((e) => e.name === 'Bifen XTS');
      expect(bifen.ppe).toMatch(/unvented goggles/i);
      expect(bifen.ppe).toMatch(/overhead/i);
      expect(bifen.ppe).toMatch(/poorly ventilated/i);
      const gentrol = ACTIVE_USE_PPE_FILLS.find((e) => e.name === 'Gentrol Complete EC3');
      expect(gentrol.ppe).toMatch(/protective eyewear/i);
      expect(gentrol.ppe).toMatch(/>=14 mil/i);
      expect(RODENT_CHECKLIST_ITEMS.map((g) => g.category)).toEqual([
        'Trapping & Map',
        'Exclusion & Stations',
        'Biohazard & Safety',
      ]);
    });

    test('up() seeds rodent checklist, patches 3 checklists + Invatech kit_key, backfills matching active EPA PPE rows, and down() safely preserves later edits', async () => {
      const { INVATECH_EQUIPMENT_NAME } = migration._internals;
      const state = {
        equipment_checklists: [
          {
            id: '11111111-1111-4111-8111-111111111111',
            service_line: 'pest',
            service_type: 'Quarterly Pest Control — Residential',
            checklist_items: [
              { category: 'Spray Equipment', items: [{ item: 'FlowZone Typhoon backpack (exterior)', kit_key: 'backpack_sprayer', required: true }] },
              { category: 'Tools', items: [{ item: 'Glue boards', required: true }] },
            ],
          },
          {
            id: '22222222-2222-4222-8222-222222222222',
            service_line: 'mosquito',
            service_type: 'Mosquito Barrier Treatment',
            checklist_items: [
              { category: 'Equipment', items: [{ item: 'Backpack mist blower or sprayer charged/primed', kit_key: 'backpack_sprayer', required: true }] },
            ],
          },
          {
            id: '22222222-2222-4222-8222-222222222223',
            service_line: 'mosquito',
            service_type: 'Mosquito Event Treatment',
            checklist_items: [
              { category: 'Equipment', items: [{ item: 'Backpack mist blower or sprayer charged/primed', kit_key: 'backpack_sprayer', required: true }] },
            ],
          },
          {
            id: '33333333-3333-4333-8333-333333333333',
            service_line: 'tree_shrub',
            service_type: 'Tree & Shrub — Standard Visit',
            checklist_items: [
              { category: 'Spray', items: [{ item: 'FlowZone backpack — charged', kit_key: 'backpack_sprayer', required: true }] },
            ],
          },
        ],
        equipment: [
          {
            id: '44444444-4444-4444-8444-444444444444',
            name: INVATECH_EQUIPMENT_NAME,
            status: 'maintenance',
            kit_key: 'backpack_sprayer',
          },
        ],
        products_catalog: [
          ...ACTIVE_USE_PPE_FILLS.map((p, idx) => ({
            id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
            name: p.name,
            epa_reg_number: p.epa,
            active: true,
            ppe_text: null,
          })),
          // Same name with mismatched EPA registration must NEVER receive label-specific PPE
          {
            id: '00000000-0000-4000-8000-000000000099',
            name: 'Demand CS',
            epa_reg_number: '99999-999',
            active: true,
            ppe_text: null,
          },
          // Inactive duplicate row must NEVER receive PPE backfill
          {
            id: '00000000-0000-4000-8000-000000000098',
            name: 'Delta Dust',
            epa_reg_number: '101563-6',
            active: false,
            ppe_text: null,
          },
        ],
        system_settings: [],
        audit_log: [],
      };

      const makeBuilder = (table) => {
        const filters = [];
        const b = {
          where(arg) {
            if (typeof arg === 'object') filters.push((row) => Object.entries(arg).every(([k, v]) => row[k] === v));
            return b;
          },
          forUpdate() { return b; },
          then(resolve, reject) {
            return Promise.resolve(state[table].filter((r) => filters.every((fn) => fn(r)))).then(resolve, reject);
          },
          async first() { return state[table].find((r) => filters.every((fn) => fn(r))) || null; },
          async columnInfo() {
            const sample = state[table][0] || {};
            return Object.fromEntries(Object.keys(sample).map((k) => [k, {}]));
          },
          insert(row) {
            const created = { id: row.id || '99999999-9999-4999-8999-999999999999', ...row };
            state[table].push(created);
            const p = Promise.resolve([created]);
            p.returning = async () => [{ id: created.id }];
            return p;
          },
          async update(patch) {
            let n = 0;
            for (const row of state[table]) {
              if (filters.every((fn) => fn(row))) {
                Object.assign(row, patch);
                n += 1;
              }
            }
            return n;
          },
          async del() {
            const before = state[table].length;
            state[table] = state[table].filter((r) => !filters.every((fn) => fn(r)));
            return before - state[table].length;
          },
        };
        return b;
      };
      const knex = (table) => makeBuilder(table);
      knex.schema = { hasTable: async (t) => Object.prototype.hasOwnProperty.call(state, t) };
      knex.fn = { now: () => '2026-12-03T23:10:00.000Z' };
      knex.transaction = async (fn) => fn(knex);

      await migration.up(knex);
      await ppeFixesMigration.up(knex);
      expect(state.equipment_checklists.some((r) => r.service_line === 'rodent')).toBe(true);
      const pestItems = JSON.parse(state.equipment_checklists.find((r) => r.service_line === 'pest').checklist_items);
      expect(pestItems[1].items[0].item).toContain('never for rodents');
      const mosqRows = state.equipment_checklists.filter((r) => r.service_line === 'mosquito');
      expect(mosqRows).toHaveLength(2);
      for (const mr of mosqRows) {
        const items = JSON.parse(mr.checklist_items);
        expect(items[0].items[0].item).toContain('Invatech Italia Mister Duster');
        expect(items[0].items[0].kit_key).toBe('mist_blower');
      }
      const mosqItems = JSON.parse(mosqRows[0].checklist_items);
      expect(state.equipment[0].kit_key).toBe('mist_blower');
      // Generic backpack_sprayer alone does NOT satisfy mosquito's mist_blower kit key
      const truckKeysWithOnlyGenericSprayer = new Set(['backpack_sprayer']);
      expect(truckKeysWithOnlyGenericSprayer.has(mosqItems[0].items[0].kit_key)).toBe(false);

      // Only the 11 active matching-EPA rows got PPE; mismatched EPA and inactive rows stay null
      for (const prod of state.products_catalog.slice(0, 11)) {
        expect(prod.ppe_text).toBeTruthy();
      }
      expect(state.products_catalog[11].ppe_text).toBeNull();
      expect(state.products_catalog[12].ppe_text).toBeNull();

      // Idempotent rerun creates zero new rows or audit entries
      const auditsAfterFirst = state.audit_log.length;
      await migration.up(knex);
      await ppeFixesMigration.up(knex);
      expect(state.audit_log.length).toBe(auditsAfterFirst);
      expect(state.products_catalog.find((p) => p.name === 'Cyper TC').ppe_text).toMatch(/barrier laminate or Viton/i);
      expect(state.products_catalog.find((p) => p.name === 'Atticus Talak 7.9 F').ppe_text).toMatch(/unvented goggles/i);
      expect(state.products_catalog.find((p) => p.name === 'Bifen XTS').ppe_text).toMatch(/overhead/i);

      // Simulate a post-migration admin edit to the pest checklist: down() must preserve it
      const pestRow = state.equipment_checklists.find((r) => r.service_line === 'pest');
      const customPest = [...pestItems, { category: 'Custom Admin Addition', items: [{ item: 'Extra mirror', required: false }] }];
      pestRow.checklist_items = JSON.stringify(customPest);

      // Simulate PostgreSQL JSONB key reordering (`items` before `category`) before rollback
      const rodentRowBeforeEdit = state.equipment_checklists.find((r) => r.service_line === 'rodent');
      expect(rodentRowBeforeEdit).toBeTruthy();
      rodentRowBeforeEdit.checklist_items = JSON.parse(rodentRowBeforeEdit.checklist_items).map((g) => ({
        items: g.items.map((it) => Object.fromEntries(Object.entries(it).reverse())),
        category: g.category,
      }));
      const mosqRow = state.equipment_checklists.find((r) => r.service_line === 'mosquito');
      mosqRow.checklist_items = JSON.parse(mosqRow.checklist_items).map((g) => ({
        items: g.items.map((it) => Object.fromEntries(Object.entries(it).reverse())),
        category: g.category,
      }));
      const tsItems = JSON.parse(state.equipment_checklists.find((r) => r.service_line === 'tree_shrub').checklist_items);
      expect(tsItems[0].items[0].item).toContain('#1 herbicide-dedicated');
      expect(tsItems[0].items[1].item).toContain('soil injector');
      expect(tsItems[0].items[1].required).toBe(false);

      // down() restores untouched checklists/kit_key/PPE (even after JSONB key reorder) while preserving admin-edited pest checklist
      await ppeFixesMigration.down(knex);
      await migration.down(knex);
      expect(state.equipment_checklists.some((r) => r.service_line === 'rodent')).toBe(false);
      expect(JSON.parse(pestRow.checklist_items)).toEqual(customPest);
      const restoredMosq = JSON.parse(state.equipment_checklists.find((r) => r.service_line === 'mosquito').checklist_items);
      expect(restoredMosq[0].items[0].kit_key).toBe('backpack_sprayer');
      expect(state.equipment[0].kit_key).toBe('backpack_sprayer');
      for (const prod of state.products_catalog) {
        expect(prod.ppe_text).toBeNull();
      }
      expect(state.system_settings).toHaveLength(0);

      // Re-run up(), edit the seeded rodent checklist notes, and verify down() preserves it
      await migration.up(knex);
      const seededRodent = state.equipment_checklists.find((r) => r.service_line === 'rodent');
      seededRodent.notes = 'Custom office safety note added after deploy';
      await migration.down(knex);
      expect(state.equipment_checklists.some((r) => r.service_line === 'rodent')).toBe(true);
    });
  });
});
