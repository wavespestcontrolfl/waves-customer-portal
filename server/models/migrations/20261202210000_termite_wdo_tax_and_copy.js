/**
 * Termite & WDO FL Rule 12A-1.009 taxability, bond discount rules, and trenching copy cleanup.
 */
const MIGRATION_TAG = 'migration:20261202210000';
const UP_REASON_TAX = 'FL Rule 12A-1.009: commercial WDO/termite inspections taxable, residential exempt';
const UP_REASON_SERVICE = 'Link services.wdo_inspection.tax_service_key to wdo_inspection';
const UP_REASON_TRENCH = 'Replace stale repair-and-retreat wording with retreatment-only in onetime_trenching';
const BOND_RULE_NOTE = 'Warranty rider: excluded from percentage discounts and tier count on new quotes (migration 20261202210000).';
const BOND_KEYS = ['termite_bond_1yr', 'termite_bond_5yr', 'termite_bond_10yr'];
const INSPECTION_KEYS = ['wdo_inspection', 'termite_inspection'];

const NEW_TAXABILITY = {
  wdo_inspection: {
    is_taxable: true,
    residential_taxable: false,
    fl_statute_ref: 'FL §212.05(1)(i)1 / Rule 12A-1.009',
    notes: 'Nonresidential/commercial WDO inspections are taxable in FL; residential inspections remain FL tax-exempt.',
  },
  termite_inspection: {
    is_taxable: true,
    residential_taxable: false,
    fl_statute_ref: 'FL §212.05(1)(i)1 / Rule 12A-1.009',
    notes: 'Nonresidential/commercial termite inspections are taxable in FL; residential inspections remain FL tax-exempt.',
  },
};

const parseJson = (raw) => {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return null;
  try { return JSON.parse(raw); } catch { return null; }
};

async function insertAudit(knex, configKey, oldValue, newValue, reason) {
  if (!(await knex.schema.hasTable('pricing_config_audit'))) return;
  await knex('pricing_config_audit').insert({
    config_key: configKey,
    old_value: oldValue == null ? null : JSON.stringify(oldValue),
    new_value: newValue == null ? null : JSON.stringify(newValue),
    changed_by: MIGRATION_TAG,
    reason,
  });
}

async function latestAuditPrev(knex, configKey, reason) {
  const row = await knex('pricing_config_audit')
    .where({ config_key: configKey, changed_by: MIGRATION_TAG, reason })
    .orderBy('id', 'desc')
    .first();
  return parseJson(row?.old_value);
}

async function updateInspectionTaxability(knex) {
  if (!(await knex.schema.hasTable('service_taxability'))) return;
  const hasResCol = await knex.schema.hasColumn('service_taxability', 'residential_taxable');
  for (const key of INSPECTION_KEYS) {
    const row = await knex('service_taxability').where({ service_key: key }).first();
    if (!row) continue;
    const target = NEW_TAXABILITY[key];
    const same = row.is_taxable === target.is_taxable
      && (!hasResCol || row.residential_taxable === target.residential_taxable)
      && row.fl_statute_ref === target.fl_statute_ref
      && row.notes === target.notes;
    if (same) continue;
    await insertAudit(knex, `service_taxability.${key}`, {
      is_taxable: row.is_taxable,
      ...(hasResCol ? { residential_taxable: row.residential_taxable } : {}),
      fl_statute_ref: row.fl_statute_ref,
      notes: row.notes,
    }, target, UP_REASON_TAX);
    const patch = { ...target, updated_at: knex.fn.now() };
    if (!hasResCol) delete patch.residential_taxable;
    await knex('service_taxability').where({ service_key: key }).update(patch);
  }
}

async function updateTrenchingWarningsCopy(knex) {
  if (!(await knex.schema.hasTable('pricing_config'))) return;
  const row = await knex('pricing_config').where({ config_key: 'onetime_trenching' }).first();
  const data = parseJson(row?.data);
  if (!data?.products) return;
  const nextData = JSON.parse(JSON.stringify(data));
  let anyChanged = false;
  for (const prodKey of ['bifen_it', 'talstar_p']) {
    const warnings = nextData.products[prodKey]?.warnings;
    if (!Array.isArray(warnings)) continue;
    nextData.products[prodKey].warnings = warnings.map((w) => {
      if (typeof w !== 'string' || !/repair-and-retreat/i.test(w)) return w;
      anyChanged = true;
      return w.replace(/repair-and-retreat/gi, 'retreatment-only');
    });
  }
  if (!anyChanged) return;
  await insertAudit(knex, 'onetime_trenching', data, nextData, UP_REASON_TRENCH);
  await knex('pricing_config').where({ config_key: 'onetime_trenching' }).update({
    data: JSON.stringify(nextData),
    updated_at: knex.fn.now(),
  });
}

