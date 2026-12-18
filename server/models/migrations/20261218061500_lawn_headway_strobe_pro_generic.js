/**
 * Approve Quali-Pro Strobe Pro SC (EPA 53883-418) as Headway Fungicide's (EPA 100-1216) one-jug
 * backpack generic substitute and quarantine AzProp Select (EPA 89442-41) (owner 2026-12-18).
 *
 * 1. Seed/reconcile Quali-Pro Strobe Pro SC (EPA 53883-418, EPA PPLS 053883-00418-20260817.pdf,
 *    FL Active, SiteOne SKU 83014007): 0.52 lb azoxystrobin + 0.87 lb propiconazole/gal, liquid SC
 *    (shake well), handheld max 0.62 fl oz/gal (3 fl oz/5 gal = 1,000 sq ft; 2.4 fl oz/4 gal = 800 sq ft),
 *    15 mph wind cap, 23.75 fl oz/1k/yr cap, auto_reorder_enabled=false, inventory_on_hand=null ($0 spend).
 * 2. Insert eligible SiteOne vendor_pricing quote ($265.75/gal, SKU 83014007) when SiteOne vendor
 *    exists and no quote is stored yet, and populate initial catalog best-price cache.
 * 3. Quarantine AzProp Select Fungicide (EPA 89442-41): tech_selectable=false, backfill moa/frac,
 *    and replace stale backpack-approval text with FIFRA 0.6 fl oz/acre handheld cap.
 * 4. Re-point stale AzProp Select* aliases in product_aliases off Headway onto AzProp (or delete duplicates).
 *
 * down(): AzProp quarantine + alias unlinking are ONE-WAY. Strobe Pro SC deletion is refused whenever
 * referenced by any history/service/protocol/inventory/pricing/FK row or modified by an admin.
 */
const crypto = require('crypto');
const { isDeepStrictEqual } = require('node:util');
const { validateRule } = require('../../services/service-report/lawn-watering-rule');
const { HEADWAY_LIQUID_EPA, STROBE_PRO_SC_EPA, AZPROP_SELECT_EPA } = require('../../config/lawn-fungicide-equivalents');

