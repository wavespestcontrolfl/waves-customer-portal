jest.mock('../services/audit-log', () => ({ recordAuditEvent: jest.fn() }));

const { recordAuditEvent } = require('../services/audit-log');
const cg = require('../services/content/content-guardrails');
const migration = require('../models/migrations/20261202040000_products_public_rolodex_sync');

const SAFE_RE = /\b(?:safe|safely|pet[-\s]?safe|child[-\s]?safe|kid[-\s]?safe|family[-\s]?safe|harmless|risk[-\s]?free|non[-\s]?toxic|epa[-\s]?approved)\b/i;
const TIME_RE = /\b(?:\d+|one|two|three|four|five|six|ten|fifteen|twenty|thirty|forty|sixty|half\s+an?|an?)\s*(?:minutes?|mins?|hours?|hrs?|seconds?|secs?|days?)\b/i;

function makeFakeKnex({ initialRows, cols }) {
  const rows = initialRows.map((r) => ({ ...r }));
  const knex = (table) => {
    expect(table).toBe('products_catalog');
    let filters = [];
    const builder = {
      where(cond) {
        Object.entries(cond).forEach(([k, v]) => filters.push((r) => r[k] === v));
        return builder;
      },
      select() {
        return builder;
      },
      count() {
        return builder;
      },
      first() {
        const hit = rows.filter((r) => filters.every((f) => f(r)));
        return Promise.resolve({ cnt: hit.length });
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
  knex.fn = { now: () => '2026-12-02T00:00:00Z' };
  knex.schema = {
    hasTable: async () => true,
    hasColumn: async (table, col) => table === 'products_catalog' && cols.has(col),
  };
  knex._rows = rows;
  return knex;
}

beforeEach(() => {
  recordAuditEvent.mockReset();
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('20261202040000 products public rolodex sync migration', () => {
  it('targets exactly 119 public products and 2 portal-only cleaners with unique names', () => {
    const names = migration.ITEMS.map((i) => i.name);
    expect(new Set(names).size).toBe(121);
    expect(migration.ITEMS.filter((i) => i.vis === 'public')).toHaveLength(119);
    expect(migration.ITEMS.filter((i) => i.vis === 'portal')).toHaveLength(2);
    expect(migration.AUDIT_ACTION.length).toBeLessThanOrEqual(96);
  });

  it('respects column length limits and valid HTTPS PDF URLs', () => {
    for (const item of migration.ITEMS) {
      if (item.signal_word) expect(item.signal_word.length).toBeLessThanOrEqual(20);
      if (item.active_ingredient) expect(item.active_ingredient.length).toBeLessThanOrEqual(150);
      if (item.label_url) expect(item.label_url).toMatch(/^https:\/\/\S+$/);
      if (item.sds_url) expect(item.sds_url).toMatch(/^https:\/\/\S+$/);
    }
  });

  it('keeps all seeded safety copy compliant with content-guardrails and zero banned words or fixed times', () => {
    for (const item of migration.ITEMS) {
      const fields = [item.active_ingredient, item.public_summary, item.reentry_text, item.pet_kid_guidance_text].filter(Boolean);
      for (const text of fields) {
        expect(text).not.toMatch(SAFE_RE);
        expect(text).not.toMatch(TIME_RE);
      }
      if (fields.length > 0) {
        const res = cg.evaluate({ body: fields.join('\n\n'), title: item.name });
        const p0 = (res.findings || []).filter((f) => f.code === 'REENTRY_SAFETY_CLAIM' || f.code === 'BANNED_TOPIC' || f.severity === 'P0');
        expect(p0).toEqual([]);
      }
    }
    // Sanity check that passing a draft object with { body, title } catches a prohibited claim
    const bad = cg.evaluate({ body: 'Keep off lawn for 30 minutes; our spray is pet-safe.', title: 'Synthetic Test' });
    expect((bad.findings || []).length).toBeGreaterThan(0);
  });

  it('applies idempotently across runs, validates eligibility, preserves retired/empty SKUs, and stamps label_verified_at only on reviewed labels', async () => {
    const cols = new Set([
      'id', 'name', 'active', 'customer_visibility', 'content_status', 'approved_for_public_page',
      'epa_reg_number', 'signal_word', 'active_ingredient', 'public_summary', 'customer_safety_summary',
      'reentry_text', 'pet_kid_guidance_text', 'label_url', 'sds_url', 'label_verified_at', 'updated_at',
    ]);
    const initialRows = migration.ITEMS.map((item, idx) => ({
      id: `00000000-0000-0000-0000-${String(idx + 1).padStart(12, '0')}`,
      name: item.name,
      active: true,
      epa_reg_number: item.expectedEpa || item.epa_reg_number || (item.isPesticide ? '100-1' : 'N/A'),
      signal_word: item.signal_word || 'Caution',
      public_summary: item.public_summary || 'Summary',
      reentry_text: item.reentry_text || 'Wait until dry.',
      pet_kid_guidance_text: item.pet_kid_guidance_text || 'Keep pets off until dry.',
      customer_visibility: 'portal_only',
      content_status: 'draft',
      approved_for_public_page: false,
      label_url: item.verifiedLabelUrl || (item.vis === 'public' ? 'https://example.com/lbl.pdf' : null),
      sds_url: item.sds_url || (item.vis === 'public' ? 'https://example.com/sds.pdf' : null),
      label_verified_at: null,
    }));
    // Retired duplicate, empty In2Care housing shell, and unverified In2Care row must stay untouched
    initialRows.push(
      {
        id: '99999999-9999-9999-9999-999999999999',
        name: 'Demand CS',
        active: false,
        customer_visibility: 'portal_only',
        content_status: 'draft',
        approved_for_public_page: false,
      },
      {
        id: '88888888-8888-8888-8888-888888888888',
        name: 'In2Care Mosquito Station (empty unit, no refill)',
        active: true,
        epa_reg_number: 'N/A',
        customer_visibility: 'portal_only',
        content_status: 'draft',
        approved_for_public_page: false,
      },
      {
        id: '77777777-7777-7777-7777-777777777777',
        name: 'In2Care Mosquito Station',
        active: true,
        epa_reg_number: 'N/A',
        customer_visibility: 'portal_only',
        content_status: 'draft',
        approved_for_public_page: false,
      }
    );

    const knex = makeFakeKnex({ initialRows, cols });
    await migration.up(knex);
    expect(recordAuditEvent).toHaveBeenCalledTimes(121);
    for (const call of recordAuditEvent.mock.calls) {
      expect(call[0].action).toBe(migration.AUDIT_ACTION);
      expect(call[0].critical).toBe(true);
    }

    const retired = knex._rows.find((r) => r.id === '99999999-9999-9999-9999-999999999999');
    const emptyUnit = knex._rows.find((r) => r.id === '88888888-8888-8888-8888-888888888888');
    const wrongIn2 = knex._rows.find((r) => r.id === '77777777-7777-7777-7777-777777777777');
    const cleaner = knex._rows.find((r) => r.name === 'Harris 30% Vinegar Concentrate');
    expect(retired.approved_for_public_page).toBe(false);
    expect(emptyUnit.approved_for_public_page).toBe(false);
    expect(wrongIn2.approved_for_public_page).toBe(false);
    expect(cleaner.approved_for_public_page).toBe(false);
    expect(cleaner.label_verified_at).toBeNull();

    // Idempotent second run writes nothing and emits zero audit events
    recordAuditEvent.mockClear();
    await migration.up(knex);
    expect(recordAuditEvent).not.toHaveBeenCalled();

    // Missing EPA registration on a known pesticide or mismatched reviewed label stays ineligible
    expect(migration.isEligibleForPublic({
      public_summary: 'Summary',
      reentry_text: 'Wait until dry.',
      pet_kid_guidance_text: 'Keep off.',
      epa_reg_number: 'N/A',
      signal_word: 'Caution',
      label_url: 'https://example.com/lbl.pdf',
      sds_url: 'https://example.com/sds.pdf',
    }, { isPesticide: true })).toBe(false);
    expect(migration.isEligibleForPublic({
      public_summary: 'Summary',
      reentry_text: 'Wait until dry.',
      pet_kid_guidance_text: 'Keep off.',
      epa_reg_number: '100-1',
      signal_word: 'Caution',
      label_url: 'https://admin-edited.example/other.pdf',
      sds_url: 'https://example.com/sds.pdf',
    }, { isPesticide: true, verifiedLabelUrl: 'https://example.com/reviewed.pdf' })).toBe(false);

    // Soluble liquid spray vs soluble soil drench must never carry granular/sweep claims
    const solubleLiquid = migration.ITEMS.find((it) => it.name === 'LESCO 20-20-20 Soluble');
    expect(solubleLiquid.reentry_text).toMatch(/liquid/i);
    expect(solubleLiquid.pet_kid_guidance_text).not.toMatch(/granule|sweep/i);
    const sequestar = migration.ITEMS.find((it) => it.name === 'Sequestar 6% Fe EDDHA Soluble Micronutrient');
    expect(sequestar.pet_kid_guidance_text).not.toMatch(/granule|sweep/i);

    // Items with label_url replacements (e.g. Arena 50 WDG) upgrade expected prior URLs but never clobber admin-edited URLs
    const replacingItem = migration.ITEMS.find((it) => Boolean(it.label_url && it.verifiedLabelUrl));
    expect(replacingItem).toBeDefined();
    const expectedPriorKnex = makeFakeKnex({
      initialRows: [{
        id: 'prior-lbl-1',
        name: replacingItem.name,
        active: true,
        epa_reg_number: replacingItem.expectedEpa,
        signal_word: 'Caution',
        public_summary: 'Old',
        reentry_text: 'Old.',
        pet_kid_guidance_text: 'Old.',
        customer_visibility: 'portal_only',
        content_status: 'draft',
        approved_for_public_page: false,
        label_url: replacingItem.expectedPriorLabelUrl,
        sds_url: 'https://example.com/sds.pdf',
      }],
      cols,
    });
    await migration.up(expectedPriorKnex);
    expect(expectedPriorKnex._rows[0].label_url).toBe(replacingItem.verifiedLabelUrl);
    expect(expectedPriorKnex._rows[0].label_verified_at).toBe('2026-12-02T00:00:00Z');
    expect(expectedPriorKnex._rows[0].approved_for_public_page).toBe(true);

    const adminEditedReplaceKnex = makeFakeKnex({
      initialRows: [{
        id: 'admin-lbl-1',
        name: replacingItem.name,
        active: true,
        epa_reg_number: replacingItem.expectedEpa,
        signal_word: 'Danger',
        public_summary: 'Admin summary untouched',
        reentry_text: 'Admin reentry untouched.',
        pet_kid_guidance_text: 'Admin pet untouched.',
        customer_visibility: 'portal_only',
        content_status: 'draft',
        approved_for_public_page: false,
        label_url: 'https://admin-edited.example/custom-replace-label.pdf',
        sds_url: 'https://example.com/sds.pdf',
      }],
      cols,
    });
    await expect(migration.up(adminEditedReplaceKnex)).resolves.toBeUndefined();
    expect(adminEditedReplaceKnex._rows[0].label_url).toBe('https://admin-edited.example/custom-replace-label.pdf');
    expect(adminEditedReplaceKnex._rows[0].label_verified_at).toBeUndefined();
    expect(adminEditedReplaceKnex._rows[0].approved_for_public_page).toBe(false);

    // Inherited prohibited claims or fixed wait times in customer_safety_summary block public promotion
    const unsafeInheritedKnex = makeFakeKnex({
      initialRows: [{
        id: 'unsafe-inherited-1',
        name: replacingItem.name,
        active: true,
        epa_reg_number: replacingItem.expectedEpa,
        signal_word: 'Caution',
        customer_safety_summary: 'Our spray is pet-safe and keeps off lawn for 30 minutes.',
        customer_visibility: 'portal_only',
        content_status: 'draft',
        approved_for_public_page: false,
        label_url: replacingItem.verifiedLabelUrl,
        sds_url: 'https://example.com/sds.pdf',
      }],
      cols,
    });
    await expect(migration.up(unsafeInheritedKnex)).resolves.toBeUndefined();
    expect(unsafeInheritedKnex._rows[0].approved_for_public_page).toBe(false);

    // Ineligible rows (e.g. edited label_url on an already-public row, or wrong EPA) must skip ALL field updates
    const reviewedItem = migration.ITEMS.find((it) => Boolean(it.verifiedLabelUrl && !it.label_url));
    expect(reviewedItem).toBeDefined();
    const guardedRow = {
      id: 'guarded-public-1',
      name: reviewedItem.name,
      active: true,
      epa_reg_number: reviewedItem.expectedEpa,
      signal_word: 'Danger',
      public_summary: 'Existing admin summary stays untouched',
      reentry_text: 'Existing reentry stays untouched.',
      pet_kid_guidance_text: 'Existing pet note stays untouched.',
      customer_visibility: 'public',
      content_status: 'approved_for_public_page',
      approved_for_public_page: true,
      label_url: 'https://admin-edited.example/custom-label.pdf',
      sds_url: 'https://example.com/sds.pdf',
    };
    const wrongEpaRow = {
      id: 'wrong-epa-1',
      name: reviewedItem.name,
      active: true,
      epa_reg_number: '99999-99',
      signal_word: 'Caution',
      public_summary: 'Wrong EPA row stays untouched',
      reentry_text: 'Wait until dry.',
      pet_kid_guidance_text: 'Keep off.',
      customer_visibility: 'portal_only',
      content_status: 'draft',
      approved_for_public_page: false,
      label_url: reviewedItem.verifiedLabelUrl,
      sds_url: 'https://example.com/sds.pdf',
    };
    const guardedKnex = makeFakeKnex({ initialRows: [guardedRow], cols });
    await expect(migration.up(guardedKnex)).resolves.toBeUndefined();
    expect(guardedKnex._rows[0].public_summary).toBe('Existing admin summary stays untouched');
    expect(guardedKnex._rows[0].signal_word).toBe('Danger');

    const wrongEpaKnex = makeFakeKnex({ initialRows: [wrongEpaRow], cols });
    await expect(migration.up(wrongEpaKnex)).resolves.toBeUndefined();
    expect(wrongEpaKnex._rows[0].public_summary).toBe('Wrong EPA row stays untouched');
    expect(wrongEpaKnex._rows[0].approved_for_public_page).toBe(false);

    // Populated catalog with non-matching rows and unseeded empty catalogs both skip cleanly (safe in fresh CI)
    const populatedUnmatched = makeFakeKnex({
      initialRows: [{ id: 'other-1', name: 'Other Product', active: true }],
      cols,
    });
    await expect(migration.up(populatedUnmatched)).resolves.toBeUndefined();

    const emptyKnex = makeFakeKnex({ initialRows: [], cols });
    await expect(migration.up(emptyKnex)).resolves.toBeUndefined();

    // Ambiguous duplicate active rows throw loudly
    const dupKnex = makeFakeKnex({ initialRows: [initialRows[0], { ...initialRows[0], id: 'dup-row' }], cols });
    await expect(migration.up(dupKnex)).rejects.toThrow(/ambiguous active rows/);
  });

  it('down is an explicit no-op', async () => {
    await expect(migration.down()).resolves.toBeUndefined();
  });
});
