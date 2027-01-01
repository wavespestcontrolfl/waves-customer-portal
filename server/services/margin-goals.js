/**
 * The goals Pricing > Margins and the Dashboard's job margin are measured at, behind GATE_MARGIN_GOALS. Read-only.
 *
 * The hour: what a hired technician costs for an hour on the job or on the road, pay, taxes, insurance and the van included.
 * Customer prices, quotes and job costs never read it: they stay on pricing_config global_labor_rate.
 *
 * Empty paid time is the other side of it. The $45 already carries FILLED: 36 of 40 paid hours with work in them. Hours emptier than
 * that are one line of their own, in no service. They are counted from the time clock only, never from a card's planned hours.
 */
const featureGates = require('../config/feature-gates');
const { addETDays, etDateString, parseETDateTime } = require('../utils/datetime-et');
const { resolveConfiguredLaborRate } = require('./labor-rate');
const { computeOpenTime, readClockRows } = require('./open-time');
const { loadCardBook, loadVisitRates } = require('./tech-cost-rates');

const GOAL_HOUR = 45; // owner 2027-01-01
const FILLED = 36 / 40;

const marginHour = async (db) => (featureGates.marginGoalsLive() ? GOAL_HOUR : resolveConfiguredLaborRate(db, { preferPricingConfig: true }));

const once = (read) => { let found; return () => (found ||= read()); };

/** The owner and the cost cards, each read once however many parts of a screen need them, and not at all when none does. */
const crewOf = (db) => ({ owner: once(() => require('./ops-buyer-metrics').resolveOwnerTechnician(db)), book: once(() => loadCardBook(db)) });

const NO_HOURS = { reason: 'No clocked hours yet' };

/** One technician's clocked days: the paid hours short of FILLED, at what the pay and the van cost for an hour. Null when a clocked day cannot be priced. */
function emptyHoursOf(onTheClock, clocked, rates) {
  if (!rates || onTheClock.length < clocked) return null;
  const minutes = (part) => onTheClock.reduce((total, day) => total + day[part], 0);
  const paid = minutes('paidMinutes') / 60;
  const empty = Math.max(0, paid * FILLED - minutes('bookedMinutes') / 60);
  return { paid, empty, cost: (empty * (rates.laborPerWorkedHourCents + rates.vehicle.fixedPerWorkedHourCents)) / 100 };
}

/** Empty paid time of the hired technicians: { paidHours, emptyHours, cost }, or the reason it is not known. The owner's own day is not paid. */
async function emptyPaidTime(db, { from, now = new Date(), crew = crewOf(db) }) {
  const to = etDateString(addETDays(parseETDateTime(`${etDateString(now)}T12:00`), -1)); // today is not over
  const clockRows = await readClockRows(db, from, to);
  const clocked = Map.groupBy(clockRows.filter((row) => Number(row.total_shift_minutes) > 0), (row) => row.technician_id);
  if (!clocked.size) return NO_HOURS;
  const owner = await crew.owner();
  if (!owner.id) return { reason: 'No technician is marked as the owner' };
  const hired = [...clocked].filter(([id]) => id !== owner.id);
  if (!hired.length) return NO_HOURS;
  const book = await crew.book();
  const { days } = await computeOpenTime(db, { from, to, book, clockRows });
  const onTheClock = Map.groupBy(days.filter(({ paidSource }) => paidSource === 'clock'), (day) => day.technicianId);
  const each = await Promise.all(hired.map(async ([id, own]) => emptyHoursOf(onTheClock.get(id) || [], own.length, await loadVisitRates(db, id, to, book))));
  if (each.includes(null)) return { reason: 'A clocked day has no cost card' };
  const sum = (part) => Math.round(each.reduce((total, one) => total + one[part], 0) * 100) / 100;
  return { paidHours: sum('paid'), emptyHours: sum('empty'), cost: sum('cost') };
}

module.exports = { GOAL_HOUR, crewOf, emptyPaidTime, marginHour };