const MIGRATION = '20261218061500_lawn_headway_strobe_pro_generic';
const ACTION = 'v13_strobe_pro_generic';
const ACTOR = 'migration 20261218061500';
const NAMES = Object.freeze({ HEADWAY: 'Headway Fungicide', STROBE_PRO: 'Quali-Pro Strobe Pro SC', AZPROP: 'AzProp Select Fungicide' });
const SITEONE_QUOTE = Object.freeze({
  sku: '83014007', price: 265.75, pricePerOz: Math.round((265.75 / 128) * 10000) / 10000,
  quantity: '1 gal', unit: 'gal', url: 'https://www.siteone.com/en/search/?text=83014007',
});
const STROBE_PRO_WATERING = Object.freeze({
  mode: 'hold', hold_until: 'dry', hold_hours: null, source: 'owner',
  label_note: 'No general rainfast or water-in clause on EPA 53883-418 (2026-08-17 label); keep off treated turf until spray dries (Waves standard 4-hour lawn spray rain check applies).',
  verified_at: '2026-12-18T00:00:00.000Z', verified_by: 'label-check-2026-12-18',
});
const STROBE_PRO_SAFETY_FIELDS = Object.freeze({
  category: 'fungicide', product_type: 'pesticide', formulation: 'liquid', manufacturer: 'Control Solutions, Inc.',
  active_ingredient: 'Azoxystrobin 6.0% + Propiconazole 10.0% (0.52 + 0.87 lb/gal)',
  moa_group: 'Group 11 + 3', frac_group: '3 + 11', epa_reg_number: STROBE_PRO_SC_EPA, signal_word: 'CAUTION',
  container_size: '1 gal', unit_size_oz: 128, siteone_sku: SITEONE_QUOTE.sku,
  default_rate_per_1000: 3.0, min_label_rate_per_1000: 0.75, max_label_rate_per_1000: 3.0, max_annual_per_1000: 23.75,
  rate_unit: 'fl oz', irrigation_required: false, approved_for_service_report: true,
  label_version: 'EPA PPLS 053883-00418-20260817.pdf (accepted 2026-08-17)',
  public_summary: 'A broad-spectrum fungicide used for turf disease management where label directions and local rules support treatment.',
  service_report_summary: 'Applied for targeted turf disease management according to label directions and technician service notes.',
  customer_precaution_summary: 'Keep people and pets off treated areas until the spray has dried. Do not graze treated turf or feed clippings to animals.',
  reentry_summary: 'Keep people and pets off treated areas until dry.',
  post_application_watering: STROBE_PRO_WATERING,
  mixing_instructions: 'Approved one-jug backpack generic for Headway Fungicide (same 0.52 lb azoxystrobin + 0.87 lb propiconazole/gal). Shake jug well (SC formulation settles). Handheld landscape-turf max 0.62 fl oz/gal: mix 3.0 fl oz in 5 gal per 1,000 sq ft (2.4 fl oz in a 4-gal FlowZone covers 800 sq ft). Do not spray when wind exceeds 15 mph. Max 3.0 fl oz/1k every 30 days on Bermudagrass; annual max 23.75 fl oz/1k/yr shared with Headway. Always log Quali-Pro Strobe Pro SC under EPA 53883-418 (never Headway EPA 100-1216).',
  label_source_note: 'EPA Reg. No. 53883-418 (Quali-Pro Strobe Pro SC / CSI 15-128B Azoxy + Propiconazole, EPA PPLS 053883-00418-20260817.pdf, accepted 2026-08-17, FL Active). Handheld landscape-turf cap 0.0025 lb azoxystrobin/gal = 0.62 fl oz/gal (p.10); wind <= 15 mph (p.7); Bermudagrass max 3.0 fl oz/1k every 30 days (p.8); annual max 8.1 gal/ac/yr = 23.75 fl oz/1k/yr (p.9); max 2 sequential QoI for gray leaf spot/Pythium or 3 for other diseases (p.13); no grazing/clippings as feed (p.5); toxic to fish (p.3).',
});
const STROBE_PRO_SPEC = Object.freeze({
  name: NAMES.STROBE_PRO, display_name: NAMES.STROBE_PRO, ...STROBE_PRO_SAFETY_FIELDS,
  active: true, tech_selectable: true, auto_reorder_enabled: false, inventory_on_hand: null,
  needs_pricing: true, content_status: 'draft', customer_visibility: 'internal_only',
});
const AZPROP_QUARANTINE_MIXING = 'BLOCKED FOR BACKPACK / HANDHELD SPRAYERS (FIFRA): AzProp Select (EPA 89442-41, 2025-11-10 label) caps handheld landscape-turf sprays at 0.6 fl oz/acre (0.014 fl oz/1,000 sq ft) and caps ground-boom wind at 10 mph. Do not load in backpacks. Use Headway Fungicide (EPA 100-1216) or Quali-Pro Strobe Pro SC (EPA 53883-418) instead.';
const AZPROP_QUARANTINE_NOTE = 'Quarantined from technician selection (owner 2026-12-18): EPA 89442-41 (089442-00041-20251110.pdf) limits handheld landscape-turf applications to 0.6 fl oz/acre and ground-boom wind to 10 mph. Replaced as Headway backpack generic by Quali-Pro Strobe Pro SC (EPA 53883-418).';
const REF_TABLES = Object.freeze([
  'lawn_protocol_products', 'lawn_protocol_product_actuals', 'property_application_history',
  'service_products', 'service_product_usage', 'product_limits', 'product_inventory_movements',
  'inventory_transactions', 'product_restock_requests', 'purchase_receipt_lines',
]);
const SKIP_AUDIT_COLS = new Set(['id', 'created_at', 'updated_at', 'best_price_updated_at', 'last_checked_at']);
const PRICE_CACHE_COLS = new Set([
  'best_price', 'best_vendor', 'best_vendor_pricing_id', 'best_price_amount_cached',
  'best_price_vendor_id_cached', 'best_price_status', 'needs_pricing', 'cost_per_unit', 'cost_unit',
]);

