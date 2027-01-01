/**
 * The bells of automatic paychecks (payroll-auto-pay.js), through raiseAdminAlert in category `payroll`, owner only. They
 * ring the owner's phone like the other payroll bells and send nothing to anyone else. Three kinds: the notice the day
 * before (with Hold), one bell a day for each problem, closed when it is over, and "pay will miss its day".
 */
const db = require('../models/db');
const { fitAction } = require('./admin-alert-names');
const { LINK } = require('./payroll-mercury-alerts');

const NOTICE = 'payroll-auto-notice:';
const PROBLEM = 'payroll-auto:';
const money = (cents) => `$${(Number(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// `again`: a closed bell with this key does not hide this one.
async function raise({ key, action, name = '', why, detail, buttons, again = false, conn }) {
  const spec = {
    area: 'Billing', action: fitAction('Billing', name, [].concat(action).map((one) => (typeof one === 'function' ? one : () => one))),
    why, severity: 'needs-you', link: LINK, subject: { type: 'check', id: key }, doneWhen: 'pay_settled', who: 'person', ...(buttons ? { buttons } : {}),
  };
  return require('./admin-alert-compose').raiseAdminAlert('payroll', spec, {
    dedupeKey: key, dedupeOpenOnly: again, bellDefault: true, ...(detail ? { detail } : {}), ...(conn ? { trx: conn } : {}),
    metadata: { event: 'auto_pay', reminder: 'payroll_payment', ownerOnly: true },
  });
}

async function closeOthers(conn, prefix, keep, resolution) {
  const episodes = require('./admin-alert-episodes');
  const over = (await episodes.openAdminAlertKeys(conn, prefix)).filter((key) => !keep.includes(key));
  if (over.length) await episodes.closeAdminAlertKeys(conn, over, 'payroll_auto_pay', { resolution });
}

// The notice, on the caller's transaction: it is saved and rung together, or neither. Throws when no bell was written,
// because pay never goes out without one.
async function raiseNotice(trx, { weekStart, token, mode, sendDay, weekDay, checks }) {
  const sent = checks.filter((check) => check.sends);
  const total = sent.reduce((sum, check) => sum + check.netCents, 0);
  const key = `${NOTICE}${weekStart}:${mode}:${token.slice(0, 12)}`;
  const shadow = mode === 'shadow';
  const result = await raise({
    key, conn: trx, again: true, // numbers can change and change back
    action: shadow ? `test run: pay would go out ${sendDay}` : `pay goes out ${sendDay} unless you hold it`,
    why: `${money(total)} to ${sent.length} ${sent.length === 1 ? 'person' : 'people'} for the week of ${weekDay}${shadow ? '; nothing is sent' : ''}.`,
    detail: checks.map((check) => `${check.name}: ${check.hours} hours, ${money(check.netCents)}${check.sends ? '' : ', not sent by itself'}`).join('\n'),
    buttons: { kind: 'payroll_auto_hold', items: [{ id: 'hold', label: 'Hold', args: { weekStart } }] },
  });
  if (!result?.id) throw new Error('The notice was not written.');
  await closeOthers(trx, `${NOTICE}${weekStart}:`, [key], 'The numbers changed, so a new notice replaced this one');
}

// One bell a day per open problem; a problem that is over closes its bell, and rings again when it comes back.
async function syncProblems({ weekStart, today, problems, before = [], conn = db }) {
  const loud = problems.filter((problem) => !problem.quiet);
  const keyOf = (problem) => `${PROBLEM}${weekStart}:${problem.key}:${today}`;
  for (const problem of loud) await raise({ ...problem, key: keyOf(problem), again: !before.some(({ key }) => key === problem.key) });
  await closeOthers(conn, `${PROBLEM}${weekStart}:`, loud.map(keyOf), 'This no longer stops pay');
}

const raiseWatchdog = ({ weekStart, today, names, why }) => raise({
  key: `payroll-auto-watch:${weekStart}:${today}`, name: names.join(', '), action: [(n) => `check that ${n} gets paid`, () => 'check that last week gets paid'], why,
});

const closeNotice = (weekStart, conn = db) => closeOthers(conn, `${NOTICE}${weekStart}:`, [], 'Pay went out');

module.exports = { raiseNotice, syncProblems, raiseWatchdog, closeNotice, money };
