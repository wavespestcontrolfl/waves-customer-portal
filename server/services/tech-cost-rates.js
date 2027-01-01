/**
 * Technician and vehicle cost rates (L11a, GATE_TECH_COST_RATES).
 *
 * Owner 2026-10-26: "we need real actual calculation, this ($35) was a number I
 * just thought." A cost card states what one technician and one vehicle cost the
 * company; this module turns a card into the two numbers job costing needs:
 * labor cost per worked hour, and vehicle cost (fixed per worked hour plus per
 * mile). It reads the cards and a technician's pay rate; it writes nothing.
 *
 * W-2 card, per year:
 *   paid hours   = paid_hours_per_week x 52
 *   wages        = the card's hourly_wage x paid hours (a card made before cards kept a
 *                  wage reads technicians.pay_rate as it stood in the pay week of the date
 *                  asked for: payroll-rate-steps.js keeps what a pay rate step replaced)
 *   health money = health_money_monthly x 12
 *   employer Social Security + Medicare = 7.65% of (wages + health money)
 *   FUTA and Florida reemployment tax = their rates on the first $7,000 of wages
 *                  only (payroll-calc.js RATES, never a second copy)
 *   workers' comp and retirement = their % of (wages + health money)
 *   worked hours = paid hours - paid_days_off_per_year x paid_hours_per_day
 *   labor per worked hour = total / worked hours (also shown per paid hour)
 * Imputed card: labor per worked hour = imputed_hourly_rate.
 *
 * Vehicle card: fixed per year = loss of value + insurance + loan interest +
 * other fixed. Fixed per worked hour = fixed per year / the worked hours of ALL
 * the technicians whose cards in effect name that vehicle (two drivers share one
 * year of fixed cost; a technician's worked hours use the same formula for both
 * kinds of card). Per mile = fuel + upkeep.
 *
 * Rounding, stated once: every dollar line is rounded half up to the cent per
 * year; every per-hour figure is rounded half up to the cent from the yearly
 * cents; job costing uses those cent-rounded rates. A per-mile rate keeps four
 * decimals (the card stores four). The lines of a breakdown are each rounded on
 * their own, so per-hour lines can differ from their total by a cent.
 *
 * A card is in effect on a date when it has the greatest effective_date <= that
 * date (tie: newest created_at, then id). Before the first card there is NO
 * card: callers fall back to company_financials, never to the oldest card.
 */
const { RATES } = require('./payroll-calc');
const { payRateBook, payRatesOn } = require('./payroll-rate-steps');
const { payrollUnits } = require('../utils/payroll-units');

const WEEKS_PER_YEAR = 52;
const MONTHS_PER_YEAR = 12;

const cents = (value) => Number(payrollUnits(value == null ? 0 : value));
const hundredths = (value) => Number(payrollUnits(value == null ? 0 : value));
const tenThousandths = (value) => Math.round((Number(value) || 0) * 10000);
// Half-up integer division for non-negative integers.
const divRound = (numerator, denominator) => Math.floor((numerator * 2 + denominator) / (denominator * 2));
// pct is a percent in hundredths of a percent (2.00% -> 200), base is cents.
const pctOf = (baseCents, pctHundredths) => Math.floor((baseCents * pctHundredths + 5000) / 10000);
const bpOf = (baseCents, bp) => Math.floor((baseCents * bp + 5000) / 10000);

function dateString(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'string') {
    const m = /^(\d{4}-\d{2}-\d{2})/.exec(value.trim());
    return m ? m[1] : null;
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    // node-postgres reads a DATE as local midnight: read it with local getters.
    return [value.getFullYear(), String(value.getMonth() + 1).padStart(2, '0'), String(value.getDate()).padStart(2, '0')].join('-');
  }
  return null;
}

// Hours a technician works in a year, in hundredths of an hour. Both card kinds.
function yearHours(card) {
  const paid = hundredths(card.paid_hours_per_week) * WEEKS_PER_YEAR;
  const off = Math.round((hundredths(card.paid_days_off_per_year) * hundredths(card.paid_hours_per_day)) / 100);
  return { paidH: paid, workedH: paid - off };
}