const parseJson = (v) => (typeof v === 'string' ? (() => { try { return JSON.parse(v) || {}; } catch { return {}; } })() : (v && typeof v === 'object' ? { ...v } : {}));
const pickCols = (obj, cols) => Object.fromEntries(Object.entries(obj || {}).filter(([k]) => Object.hasOwn(cols, k)));
const stripAuditMeta = (row) => Object.fromEntries(
  Object.entries(row || {}).filter(([k]) => !SKIP_AUDIT_COLS.has(k)).map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v]),
);
const normCell = (v) => (v instanceof Date ? v.toISOString() : v);
const isNumericPair = (a, b) => (typeof a === 'number' || (typeof a === 'string' && a.trim() !== '' && Number.isFinite(Number(a))))
  && (typeof b === 'number' || (typeof b === 'string' && b.trim() !== '' && Number.isFinite(Number(b))));
const sameValue = (cur, expected) => {
  const [a, b] = [normCell(cur), normCell(expected)];
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  if (typeof b === 'object') {
    const parsedA = typeof a === 'string' ? (() => { try { return JSON.parse(a); } catch { return a; } })() : a;
    return isDeepStrictEqual(parsedA, b);
  }
  if (isNumericPair(a, b) && (typeof a === 'number' || typeof b === 'number' || (/^-?\d+(?:\.\d+)?$/.test(String(a).trim()) && /^-?\d+(?:\.\d+)?$/.test(String(b).trim())))) {
    return Number(a) === Number(b);
  }
  return a === b;
};
const rowMatchesSnapshot = (cur, snap) => Boolean(cur) && Object.entries(snap || {}).every(([col, val]) => sameValue(cur[col], val));
const withUpdatedAt = (knex, cols, patch) => ({ ...patch, ...(Object.hasOwn(cols, 'updated_at') ? { updated_at: knex.fn.now() } : {}) });

function hasValidStrobeWatering(raw) {
  if (raw == null) return false;
  const parsed = validateRule(raw);
  return Boolean(parsed.valid && parsed.rule && parsed.rule.mode === 'hold' && parsed.rule.hold_until === 'dry');
}

async function findStrobeProRow(knex) {
  const byName = await knex('products_catalog').where({ name: NAMES.STROBE_PRO }).first('*');
  if (byName) return byName;
  const byEpa = await knex('products_catalog').where({ epa_reg_number: STROBE_PRO_SC_EPA }).first('*');
  if (byEpa) return byEpa;
  if (!(await knex.schema.hasTable('product_aliases'))) return null;
  const alias = await knex('product_aliases').where({ alias_name: NAMES.STROBE_PRO }).first('product_id');
  return alias ? knex('products_catalog').where({ id: alias.product_id }).first('*') : null;
}

async function reconcileExistingStrobePro(knex, existing, catalogCols) {
  const row = await knex('products_catalog').where({ id: existing.id }).forUpdate().first('*');
  if (row.epa_reg_number && String(row.epa_reg_number).trim() !== STROBE_PRO_SC_EPA) {
    throw new Error(`[${MIGRATION}] Existing ${row.name} row has unexpected EPA Reg. No. ${row.epa_reg_number}; expected ${STROBE_PRO_SC_EPA}`);
  }
  const [beforeFields, afterFields, dbPatch] = [{}, {}, {}];
  for (const [col, val] of Object.entries(STROBE_PRO_SAFETY_FIELDS)) {
    if (!Object.hasOwn(catalogCols, col)) continue;
    if (col === 'post_application_watering') {
      if (!hasValidStrobeWatering(row[col])) { beforeFields[col] = row[col] ?? null; afterFields[col] = val; dbPatch[col] = JSON.stringify(val); }
      continue;
    }
    if (row[col] == null || row[col] === '') { beforeFields[col] = row[col] ?? null; afterFields[col] = val; dbPatch[col] = val; }
  }
  if (Object.keys(dbPatch).length) await knex('products_catalog').where({ id: row.id }).update(withUpdatedAt(knex, catalogCols, dbPatch));
  return { row: await knex('products_catalog').where({ id: row.id }).first('*'), beforeFields, afterFields };
}

