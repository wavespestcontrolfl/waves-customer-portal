// The tax equipment register: what a change to one item does to its other figures.
const { dateOnlyString } = require('../utils/date-only');
const { validCalendarDate, etDateString } = require('../utils/datetime-et');
const { annotateMidQuarter, prorateAssetDepreciation } = require('./pnl-report');

const refuse = (message, status = 400) => Object.assign(new Error(message), { status });

const VALID_DEPRECIATION_METHODS = ['MACRS', 'SL', 'section_179', 'bonus_100'];
const VALID_DEPRECIATION_CONVENTIONS = ['half_year', 'mid_quarter'];

// Refuses a method, convention or yes/no answer that is not one of ours, then gives the business use as a number
// (undefined when it was not sent). Strict: "50junk" is refused, and the text "false" is not a yes.
function checkedBusinessUse(fields) {
  const { depreciationMethod: method, depreciationConvention: convention, businessUsePct } = fields;
  if (method && !VALID_DEPRECIATION_METHODS.includes(method)) {
    throw refuse(`Invalid depreciation method. Must be one of: ${VALID_DEPRECIATION_METHODS.join(', ')}`, 400);
  }
  if (convention !== undefined && !VALID_DEPRECIATION_CONVENTIONS.includes(convention)) {
    throw refuse(`Invalid depreciation convention. Must be one of: ${VALID_DEPRECIATION_CONVENTIONS.join(', ')}`, 400);
  }
  for (const name of ['luxuryAutoExempt', 'businessUseConfirmed']) {
    if (fields[name] !== undefined && typeof fields[name] !== 'boolean') throw refuse(`${name} must be a boolean`, 400);
  }
  if (businessUsePct === undefined) return undefined;
  const percent = Number(businessUsePct);
  if (!(percent >= 0 && percent <= 100)) throw refuse('businessUsePct must be a number between 0 and 100', 400);
  return percent;
}

// IRS Section 179 annual election limits. Update each tax year.
const SECTION_179_LIMITS = { 2024: 1160000, 2025: 1220000, 2026: 1250000 };

// Refuses an election that takes its year over the IRS limit. exceptId leaves the item being edited out of the sum.
async function assertSection179Room(conn, { purchaseDate, purchaseCost, exceptId = null }) {
  const year = String(purchaseDate).slice(0, 4);
  const limit = SECTION_179_LIMITS[year];
  if (!limit) return;
  const elected = await conn('equipment_register')
    .where('section_179_elected', true)
    .whereRaw('EXTRACT(YEAR FROM purchase_date) = ?', [year])
    .modify((q) => { if (exceptId) q.whereNot('id', exceptId); })
    .sum('section_179_amount as total').first();
  const total = parseFloat(elected?.total || 0);
  if (total + parseFloat(purchaseCost) > limit) {
    throw refuse(`Section 179 election would exceed ${year} IRS limit ($${limit.toLocaleString()}). Already elected: $${total.toLocaleString()}. Consider MACRS or 100% bonus depreciation instead.`);
  }
}

// What Edit equipment may type: a name, a real day and a real cost.
function assertTyped(update, purchaseDate) {
  if (update.name !== undefined && !String(update.name || '').trim()) throw refuse('Enter a name');
  if (purchaseDate !== undefined && !validCalendarDate(purchaseDate)) throw refuse('Enter the purchase date');
  if (update.purchase_cost !== undefined && !(String(update.purchase_cost ?? '').trim() && Number(update.purchase_cost) >= 0)) throw refuse('Enter the purchase cost');
}

// How much of the cost is written off in the first year under Section 179. Part of it can be, with the rest under MACRS.
function electedAmount(item) {
  if (!item.section_179_elected && item.depreciation_method !== 'section_179') return 0;
  return parseFloat(item.section_179_amount ?? item.purchase_cost) || 0;
}

// The part of the cost to write off in the first year, as typed (0 takes it away). The rest stays on the MACRS schedule,
// so the item must be on it, and only the business share of the cost can be written off.
function checkedElection(next, typed) {
  const amount = typeof typed === 'number' ? typed : NaN;
  const most = (parseFloat(next.purchase_cost) * parseFloat(next.business_use_pct ?? 100)) / 100;
  if (next.depreciation_method !== 'MACRS') throw refuse('Set the method to MACRS to write off part of the cost');
  if (!(amount >= 0 && amount <= most)) throw refuse(`Enter a first-year write-off from $0 to $${most.toLocaleString()}`);
  return Math.round(amount * 100) / 100;
}