function line(key, label, perYearCents, paidH, workedH) {
  return {
    key,
    label,
    perYearCents,
    perPaidHourCents: paidH > 0 ? divRound(perYearCents * 100, paidH) : 0,
    perWorkedHourCents: workedH > 0 ? divRound(perYearCents * 100, workedH) : 0,
  };
}

/**
 * Labor rate for one technician card. Returns { ok: true, ... } or
 * { ok: false, reason }. A W-2 card uses its own hourly_wage; `payRate`
 * (technicians.pay_rate) is read only for a card that has none.
 */
function computeTechnicianRate(card, payRate) {
  if (!card) return { ok: false, reason: 'no_card' };
  const { paidH, workedH } = yearHours(card);
  if (workedH <= 0) return { ok: false, reason: 'no_worked_hours' };
  const base = {
    kind: card.kind,
    paidHoursPerYear: paidH / 100,
    workedHoursPerYear: workedH / 100,
    workedHoursPerYearHundredths: workedH,
  };

  if (card.kind === 'imputed') {
    const rateCents = cents(card.imputed_hourly_rate);
    if (!(rateCents > 0)) return { ok: false, reason: 'no_imputed_rate' };
    const perYear = divRound(rateCents * workedH, 100);
    return {
      ok: true,
      ...base,
      laborPerWorkedHourCents: rateCents,
      laborPerPaidHourCents: divRound(perYear * 100, paidH),
      totalPerYearCents: perYear,
      lines: [line('stated_rate', 'Stated hourly rate x worked hours', perYear, paidH, workedH)],
    };
  }

  const cardWage = Number(card.hourly_wage) > 0 ? card.hourly_wage : null;
  const payRateCents = cents(cardWage != null ? cardWage : payRate);
  if (!(payRateCents > 0)) return { ok: false, reason: 'no_pay_rate' };
  base.hourlyWageCents = payRateCents;
  base.wageSource = cardWage != null ? 'card' : 'technician';
  const wages = divRound(payRateCents * paidH, 100);
  const health = cents(card.health_money_monthly) * MONTHS_PER_YEAR;
  const taxableBase = wages + health;
  const socialAndMedicare = bpOf(taxableBase, RATES.socialSecurityBp + RATES.medicareBp);
  const cappedWages = Math.min(wages, RATES.futaAndStateWageBaseCents);
  const futa = bpOf(cappedWages, RATES.futaBp);
  const reemployment = bpOf(cappedWages, RATES.floridaNewEmployerBp);
  const workersComp = pctOf(taxableBase, hundredths(card.workers_comp_pct));
  const retirement = pctOf(taxableBase, hundredths(card.retirement_pct));
  const total = wages + health + socialAndMedicare + futa + reemployment + workersComp + retirement;
  return {
    ok: true,
    ...base,
    laborPerWorkedHourCents: divRound(total * 100, workedH),
    laborPerPaidHourCents: divRound(total * 100, paidH),
    totalPerYearCents: total,
    lines: [
      line('wages', 'Wages', wages, paidH, workedH),
      line('health', 'Health money', health, paidH, workedH),
      line('social_medicare', 'Employer Social Security and Medicare', socialAndMedicare, paidH, workedH),
      line('futa', 'Federal unemployment tax (first $7,000)', futa, paidH, workedH),
      line('reemployment', 'Florida reemployment tax (first $7,000)', reemployment, paidH, workedH),
      line('workers_comp', 'Workers\' comp', workersComp, paidH, workedH),
      line('retirement', 'Retirement match', retirement, paidH, workedH),
    ],
  };
}

/**
 * Vehicle rate for one vehicle card, spread over `workedHundredths` hours (the
 * worked hours per year of the technician whose card names the vehicle).
 */