const RECALC_CATALOG_COLS = [
  'best_price', 'unit_size_oz', 'container_size', 'inventory_unit', 'cost_unit', 'cost_per_unit',
  'best_vendor', 'best_vendor_pricing_id', 'best_price_amount_cached', 'best_price_vendor_id_cached',
  'best_price_updated_at', 'best_price_status', 'needs_pricing',
];
const RECALC_VP_COLS = ['is_active', 'approval_status', 'expires_at', 'price', 'price_amount', 'quantity', 'is_best_price'];
const canRecalcBestPrice = (catalogCols, vpCols) => RECALC_CATALOG_COLS.every((c) => Object.hasOwn(catalogCols, c))
  && RECALC_VP_COLS.every((c) => Object.hasOwn(vpCols, c));

async function ensureSiteOneQuote(knex, strobeRow, catalogCols) {
  const empty = { insertedVendorPricing: null, pricePatchBefore: null, pricePatchAfter: null };
  if (!(await knex.schema.hasTable('vendors')) || !(await knex.schema.hasTable('vendor_pricing'))) return empty;
  const siteone = await knex('vendors').whereRaw("LOWER(name) = 'siteone'").first('id', 'name');
  if (!siteone) return empty;
  if (await knex('vendor_pricing').where({ product_id: strobeRow.id, vendor_id: siteone.id }).first('id')) return empty;

  const vpCols = await knex('vendor_pricing').columnInfo();
  const [madeVp] = await knex('vendor_pricing').insert(pickCols({
    product_id: strobeRow.id, vendor_id: siteone.id, vendor_sku: SITEONE_QUOTE.sku, vendor_product_url: SITEONE_QUOTE.url,
    price: SITEONE_QUOTE.price, price_amount: SITEONE_QUOTE.price, quantity: SITEONE_QUOTE.quantity, unit: SITEONE_QUOTE.unit,
    price_per_oz: SITEONE_QUOTE.pricePerOz, normalized_unit_price: SITEONE_QUOTE.pricePerOz,
    is_active: true, approval_status: 'approved', is_best_price: false, last_checked_at: knex.fn.now(),
  }, vpCols)).returning('*');
  const vpId = madeVp && typeof madeVp === 'object' ? madeVp.id : madeVp;

  const cacheCols = [...PRICE_CACHE_COLS].filter((c) => Object.hasOwn(catalogCols, c));
  const beforeCache = Object.fromEntries(cacheCols.map((c) => [c, strobeRow[c] ?? null]));
  if (canRecalcBestPrice(catalogCols, vpCols)) {
    await require('../../routes/admin-inventory').recalcBestPrice(strobeRow.id, knex);
  } else {
    const otherQuote = await knex('vendor_pricing').where({ product_id: strobeRow.id }).whereNot({ id: vpId }).first('id');
    if (!otherQuote && strobeRow.best_price == null) {
      await knex('vendor_pricing').where({ id: vpId }).update({ is_best_price: true });
      await knex('products_catalog').where({ id: strobeRow.id }).update(withUpdatedAt(knex, catalogCols, pickCols({
        best_price: SITEONE_QUOTE.price, best_vendor: siteone.name, best_vendor_pricing_id: vpId,
        best_price_amount_cached: SITEONE_QUOTE.price, best_price_vendor_id_cached: siteone.id,
        best_price_status: 'current', needs_pricing: false,
      }, catalogCols)));
    }
  }
  const [vpRow, updatedCatalog] = await Promise.all([
    knex('vendor_pricing').where({ id: vpId }).first('*'),
    knex('products_catalog').where({ id: strobeRow.id }).first('*'),
  ]);
  const pricePatchBefore = {};
  const pricePatchAfter = {};
  for (const c of cacheCols) {
    if (!sameValue(updatedCatalog[c], beforeCache[c])) {
      pricePatchBefore[c] = beforeCache[c];
      pricePatchAfter[c] = updatedCatalog[c] ?? null;
    }
  }
  return {
    insertedVendorPricing: { id: vpRow.id, written: stripAuditMeta(vpRow) },
    pricePatchBefore: Object.keys(pricePatchBefore).length ? pricePatchBefore : null,
    pricePatchAfter: Object.keys(pricePatchAfter).length ? pricePatchAfter : null,
  };
}