// The columns that follow the cost and the method. A new method sets them as adding the item would. With the same
// method, a full election follows the cost and a partial one keeps its amount. An amount typed for the first year
// replaces both. Other depreciation on the item stays.
function followingColumns(current, next, typed) {
  const cost = parseFloat(next.purchase_cost);
  const before = electedAmount(current);
  const whole = next.depreciation_method === current.depreciation_method
    ? before > 0 && before >= parseFloat(current.purchase_cost)
    : next.depreciation_method === 'section_179';
  const partial = next.depreciation_method === current.depreciation_method ? Math.min(before, cost) : 0;
  const kept = whole ? cost : partial;
  const elected = typed === undefined ? kept : checkedElection(next, typed);
  const other = Math.max(0, parseFloat(current.accumulated_depreciation || 0) - before);
  const depreciated = Math.min(other + elected, cost);
  return {
    section_179_elected: elected > 0,
    section_179_amount: elected > 0 ? elected : null,
    accumulated_depreciation: Math.round(depreciated * 100) / 100,
    current_book_value: Math.round((cost - depreciated) * 100) / 100,
  };
}

// The date columns a new purchase day sets. The in-service day follows only while the two were the same.
function dayColumns(current, purchaseDay) {
  if (!purchaseDay) return {};
  const together = dateOnlyString(current.placed_in_service_date) === dateOnlyString(current.purchase_date);
  return { purchase_date: purchaseDay, ...(together ? { placed_in_service_date: purchaseDay } : {}) };
}

// Whether the cost, the day or the method is really different: sending the same ones back changes no figure.
function moneyChanged(current, next) {
  return Number(next.purchase_cost) !== Number(current.purchase_cost)
    || dateOnlyString(next.purchase_date) !== dateOnlyString(current.purchase_date)
    || next.depreciation_method !== current.depreciation_method;
}

// purchaseDate and section179Amount: what was typed, undefined when it is not being changed.
async function updateTaxEquipment(conn, id, update, { purchaseDate, section179Amount }) {
  assertTyped(update, purchaseDate);
  return conn.transaction(async (trx) => {
    const current = await trx('equipment_register').where({ id }).forUpdate().first();
    if (!current) throw refuse('Equipment not found', 404);
    const row = { ...update, ...dayColumns(current, purchaseDate) };
    const next = { ...current, ...row };
    if (section179Amount !== undefined || moneyChanged(current, next)) {
      Object.assign(row, followingColumns(current, next, section179Amount));
    }
    if (row.section_179_elected) {
      await assertSection179Room(trx, { purchaseDate: dateOnlyString(next.purchase_date), purchaseCost: row.section_179_amount, exceptId: id });
    }
    await trx('equipment_register').where({ id }).update(row);
  });
}

// The register with what is written off by a day, from the profit and loss report's own depreciation. The saved
// columns hold only what was typed or elected, so a van on a yearly schedule read $0. A larger saved amount stays.
// Pass every item, sold ones too: the report's mid-quarter check looks at the whole year. An archived item that was
// not sold is in no report, so it keeps its saved figures and stays out of that check.
const inReport = (asset) => asset.active || asset.disposed || asset.disposal_date;
function withWrittenOff(assets, through = etDateString()) {
  const reported = annotateMidQuarter(assets.filter(inReport)); // same order
  let position = 0;
  return assets.map((row) => {
    if (!inReport(row)) return row;
    const asset = reported[position];
    position += 1;
    const cost = parseFloat(asset.purchase_cost || 0);
    const start = asset.placed_in_service_date || asset.purchase_date;
    const saved = parseFloat(asset.accumulated_depreciation || 0);
    const writtenOff = Math.min(cost, Math.max(saved, prorateAssetDepreciation(asset, start, through)));
    return {
      ...asset,
      accumulated_depreciation: Math.round(writtenOff * 100) / 100,
      current_book_value: Math.round((cost - writtenOff) * 100) / 100,
    };
  });
}

// What we own now, with what is written off through today, and the totals every screen shows.
async function activeEquipment(conn) {
  const items = withWrittenOff(await conn('equipment_register')).filter((asset) => asset.active);
  const total = (column) => Math.round(items.reduce((sum, asset) => sum + parseFloat(asset[column] || 0), 0) * 100) / 100;
  return {
    items,
    totalCost: total('purchase_cost'),
    bookValue: total('current_book_value'),
    writtenOff: total('accumulated_depreciation'),
    fullyWrittenOff: items.filter((asset) => asset.current_book_value <= 0).length,
  };
}

module.exports = { withWrittenOff, activeEquipment, checkedBusinessUse, assertSection179Room, updateTaxEquipment };
