/**
 * Shared configured loaded labor rate reader.
 *
 * Resolves the company's configured loaded labor rate ($/hr) from the database
 * instead of hardcoding $35/hr across services, tools, and admin routes:
 *   - company_financials.loaded_labor_rate (effective-date aware when onDate is supplied)
 *   - pricing_config key 'global_labor_rate' ({ value })
 *   - synced pricing-engine/constants GLOBAL.LABOR_RATE
 *   - safe fallback DEFAULT_LABOR_RATE (35) when DB/config is empty or unreadable
 *
 * Never throws; any DB error or missing table falls through to the next source.
 */

const DEFAULT_LABOR_RATE = 35;

function toDateString(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'string') {
    const match = /^(\d{4}-\d{2}-\d{2})/.exec(value.trim());
    return match ? match[1] : null;
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return [
      value.getFullYear(),
      String(value.getMonth() + 1).padStart(2, '0'),
      String(value.getDate()).padStart(2, '0'),
    ].join('-');
  }
  return null;
}

function positiveRate(value) {
  if (value == null || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseJsonValue(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return null;
}

async function readCompanyFinancialsLaborRate(db, onDate) {
  if (!db) return null;
  try {
    const dateStr = toDateString(onDate);
    const order = (dir) => [
      { column: 'effective_date', order: dir },
      { column: 'created_at', order: 'desc', nulls: 'last' },
      { column: 'id', order: 'desc' },
    ];
    let row = null;
    if (dateStr) {
      row = await db('company_financials')
        .where('effective_date', '<=', dateStr)
        .orderBy(order('desc'))
        .first();
      if (!row) {
        row = await db('company_financials')
          .orderBy(order('asc'))
          .first();
      }
    } else {
      row = await db('company_financials')
        .orderBy(order('desc'))
        .first();
    }
    return positiveRate(row?.loaded_labor_rate);
  } catch {
    return null;
  }
}

async function readPricingConfigLaborRate(db) {
  if (!db) return null;
  try {
    const row = await db('pricing_config')
      .where({ config_key: 'global_labor_rate' })
      .first('data');
    const parsed = parseJsonValue(row?.data);
    return positiveRate(parsed?.value);
  } catch {
    return null;
  }
}

function readSyncedPricingLaborRate() {
  try {
    const { GLOBAL } = require('./pricing-engine/constants');
    return positiveRate(GLOBAL?.LABOR_RATE);
  } catch {
    return null;
  }
}

/**
 * Resolve the configured loaded labor rate ($/hr).
 *
 * @param {object|null} db - Knex handle (optional; uses app db singleton if omitted)
 * @param {object} [opts]
 * @param {string|Date|null} [opts.onDate] - Effective date for company_financials lookup
 * @param {boolean} [opts.preferPricingConfig=false] - Check pricing_config global_labor_rate before company_financials
 * @param {number} [opts.fallback=DEFAULT_LABOR_RATE] - Fallback when no configured rate exists
 * @returns {Promise<number>}
 */
async function resolveConfiguredLaborRate(db, {
  onDate = null,
  preferPricingConfig = false,
  fallback = DEFAULT_LABOR_RATE,
} = {}) {
  const conn = db || (() => {
    try { return require('../models/db'); } catch { return null; }
  })();

  if (preferPricingConfig) {
    const fromConfig = await readPricingConfigLaborRate(conn);
    if (fromConfig != null) return fromConfig;
    const fromFinancials = await readCompanyFinancialsLaborRate(conn, onDate);
    if (fromFinancials != null) return fromFinancials;
  } else {
    const fromFinancials = await readCompanyFinancialsLaborRate(conn, onDate);
    if (fromFinancials != null) return fromFinancials;
    const fromConfig = await readPricingConfigLaborRate(conn);
    if (fromConfig != null) return fromConfig;
  }

  return readSyncedPricingLaborRate() ?? fallback;
}

module.exports = {
  DEFAULT_LABOR_RATE,
  resolveConfiguredLaborRate,
  readCompanyFinancialsLaborRate,
  readPricingConfigLaborRate,
  readSyncedPricingLaborRate,
};