function computeVehicleRate(card, workedHundredths) {
  if (!card) return { ok: false, reason: 'no_card' };
  const fixed = [
    ['loss_of_value', 'Loss of value', card.loss_of_value_per_year],
    ['insurance', 'Insurance', card.insurance_per_year],
    ['loan_interest', 'Loan interest', card.loan_interest_per_year],
    ['other_fixed', 'Other fixed costs', card.other_fixed_per_year],
  ].map(([key, label, value]) => ({ key, label, perYearCents: cents(value) }));
  const fixedPerYearCents = fixed.reduce((sum, l) => sum + l.perYearCents, 0);
  const perMileTenThousandths = tenThousandths(card.fuel_per_mile) + tenThousandths(card.upkeep_per_mile);
  const hasHours = workedHundredths > 0;
  return {
    ok: true,
    fixedPerYearCents,
    fixedPerWorkedHourCents: hasHours ? divRound(fixedPerYearCents * 100, workedHundredths) : 0,
    perMileTenThousandths,
    perMile: perMileTenThousandths / 10000,
    fixedLines: fixed.map((l) => ({
      ...l,
      perWorkedHourCents: hasHours ? divRound(l.perYearCents * 100, workedHundredths) : 0,
    })),
    spreadOverHoursPerYear: hasHours ? workedHundredths / 100 : null,
  };
}

const CARD_ORDER = [
  { column: 'effective_date', order: 'desc' },
  { column: 'created_at', order: 'desc', nulls: 'last' },
  { column: 'id', order: 'desc' },
];

// The card in effect on a date, or null (before the first card: none).
async function cardInEffect(conn, table, keyColumn, keyId, onDate) {
  const dateStr = dateString(onDate);
  if (!keyId || !dateStr) return null;
  return (await conn(table)
    .where(keyColumn, keyId)
    .where('effective_date', '<=', dateStr)
    .orderBy(CARD_ORDER)
    .first()) || null;
}

/** What the rates below ask for, from the database, one row at a time. loadRateBook answers the same from memory. */
const fromDatabase = (conn) => ({
  technicianCard: (technicianId, onDate) => cardInEffect(conn, 'technician_cost_cards', 'technician_id', technicianId, onDate),
  vehicleCard: (equipmentId, onDate) => cardInEffect(conn, 'vehicle_cost_cards', 'equipment_id', equipmentId, onDate),
  technicianIdsNaming: (equipmentId) => conn('technician_cost_cards').where({ vehicle_equipment_id: equipmentId }).distinct('technician_id').then((rows) => rows.map((row) => row.technician_id)),
  // The rate of the visit's own pay week: a pay rate step applied later must not re-price this visit.
  payRate: async (technicianId, onDate) => {
    const tech = await conn('technicians').where({ id: technicianId }).first('pay_rate');
    return tech ? (await payRatesOn(conn, [{ id: technicianId, pay_rate: tech.pay_rate }], dateString(onDate))).get(technicianId) : null;
  },
});

async function workedHundredthsOf(source, equipmentId, onDate) {
  if (!equipmentId) return 0;
  let total = 0;
  for (const technicianId of await source.technicianIdsNaming(equipmentId)) {
    const card = await source.technicianCard(technicianId, onDate);
    if (!card || String(card.vehicle_equipment_id) !== String(equipmentId)) continue;
    const { workedH } = yearHours(card);
    if (workedH > 0) total += workedH;
  }
  return total;
}

/**
 * The worked hours a year (hundredths) a vehicle's fixed cost is spread over on a date: the sum over
 * every technician whose card in effect on that date names the vehicle. One driver = that driver's
 * hours; two drivers share one year of fixed cost. Job costing and the rates screen both use this.
 */
const vehicleWorkedHundredths = (conn, equipmentId, onDate) => workedHundredthsOf(fromDatabase(conn), equipmentId, onDate);

/** A card's vehicle: zero rates with none on the card, or no vehicle card in effect. */
async function vehicleRatesOf(source, equipmentId, onDate) {
  const vehicleCard = equipmentId ? await source.vehicleCard(equipmentId, onDate) : null;
  if (!vehicleCard) return { cardId: null, equipmentId: null, perMileTenThousandths: 0, fixedPerWorkedHourCents: 0 };
  const { perMileTenThousandths, fixedPerWorkedHourCents } = computeVehicleRate(vehicleCard, await workedHundredthsOf(source, equipmentId, onDate));
  return { cardId: vehicleCard.id, equipmentId, perMileTenThousandths, fixedPerWorkedHourCents };
}