async function ensureStrobeProCatalog(knex, catalogCols) {
  let row = await findStrobeProRow(knex);
  let inserted = false;
  let [beforeFields, afterFields] = [{}, {}];
  if (!row) {
    const raw = { ...STROBE_PRO_SPEC, post_application_watering: JSON.stringify(STROBE_PRO_WATERING) };
    const [made] = await knex('products_catalog').insert(pickCols(raw, catalogCols)).returning('*');
    row = made && typeof made === 'object' ? made : await knex('products_catalog').where({ id: made }).first('*');
    inserted = true;
  } else {
    ({ row, beforeFields, afterFields } = await reconcileExistingStrobePro(knex, row, catalogCols));
  }
  const quote = await ensureSiteOneQuote(knex, row, catalogCols);
  if (quote.pricePatchBefore && quote.pricePatchAfter && !inserted) {
    Object.assign(beforeFields, quote.pricePatchBefore);
    Object.assign(afterFields, quote.pricePatchAfter);
  }
  const finalRow = await knex('products_catalog').where({ id: row.id }).first('*');
  return {
    productId: finalRow.id, inserted,
    insertedRow: inserted ? stripAuditMeta(finalRow) : null,
    beforeFields: !inserted && Object.keys(beforeFields).length ? beforeFields : null,
    afterFields: !inserted && Object.keys(afterFields).length ? afterFields : null,
    insertedVendorPricing: quote.insertedVendorPricing,
  };
}

function buildAzPropQuarantinePatch(row, catalogCols) {
  const patch = {};
  const has = (col) => Object.hasOwn(catalogCols, col);
  if (has('tech_selectable') && row.tech_selectable !== false) patch.tech_selectable = false;
  if (has('moa_group') && !row.moa_group) patch.moa_group = 'Group 11 + 3';
  if (has('frac_group') && !row.frac_group) patch.frac_group = '3 + 11';
  if (has('mixing_instructions') && !String(row.mixing_instructions || '').includes('0.6 fl oz/acre')) patch.mixing_instructions = AZPROP_QUARANTINE_MIXING;
  if (has('label_source_note') && !String(row.label_source_note || '').includes('0.6 fl oz/acre')) patch.label_source_note = AZPROP_QUARANTINE_NOTE;
  return patch;
}

async function quarantineAzPropRows(knex, catalogCols) {
  const rows = await knex('products_catalog').where({ epa_reg_number: AZPROP_SELECT_EPA }).forUpdate().select('*');
  const updated = [];
  for (const row of rows) {
    const patch = buildAzPropQuarantinePatch(row, catalogCols);
    if (!Object.keys(patch).length) continue;
    await knex('products_catalog').where({ id: row.id }).update(withUpdatedAt(knex, catalogCols, patch));
    updated.push({ id: row.id, name: row.name, fields: Object.keys(patch) });
  }
  return updated;
}

