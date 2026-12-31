/**
 * Price Match > Rebates: the programs we watch and the money they owe us (migration 20261231103000 says what each column
 * means). Reads and saves only what the owner decided. It joins, claims and sends nothing. What finds new dates and new
 * programs is rebate-sources.js.
 */
const dbModule = require('../../models/db');
const { etDateString, validCalendarDate } = require('../../utils/datetime-et');
const { dateOnlyString, addMonthsSameDay, addDateOnlyDays } = require('../../utils/date-only');

const PROGRAMS = 'rebate_programs';
const MONEY = 'rebate_money';
const DUE_DAYS = 30; // a deadline this close is something to do now
const OPENS_DAYS = 14;

const nextYear = (iso) => addMonthsSameDay(iso, 12);

/** The window to show today: the newest known one, or, once it is over, the same days a year later as a guess. */
function windowOn({ opensOn, closesOn, expected, confirmed, yearly }, today) {
  const window = { opensOn, closesOn, expected, confirmed };
  while (yearly && window.opensOn && window.closesOn && window.closesOn < today) {
    Object.assign(window, { opensOn: nextYear(window.opensOn), closesOn: nextYear(window.closesOn), expected: true, confirmed: false });
  }
  return window;
}

/** Which part of the list a program belongs to today. Only one that is ours to use asks for something now: it covers what we carry, is a store's, or has a step to take. */
function groupOf({ status, tooBig, step, opensOn, closesOn, owed, products, store }, today) {
  // A program with no date has null here, and null is neither before nor after a day.
  const ours = step || store || products.length;
  const within = (date, days) => ours && date <= addDateOnlyDays(today, days);
  if (owed) return 'owed';
  if (status === 'skipped') return 'skipped';
  if (closesOn < today) return 'over';
  if (tooBig) return 'big';
  if (opensOn > today) return status !== 'joined' && within(opensOn, OPENS_DAYS) ? 'now' : 'later';
  if (status === 'joined') return 'joined';
  return step || within(closesOn, DUE_DAYS) ? 'now' : 'open';
}

/** Our products a program covers, as the catalog has them: the shortest name that holds the program's words. Others are left out. */
function ourProducts(names, catalog) {
  return names.map((name) => {
    const words = ` ${name.toLowerCase()} `;
    const ours = catalog.find((product) => ` ${product.name.toLowerCase()} `.includes(words));
    return ours && { id: ours.id, name };
  }).filter(Boolean);
}

function toProgram(row, { today, open, catalog }) {
  const window = windowOn({ opensOn: dateOnlyString(row.opens_on), closesOn: dateOnlyString(row.closes_on), expected: row.expected, confirmed: row.confirmed, yearly: row.yearly }, today);
  const until = dateOnlyString(row.status_until);
  const program = {
    id: row.id, name: row.name, benefit: row.benefit, kind: row.kind, store: row.store, percentBack: row.percent_back == null ? null : Number(row.percent_back),
    url: row.url, products: ourProducts(row.products, catalog), tooBig: row.too_big, ...window,
    status: until && until < today ? 'new' : row.status, // a choice made for a window that is over
    owed: open ? Number(open.amount) : null, claimed: open?.status === 'claimed', claimBy: open ? dateOnlyString(open.claim_by) : null,
  };
  program.step = ['joined', 'skipped'].includes(program.status) ? null : row.step;
  const isOpen = (!window.opensOn || window.opensOn <= today) && (!window.closesOn || window.closesOn >= today);
  return { ...program, open: isOpen, group: groupOf(program, today) };
}

// The nearest date first; a program with no date comes last.
const dateOf = ({ group, opensOn, closesOn, claimBy }) => ({ owed: claimBy, later: opensOn }[group] ?? closesOn) || '9999';

async function loadRebates({ conn = dbModule, now = new Date() } = {}) {
  const today = etDateString(now);
  const rows = await conn(PROGRAMS).select('*').orderBy('name');
  const money = await conn(MONEY).select('*').orderBy('paid_on', 'desc');
  const open = new Map(money.filter((row) => row.status !== 'paid').map((row) => [row.program_id, row]));
  const catalog = (await conn('products_catalog').where({ active: true }).select('id', 'name')).sort((a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name));
  const byId = new Map(rows.map((row) => [row.id, row]));
  return {
    today,
    programs: rows.map((row) => toProgram(row, { today, open: open.get(row.id), catalog })).filter(({ group }) => group !== 'over')
      .sort((a, b) => dateOf(a).localeCompare(dateOf(b)) || a.name.localeCompare(b.name)),
    paid: money.filter((row) => row.status === 'paid').map((row) => ({ id: row.id, programId: row.program_id, name: byId.get(row.program_id).name, brand: byId.get(row.program_id).store || byId.get(row.program_id).name, amount: Number(row.amount), paidOn: dateOnlyString(row.paid_on) })),
  };
}

