jest.mock('../services/audit-log', () => ({ recordAuditEvent: jest.fn() }));

const { recordAuditEvent } = require('../services/audit-log');
const cg = require('../services/content/content-guardrails');
const syncMigration = require('../models/migrations/20261202040000_products_public_rolodex_sync');
const guardMigration = require('../models/migrations/20261202041000_products_public_rolodex_safety_guards');

function makeFakeKnex({ initialRows, cols }) {
  const rows = initialRows.map((r) => ({ ...r }));
  const knex = (table) => {
    expect(table).toBe('products_catalog');
    const filters = [];
    const builder = {
      where(cond) {
        Object.entries(cond).forEach(([k, v]) => filters.push((r) => r[k] === v));
        return builder;
      },
      select() {
        return builder;
      },
      forUpdate() {
        return Promise.resolve(rows.filter((r) => filters.every((f) => f(r))).map((r) => ({ ...r })));
      },
      async update(values) {
        const matched = rows.filter((r) => filters.every((f) => f(r)));
        matched.forEach((r) => Object.assign(r, values));
        return matched.length;
      },
    };
    return builder;
  };
  knex.fn = { now: () => '2026-12-02T04:10:00Z' };
  knex.schema = {
    hasTable: async () => true,
    hasColumn: async (table, col) => table === 'products_catalog' && cols.has(col),
  };
  knex._rows = rows;
  return knex;
}

const COLS = new Set([
  'id', 'name', 'active', 'epa_reg_number', 'signal_word', 'label_url', 'sds_url',
  'public_summary', 'customer_safety_summary', 'reentry_text', 'pet_kid_guidance_text',
  'customer_visibility', 'content_status', 'approved_for_public_page', 'updated_at',
]);