exports.MIGRATION_TAG = MIGRATION_TAG;
exports.BOND_RULE_NOTE = BOND_RULE_NOTE;

exports.up = async function up(knex) {
  await updateInspectionTaxability(knex);

  if (await knex.schema.hasTable('services') && await knex.schema.hasColumn('services', 'tax_service_key')) {
    const svc = await knex('services').where({ service_key: 'wdo_inspection' }).first('id', 'service_key', 'tax_service_key');
    if (svc && !svc.tax_service_key) {
      await insertAudit(knex, 'services.wdo_inspection.tax_service_key', { tax_service_key: svc.tax_service_key }, { tax_service_key: 'wdo_inspection' }, UP_REASON_SERVICE);
      await knex('services').where({ service_key: 'wdo_inspection' }).update({ tax_service_key: 'wdo_inspection', updated_at: knex.fn.now() });
    }
  }

  if (await knex.schema.hasTable('service_discount_rules')) {
    for (const key of BOND_KEYS) {
      if (await knex('service_discount_rules').where({ service_key: key }).first('service_key')) continue;
      await knex('service_discount_rules').insert({
        service_key: key,
        tier_qualifier: false,
        max_discount_pct: null,
        flat_credit: null,
        flat_credit_min_tier: null,
        exclude_from_pct_discount: true,
        notes: BOND_RULE_NOTE,
        updated_at: knex.fn.now(),
      }).onConflict('service_key').ignore();
    }
  }

  await updateTrenchingWarningsCopy(knex);
};

async function restoreTrenchingWarningsCopy(knex) {
  if (!(await knex.schema.hasTable('pricing_config'))) return;
  const audit = await knex('pricing_config_audit')
    .where({ config_key: 'onetime_trenching', changed_by: MIGRATION_TAG, reason: UP_REASON_TRENCH })
    .orderBy('id', 'desc')
    .first();
  const prev = parseJson(audit?.old_value);
  const migrated = parseJson(audit?.new_value);
  if (!prev?.products || !migrated?.products) return;
  const row = await knex('pricing_config').where({ config_key: 'onetime_trenching' }).first();
  const current = parseJson(row?.data);
  if (!current?.products) return;
  const nextData = JSON.parse(JSON.stringify(current));
  let anyRestored = false;
  for (const prodKey of ['bifen_it', 'talstar_p']) {
    const curW = current.products[prodKey]?.warnings;
    const migW = migrated.products[prodKey]?.warnings;
    const oldW = prev.products[prodKey]?.warnings;
    if (!Array.isArray(curW) || !Array.isArray(migW) || !Array.isArray(oldW)) continue;
    if (curW.length === migW.length && curW.every((w, idx) => w === migW[idx])) {
      nextData.products[prodKey].warnings = [...oldW];
      anyRestored = true;
    }
  }
  if (!anyRestored) return;
  await knex('pricing_config').where({ config_key: 'onetime_trenching' }).update({
    data: JSON.stringify(nextData),
    updated_at: knex.fn.now(),
  });
}

exports.down = async function down(knex) {
  if (await knex.schema.hasTable('service_discount_rules')) {
    await knex('service_discount_rules')
      .whereIn('service_key', BOND_KEYS)
      .where({ notes: BOND_RULE_NOTE, exclude_from_pct_discount: true })
      .del();
  }
  if (!(await knex.schema.hasTable('pricing_config_audit'))) return;

  if (await knex.schema.hasTable('service_taxability')) {
    const hasResCol = await knex.schema.hasColumn('service_taxability', 'residential_taxable');
    for (const key of INSPECTION_KEYS) {
      const prev = await latestAuditPrev(knex, `service_taxability.${key}`, UP_REASON_TAX);
      if (!prev) continue;
      const patch = { is_taxable: prev.is_taxable, fl_statute_ref: prev.fl_statute_ref, notes: prev.notes, updated_at: knex.fn.now() };
      if (hasResCol && Object.prototype.hasOwnProperty.call(prev, 'residential_taxable')) patch.residential_taxable = prev.residential_taxable;
      await knex('service_taxability').where({ service_key: key }).update(patch);
    }
  }

  if (await knex.schema.hasTable('services') && await knex.schema.hasColumn('services', 'tax_service_key')) {
    const prev = await latestAuditPrev(knex, 'services.wdo_inspection.tax_service_key', UP_REASON_SERVICE);
    if (prev) await knex('services').where({ service_key: 'wdo_inspection' }).update({ tax_service_key: prev.tax_service_key ?? null, updated_at: knex.fn.now() });
  }

  await restoreTrenchingWarningsCopy(knex);
};