// ---- what the owner decided -------------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const bad = (message) => Object.assign(new Error(message), { status: 400 });

/** An amount typed by a person, in dollars and cents, or an error they can read. */
function dollars(value) {
  const amount = Math.round(Number(value) * 100) / 100;
  if (!(amount > 0 && amount < 1e6)) throw bad('Enter the amount in dollars.');
  return amount;
}

function day(value, { required = false, max = null } = {}) {
  if (!value && !required) return null;
  if (!validCalendarDate(value)) throw bad('Enter the date.');
  if (max && value > max) throw bad('The paid date is in the future.');
  return value;
}

async function setStatus({ trx, row, status, by, today }) {
  const { closesOn } = windowOn({ opensOn: dateOnlyString(row.opens_on), closesOn: dateOnlyString(row.closes_on), yearly: row.yearly }, today);
  await trx(PROGRAMS).where({ id: row.id }).update({ status, status_until: status === 'new' ? null : closesOn, decided_by: by, updated_at: trx.fn.now() });
}

const openMoney = (trx, row) => trx(MONEY).where({ program_id: row.id }).whereNot({ status: 'paid' });

const ACTIONS = {
  joined: (at) => setStatus({ ...at, status: 'joined' }),
  skipped: (at) => setStatus({ ...at, status: 'skipped' }),
  new: (at) => setStatus({ ...at, status: 'new' }),
  async owed({ trx, row, body, by }) {
    const values = { amount: dollars(body.amount), claim_by: day(body.on), entered_by: by, updated_at: trx.fn.now() };
    if (!(await openMoney(trx, row).update(values))) await trx(MONEY).insert({ ...values, program_id: row.id, status: 'owed' });
  },
  async claimed({ trx, row }) {
    if (!(await openMoney(trx, row).update({ status: 'claimed', updated_at: trx.fn.now() }))) throw bad('Nothing is owed on this one.');
  },
  async paid({ trx, row, body, by, today }) {
    const values = { status: 'paid', amount: dollars(body.amount), paid_on: day(body.on, { required: true, max: today }), entered_by: by, updated_at: trx.fn.now() };
    const before = trx.raw("jsonb_build_object('status', status, 'amount', amount)");
    if (await openMoney(trx, row).update({ ...values, owed_before: before })) return;
    // Points are redeemed without being owed first. Anything else with nothing owed was already marked by an earlier tap.
    if (row.kind !== 'points') throw bad('This one is already marked paid.');
    if (!UUID_RE.test(body.requestId)) throw bad('Reload the page and try again.');
    await trx(MONEY).insert({ ...values, id: body.requestId, program_id: row.id }).onConflict('id').ignore(); // a retry of one save is one payment
  },
};

/** Saves one choice. False when there is no such program. */
async function decide(id, body, { conn = dbModule, by = null, now = new Date() } = {}) {
  const act = Object.hasOwn(ACTIONS, body.action) ? ACTIONS[body.action] : null;
  if (!act) throw bad('Say what to do with it.');
  return conn.transaction(async (trx) => {
    const row = await trx(PROGRAMS).where({ id }).forUpdate().first();
    if (!row) return false;
    await act({ trx, row, body, by, today: etDateString(now) });
    return true;
  });
}

/** Takes back a payment entered by mistake: what was owed before it is owed again. False when there is no such payment. */
async function removePaid(id, { conn = dbModule } = {}) {
  return conn.transaction(async (trx) => {
    const paid = await trx(MONEY).where({ id, status: 'paid' }).forUpdate().first();
    if (!paid) return false;
    if (!paid.owed_before) return (await trx(MONEY).where({ id }).del()) > 0;
    await trx(PROGRAMS).where({ id: paid.program_id }).forUpdate().first('id'); // as decide() does, so no new balance slips in
    if (await openMoney(trx, { id: paid.program_id }).first('id')) throw bad('This program has a newer amount owed. Mark that one paid first.');
    await trx(MONEY).where({ id }).update({ ...paid.owed_before, paid_on: null, owed_before: null, updated_at: trx.fn.now() });
    return true;
  });
}

/** What `price` comes to after a percent rebate we have joined and that is open today, or null. */
function afterRebate({ store, price }, programs) {
  const best = programs.filter((p) => p.status === 'joined' && p.open && p.percentBack > 0 && p.store?.toLowerCase() === String(store).toLowerCase())
    .sort((a, b) => b.percentBack - a.percentBack)[0];
  return best ? { name: best.name, off: Math.round(price * best.percentBack) / 100 } : null;
}

module.exports = { PROGRAMS, loadRebates, decide, removePaid, afterRebate, windowOn, groupOf };