async function visitRatesFrom(source, technicianId, onDate) {
  const card = await source.technicianCard(technicianId, onDate);
  if (!card) return null;
  const payRate = card.kind === 'w2' && !(Number(card.hourly_wage) > 0) ? await source.payRate(technicianId, onDate) : null;
  const labor = computeTechnicianRate(card, payRate);
  if (!labor.ok) return null;
  return {
    cardId: card.id,
    kind: card.kind,
    laborPerWorkedHourCents: labor.laborPerWorkedHourCents,
    vehicle: await vehicleRatesOf(source, card.vehicle_equipment_id, onDate),
  };
}

/**
 * The rates job costing needs for one visit: null when the technician has no
 * card in effect on the visit date, or the card cannot give a rate (W-2 card
 * with no pay rate). Never throws; a read failure is "no rate" so costing falls
 * back to today's path.
 */
async function loadVisitRates(conn, technicianId, onDate) {
  try {
    return await visitRatesFrom(fromDatabase(conn), technicianId, onDate);
  } catch {
    return null;
  }
}

/**
 * The same cards and rates for every technician and any day up to `lastDay`, each table read once.
 * cardOf(technicianId, day) is the card in effect; ratesOf(technicianId, day) is what loadVisitRates gives.
 */
async function loadRateBook(conn, lastDay) {
  const cards = async (table, key) => Map.groupBy(await conn(table).where('effective_date', '<=', lastDay).orderBy(CARD_ORDER), (card) => card[key]);
  const technicianCards = await cards('technician_cost_cards', 'technician_id');
  const vehicleCards = await cards('vehicle_cost_cards', 'equipment_id');
  const payRate = await payRateBook(conn, await conn('technicians').whereIn('id', [...technicianCards.keys()]).select('id', 'pay_rate'));
  // Newest first, as CARD_ORDER reads them.
  const inEffect = (byKey, id, day) => byKey.get(id)?.find((card) => dateString(card.effective_date) <= day) || null;
  const source = {
    technicianCard: (technicianId, day) => inEffect(technicianCards, technicianId, day),
    vehicleCard: (equipmentId, day) => inEffect(vehicleCards, equipmentId, day),
    technicianIdsNaming: (equipmentId) => [...technicianCards].filter(([, own]) => own.some((card) => card.vehicle_equipment_id === equipmentId)).map(([id]) => id),
    payRate,
  };
  return { cardOf: source.technicianCard, ratesOf: (technicianId, day) => visitRatesFrom(source, technicianId, day) };
}

// For the admin screen: every technician and vehicle with the rates in effect on a date.
async function loadRatesForDate(conn, onDate) {
  const dateStr = dateString(onDate);
  const technicians = await conn('technicians').orderBy('name').select('id', 'name', 'pay_rate', 'employment_type', 'employment_status');
  // Each pay rate as it stood in that date's pay week (no usable date: no card is in effect, nothing reads it).
  const payRates = dateStr ? await payRatesOn(conn, technicians, dateStr) : new Map();
  const out = { date: dateStr, technicians: [], vehicles: [] };
  for (const tech of technicians) {
    const card = await cardInEffect(conn, 'technician_cost_cards', 'technician_id', tech.id, dateStr);
    if (!card) continue;
    const labor = computeTechnicianRate(card, payRates.get(tech.id));
    out.technicians.push({
      technicianId: tech.id,
      name: tech.name,
      cardId: card.id,
      effectiveDate: dateString(card.effective_date),
      vehicleEquipmentId: card.vehicle_equipment_id || null,
      ...(labor.ok ? labor : { ok: false, reason: labor.reason }),
    });
  }
  const equipment = await conn('equipment').where({ category: 'vehicle' }).orderBy('name').select('id', 'name');
  for (const item of equipment) {
    const card = await cardInEffect(conn, 'vehicle_cost_cards', 'equipment_id', item.id, dateStr);
    if (!card) continue;
    const rate = computeVehicleRate(card, await vehicleWorkedHundredths(conn, item.id, dateStr));
    out.vehicles.push({
      equipmentId: item.id,
      name: item.name,
      cardId: card.id,
      effectiveDate: dateString(card.effective_date),
      ...rate,
    });
  }
  return out;
}

module.exports = {
  computeTechnicianRate,
  computeVehicleRate,
  cardInEffect,
  vehicleWorkedHundredths,
  loadVisitRates,
  loadRateBook,
  loadRatesForDate,
  dateString,
};
