// The tax equipment register: what a change to one item does to its other figures.
const { dateOnlyString } = require('../utils/date-only');
const { validCalendarDate } = require('../utils/datetime-et');

const refuse = (message, status = 400) => Object.assign(new Error(message), { status });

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

// The columns that follow the cost and the method, as adding the item would have set them.
// Depreciation already on the item stays, unless a Section 179 election put it there.
function followingColumns(current, next) {
  const cost = parseFloat(next.purchase_cost);
  const elected = next.depreciation_method === 'section_179';
  const kept = current.section_179_elected ? 0 : parseFloat(current.accumulated_depreciation || 0);
  const depreciated = elected ? cost : Math.min(kept, cost);
  return {
    section_179_elected: elected,
    section_179_amount: elected ? cost : null,
    accumulated_depreciation: depreciated,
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

// purchaseDate: what was typed, undefined when the date is not being changed.
async function updateTaxEquipment(conn, id, update, purchaseDate) {
  assertTyped(update, purchaseDate);
  return conn.transaction(async (trx) => {
    const current = await trx('equipment_register').where({ id }).forUpdate().first();
    if (!current) throw refuse('Equipment not found', 404);
    const row = { ...update, ...dayColumns(current, purchaseDate) };
    const next = { ...current, ...row };
    if (moneyChanged(current, next)) Object.assign(row, followingColumns(current, next));
    if (row.section_179_elected) {
      await assertSection179Room(trx, { purchaseDate: dateOnlyString(next.purchase_date), purchaseCost: next.purchase_cost, exceptId: id });
    }
    await trx('equipment_register').where({ id }).update(row);
  });
}

module.exports = { assertSection179Room, updateTaxEquipment };