beforeEach(() => {
  recordAuditEvent.mockReset();
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('20261202041000 products public rolodex safety guards migration', () => {
  it('replaces Tomcat crack-and-crevice wording with EVO bait stations and keeps content-guardrails clean', () => {
    for (const [name, copy] of Object.entries(guardMigration.COPY_CORRECTIONS)) {
      const res = cg.evaluate({ body: `${copy.reentry_text}\n\n${copy.pet_kid_guidance_text}`, title: name });
      const p0 = (res.findings || []).filter((f) => f.code === 'REENTRY_SAFETY_CLAIM' || f.code === 'BANNED_TOPIC' || f.severity === 'P0');
      expect(p0).toEqual([]);
      expect(guardMigration.hasExtendedCompliantCopy(copy)).toBe(true);
    }
    const tomcat = guardMigration.COPY_CORRECTIONS['Tomcat Bait Chunx with Bromethalin'];
    expect(tomcat.reentry_text).toMatch(/EVO bait stations/i);
    expect(tomcat.reentry_text).not.toMatch(/crack|crevice/i);
    expect(tomcat.pet_kid_guidance_text).toMatch(/EVO bait station/i);
    expect(tomcat.pet_kid_guidance_text).not.toMatch(/crack|crevice/i);
  });

  it('rejects hyphenated and spelled-out re-entry intervals in safety guidance', () => {
    expect(guardMigration.hasExtendedCompliantCopy({
      customer_safety_summary: 'Observe a 30-minute re-entry interval after treatment.',
    })).toBe(false);
    expect(guardMigration.hasExtendedCompliantCopy({
      customer_safety_summary: 'Return after eight hours when the lawn dries.',
    })).toBe(false);
    expect(guardMigration.hasExtendedCompliantCopy({
      customer_safety_summary: 'People and pets stay off treated surfaces until dry.',
    })).toBe(true);
  });

  it('fixes bait copy sequentially after 20261202040000 and demotes changed Batch-1 labels or duration claims', async () => {
    const tomcatItem = syncMigration.ITEMS.find((it) => it.name === 'Tomcat Bait Chunx with Bromethalin');
    const advionItem = syncMigration.ITEMS.find((it) => it.name === 'Advion Evolution Cockroach Gel Bait');
    const tomcatPrior = guardMigration.COPY_CORRECTIONS['Tomcat Bait Chunx with Bromethalin'];
    const advionPrior = guardMigration.COPY_CORRECTIONS['Advion Evolution Cockroach Gel Bait'];
    const initialRows = [
      {
        id: 'tomcat-1',
        name: 'Tomcat Bait Chunx with Bromethalin',
        active: true,
        epa_reg_number: tomcatItem.expectedEpa,
        signal_word: 'Caution',
        label_url: tomcatItem.verifiedLabelUrl,
        sds_url: 'https://example.com/tomcat-sds.pdf',
        public_summary: 'Prior summary',
        reentry_text: 'Old',
        pet_kid_guidance_text: 'Old',
        customer_visibility: 'portal_only',
        content_status: 'draft',
        approved_for_public_page: false,
      },
      {
        id: 'advion-evo-1',
        name: 'Advion Evolution Cockroach Gel Bait',
        active: true,
        epa_reg_number: advionItem.expectedEpa,
        signal_word: 'Caution',
        label_url: advionItem.verifiedLabelUrl,
        sds_url: 'https://example.com/advion-sds.pdf',
        public_summary: 'Old',
        reentry_text: 'Old',
        pet_kid_guidance_text: 'Old',
        customer_visibility: 'portal_only',
        content_status: 'draft',
        approved_for_public_page: false,
      },
      {
        id: 'demand-edited-lbl',
        name: 'Demand CS',
        active: true,
        epa_reg_number: '100-1066',
        signal_word: 'Caution',
        label_url: 'https://admin-replaced.example/custom-demand-cs.pdf',
        sds_url: 'https://example.com/demand-sds.pdf',
        public_summary: 'Summary',
        reentry_text: 'Wait until dry.',
        pet_kid_guidance_text: 'Keep off until dry.',
        customer_visibility: 'public',
        content_status: 'approved_for_public',
        approved_for_public_page: true,
      },
      {
        id: 'scion-hyphen-time',
        name: 'Scion Insecticide',
        active: true,
        epa_reg_number: '101563-363',
        signal_word: 'Caution',
        label_url: guardMigration.BATCH1_REVIEWED_LABELS['Scion Insecticide'],
        sds_url: 'https://example.com/scion-sds.pdf',
        public_summary: 'Summary',
        customer_safety_summary: 'Observe a 30-minute re-entry interval after spraying.',
        reentry_text: 'Wait until dry.',
        pet_kid_guidance_text: 'Keep off until dry.',
        customer_visibility: 'public',
        content_status: 'approved_for_public',
        approved_for_public_page: true,
      },
      {
        id: 'heritage-spelled-time',
        name: 'Heritage G',
        active: true,
        epa_reg_number: '100-1323',
        signal_word: 'Caution',
        label_url: guardMigration.BATCH1_REVIEWED_LABELS['Heritage G'],
        sds_url: 'https://example.com/heritage-sds.pdf',
        public_summary: 'Summary',
        customer_safety_summary: 'Return after eight hours once watered in.',
        reentry_text: 'Wait until dry.',
        pet_kid_guidance_text: 'Keep off until dry.',
        customer_visibility: 'public',
        content_status: 'approved_for_public',
        approved_for_public_page: true,
      },
      {
        id: 'cyzmic-valid',
        name: 'Cyzmic CS',
        active: true,
        epa_reg_number: '53883-389',
        signal_word: 'Caution',
        label_url: guardMigration.BATCH1_REVIEWED_LABELS['Cyzmic CS'],
        sds_url: 'https://example.com/cyzmic-sds.pdf',
        public_summary: 'Summary',
        reentry_text: 'Wait until dry.',
        pet_kid_guidance_text: 'Keep off until dry.',
        customer_visibility: 'public',
        content_status: 'approved_for_public',
        approved_for_public_page: true,
      },
    ];

    const knex = makeFakeKnex({ initialRows, cols: COLS });
    await syncMigration.up(knex);
    expect(knex._rows.find((r) => r.id === 'tomcat-1').reentry_text).toBe(tomcatPrior.priorReentry);
    expect(knex._rows.find((r) => r.id === 'advion-evo-1').reentry_text).toBe(advionPrior.priorReentry);

    recordAuditEvent.mockClear();
    await guardMigration.up(knex);
    expect(recordAuditEvent).toHaveBeenCalledTimes(5);

    const tomcatAfter = knex._rows.find((r) => r.id === 'tomcat-1');
    const advionAfter = knex._rows.find((r) => r.id === 'advion-evo-1');
    expect(tomcatAfter.reentry_text).toBe(tomcatPrior.reentry_text);
    expect(tomcatAfter.pet_kid_guidance_text).toBe(tomcatPrior.pet_kid_guidance_text);
    expect(advionAfter.reentry_text).toBe(advionPrior.reentry_text);

    for (const id of ['demand-edited-lbl', 'scion-hyphen-time', 'heritage-spelled-time']) {
      const row = knex._rows.find((r) => r.id === id);
      expect(row.customer_visibility).toBe('portal_only');
      expect(row.content_status).toBe('draft');
      expect(row.approved_for_public_page).toBe(false);
    }
    expect(knex._rows.find((r) => r.id === 'cyzmic-valid').approved_for_public_page).toBe(true);

    // Idempotent second run writes nothing
    recordAuditEvent.mockClear();
    await guardMigration.up(knex);
    expect(recordAuditEvent).not.toHaveBeenCalled();

    // Admin edits on Tomcat are preserved
    const adminKnex = makeFakeKnex({
      initialRows: [{ ...tomcatAfter, reentry_text: 'Admin custom EVO station wording' }],
      cols: COLS,
    });
    await guardMigration.up(adminKnex);
    expect(adminKnex._rows[0].reentry_text).toBe('Admin custom EVO station wording');

    // Ambiguous duplicates throw
    const dupKnex = makeFakeKnex({ initialRows: [tomcatAfter, { ...tomcatAfter, id: 'dup-2' }], cols: COLS });
    await expect(guardMigration.up(dupKnex)).rejects.toThrow(/ambiguous active rows/);
  });

  it('down is an explicit no-op', async () => {
    await expect(guardMigration.down()).resolves.toBeUndefined();
  });
});