async function unlinkStaleAzPropAliasesFromHeadway(knex) {
  if (!(await knex.schema.hasTable('product_aliases'))) return [];
  const headwayIds = await knex('products_catalog').where({ epa_reg_number: HEADWAY_LIQUID_EPA }).orWhere({ name: NAMES.HEADWAY }).pluck('id');
  if (!headwayIds.length) return [];
  const stale = await knex('product_aliases').whereIn('product_id', headwayIds)
    .where((qb) => qb.whereRaw("LOWER(alias_name) LIKE '%azprop%'").orWhereRaw("LOWER(alias_name) LIKE '%az-prop%'"))
    .forUpdate().select('*');
  if (!stale.length) return [];
  const azpropRow = await knex('products_catalog').where({ epa_reg_number: AZPROP_SELECT_EPA }).first('id');
  const aliasCols = await knex('product_aliases').columnInfo();
  const hasVendorId = Object.hasOwn(aliasCols, 'vendor_id');
  const changes = [];
  for (const alias of stale) {
    let duplicate = null;
    if (azpropRow) {
      const dupQuery = knex('product_aliases').where({ product_id: azpropRow.id }).whereRaw('LOWER(alias_name) = LOWER(?)', [alias.alias_name]);
      if (hasVendorId) dupQuery.whereRaw('vendor_id IS NOT DISTINCT FROM ?', [alias.vendor_id ?? null]);
      duplicate = await dupQuery.first('id');
    }
    if (azpropRow && !duplicate) {
      await knex('product_aliases').where({ id: alias.id }).update(withUpdatedAt(knex, aliasCols, { product_id: azpropRow.id }));
      changes.push({ id: alias.id, alias_name: alias.alias_name, action: 'repointed', from: alias.product_id, to: azpropRow.id });
    } else {
      await knex('product_aliases').where({ id: alias.id }).del();
      changes.push({ id: alias.id, alias_name: alias.alias_name, action: 'deleted', from: alias.product_id });
    }
  }
  return changes;
}

async function fkHasReference(knex, table, col, productId, ownVpSet) {
  if (!(await knex.schema.hasTable(table)) || !(await knex.schema.hasColumn(table, col))) return false;
  if (table === 'vendor_pricing') {
    const rows = await knex(table).where(col, productId).select('id');
    return rows.some((r) => !ownVpSet.has(String(r.id)));
  }
  return Boolean(await knex(table).where(col, productId).first(knex.raw('1')));
}

async function productHasReferences(knex, productId, ownVpIds = []) {
  const ownVpSet = new Set((ownVpIds || []).map(String));
  const fks = await knex.raw(`
    SELECT c.conrelid::regclass::text AS tbl, a.attname AS col FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
    JOIN pg_class p ON p.oid = c.confrelid JOIN pg_namespace n ON n.oid = p.relnamespace
    WHERE c.contype = 'f' AND p.relname = 'products_catalog' AND n.nspname = current_schema()
  `).then((r) => r.rows || []).catch(() => []);
  for (const { tbl, col } of fks) {
    if (await fkHasReference(knex, String(tbl).replace(/^[^.]+\./, '').replace(/"/g, ''), col, productId, ownVpSet)) return true;
  }
  for (const table of REF_TABLES) {
    if (!(await knex.schema.hasTable(table)) || !(await knex.schema.hasColumn(table, 'product_id'))) continue;
    if (await knex(table).where({ product_id: productId }).first(knex.raw('1'))) return true;
  }
  return false;
}

async function restoreReconciledFields(knex, productId, beforeFields, afterFields, catalogCols) {
  const cur = await knex('products_catalog').where({ id: productId }).forUpdate().first('*');
  if (!cur) return;
  const revert = {};
  for (const [col, prevVal] of Object.entries(beforeFields || {})) {
    if (!Object.hasOwn(catalogCols, col) || !sameValue(cur[col], afterFields[col])) continue;
    revert[col] = col === 'post_application_watering' && prevVal != null ? JSON.stringify(prevVal) : prevVal;
  }
  if (Object.keys(revert).length) await knex('products_catalog').where({ id: productId }).update(withUpdatedAt(knex, catalogCols, revert));
}

async function vendorPricingMatchesWritten(knex, vpRecord) {
  if (!vpRecord?.id || !(await knex.schema.hasTable('vendor_pricing'))) return true;
  const vpCur = await knex('vendor_pricing').where({ id: vpRecord.id }).forUpdate().first('*');
  return !vpCur || rowMatchesSnapshot(vpCur, vpRecord.written);
}

async function vendorPricingHasExternalRefs(knex, vpId) {
  if (!vpId) return false;
  const fks = await knex.raw(`
    SELECT c.conrelid::regclass::text AS tbl, a.attname AS col FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
    JOIN pg_class p ON p.oid = c.confrelid JOIN pg_namespace n ON n.oid = p.relnamespace
    WHERE c.contype = 'f' AND p.relname = 'vendor_pricing' AND n.nspname = current_schema()
  `).then((r) => r.rows || []).catch(() => []);
  for (const { tbl, col } of fks) {
    const table = String(tbl).replace(/^[^.]+\./, '').replace(/"/g, '');
    if (table === 'products_catalog' && col === 'best_vendor_pricing_id') continue;
    if (await knex.schema.hasTable(table) && await knex.schema.hasColumn(table, col)) {
      if (await knex(table).where(col, vpId).first(knex.raw('1'))) return true;
    }
  }
  return false;
}

async function deleteUnchangedVendorPricing(knex, vpRecord) {
  if (!vpRecord?.id || !(await knex.schema.hasTable('vendor_pricing'))) return false;
  const cur = await knex('vendor_pricing').where({ id: vpRecord.id }).forUpdate().first('*');
  if (!cur || !rowMatchesSnapshot(cur, vpRecord.written)) return false;
  if (await vendorPricingHasExternalRefs(knex, vpRecord.id)) return false;
  await knex('vendor_pricing').where({ id: vpRecord.id }).del();
  return true;
}

async function revertInsertedStrobePro(knex, strobe, catalogCols, vpMatches) {
  const ownVpIds = strobe.insertedVendorPricing?.id ? [strobe.insertedVendorPricing.id] : [];
  if (await productHasReferences(knex, strobe.productId, ownVpIds)) return;
  const cur = await knex('products_catalog').where({ id: strobe.productId }).forUpdate().first('*');
  if (!cur || !rowMatchesSnapshot(cur, strobe.insertedRow) || !vpMatches) return;
  if (await vendorPricingHasExternalRefs(knex, strobe.insertedVendorPricing?.id)) return;
  if (Object.hasOwn(catalogCols, 'best_vendor_pricing_id') && cur.best_vendor_pricing_id) {
    await knex('products_catalog').where({ id: strobe.productId }).update({ best_vendor_pricing_id: null });
  }
  await deleteUnchangedVendorPricing(knex, strobe.insertedVendorPricing);
  await knex('products_catalog').where({ id: strobe.productId }).del();
}

async function recalcIfEligibleQuoteRemains(knex, productId, catalogCols) {
  if (!(await knex.schema.hasTable('vendor_pricing'))) return;
  const vpCols = await knex('vendor_pricing').columnInfo();
  if (!canRecalcBestPrice(catalogCols, vpCols)) return;
  const { eligibleVendorPricing } = require('../../services/vendor-pricing-eligibility');
  const remaining = await eligibleVendorPricing(knex('vendor_pricing').where({ product_id: productId })).first('id');
  if (remaining) await require('../../routes/admin-inventory').recalcBestPrice(productId, knex);
}

async function dropMigrationVendorQuote(knex, strobe, curBefore, catalogCols, vpMatches, priceUntouched) {
  const vpId = strobe.insertedVendorPricing && strobe.insertedVendorPricing.id;
  if (!vpId || !vpMatches) return false;
  const linkedHere = String(curBefore.best_vendor_pricing_id || '') === String(vpId);
  if (linkedHere && !priceUntouched) return false;
  if (await vendorPricingHasExternalRefs(knex, vpId)) return false;
  if (linkedHere && Object.hasOwn(catalogCols, 'best_vendor_pricing_id')) {
    await knex('products_catalog').where({ id: strobe.productId }).update({ best_vendor_pricing_id: null });
  }
  return deleteUnchangedVendorPricing(knex, strobe.insertedVendorPricing);
}

async function revertReconciledStrobePro(knex, strobe, catalogCols, vpMatches) {
  const curBefore = await knex('products_catalog').where({ id: strobe.productId }).forUpdate().first('*');
  if (!curBefore) return;
  const priceUntouched = !strobe.afterFields || Object.entries(strobe.afterFields)
    .filter(([col]) => PRICE_CACHE_COLS.has(col))
    .every(([col, val]) => sameValue(curBefore[col], val));
  const deletedVp = await dropMigrationVendorQuote(knex, strobe, curBefore, catalogCols, vpMatches, priceUntouched);
  if (strobe.beforeFields && strobe.afterFields) {
    const filteredBefore = Object.fromEntries(Object.entries(strobe.beforeFields).filter(([col]) => deletedVp || !PRICE_CACHE_COLS.has(col)));
    await restoreReconciledFields(knex, strobe.productId, filteredBefore, strobe.afterFields, catalogCols);
  }
  if (deletedVp && priceUntouched) await recalcIfEligibleQuoteRemains(knex, strobe.productId, catalogCols);
}

async function revertStrobeProLog(knex, log, catalogCols) {
  const strobe = parseJson(log.after_snapshot).strobePro;
  if (strobe?.productId) {
    const vpMatches = await vendorPricingMatchesWritten(knex, strobe.insertedVendorPricing);
    if (strobe.inserted) await revertInsertedStrobePro(knex, strobe, catalogCols, vpMatches);
    else await revertReconciledStrobePro(knex, strobe, catalogCols, vpMatches);
  }
  // One-way safety quarantine: NEVER re-enable AzProp Select or re-link AzProp aliases onto Headway.
  await knex('lawn_protocol_audit_log').where({ id: log.id }).del();
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('products_catalog'))) return;
  const catalogCols = await knex('products_catalog').columnInfo();
  const strobePro = await ensureStrobeProCatalog(knex, catalogCols);
  const azpropQuarantined = await quarantineAzPropRows(knex, catalogCols);
  const repointedAliases = await unlinkStaleAzPropAliasesFromHeadway(knex);
  const changed = Boolean(strobePro.inserted || strobePro.afterFields || strobePro.insertedVendorPricing || azpropQuarantined.length || repointedAliases.length);
  if (changed && await knex.schema.hasTable('lawn_protocol_audit_log')) {
    await knex('lawn_protocol_audit_log').insert({
      lawn_protocol_id: null, actor_name: ACTOR, entity_type: 'catalog', entity_id: crypto.randomUUID(),
      action: ACTION, changed_fields: JSON.stringify(['strobe_pro_generic', 'azprop_quarantine', 'azprop_aliases']),
      before_snapshot: JSON.stringify({ strobePro: { productId: strobePro.productId, inserted: strobePro.inserted, ...(strobePro.beforeFields ? { fields: strobePro.beforeFields } : {}) } }),
      after_snapshot: JSON.stringify({ strobePro, azpropQuarantined, repointedAliases }),
      metadata: JSON.stringify({ migration: MIGRATION }),
    });
  }
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('products_catalog')) || !(await knex.schema.hasTable('lawn_protocol_audit_log'))) return;
  const catalogCols = await knex('products_catalog').columnInfo();
  const logs = await knex('lawn_protocol_audit_log').where({ action: ACTION }).select('id', 'before_snapshot', 'after_snapshot');
  for (const log of logs) await revertStrobeProLog(knex, log, catalogCols);
};

Object.assign(exports, {
  MIGRATION, ACTION, NAMES, SITEONE_QUOTE, STROBE_PRO_WATERING, STROBE_PRO_SAFETY_FIELDS,
  STROBE_PRO_SPEC, AZPROP_QUARANTINE_MIXING, AZPROP_QUARANTINE_NOTE,
});
