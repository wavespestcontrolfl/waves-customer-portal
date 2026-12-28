/**
 * Month-end company statements (owner 2026-12-27; the calendar-month close in docs/design/payer-net-statements-plan.md).
 *
 * Runs daily. GATE_PAYER_STATEMENT_AUTO_CLOSE on: a statement whose month has ended is closed and emailed through the
 * same two steps as "Close and send". Off: it only rings a bell with who, how much and how many visits, so the owner
 * sees each batch before any email goes out. A statement with no billing email stays open and rings; a failed send rings.
 */
const db = require('../models/db');
const logger = require('./logger');
const { isEnabled, payerStatementAutoCloseLive } = require('../config/feature-gates');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { finalizeStatement, loadStatementLines } = require('./payer-statements');
const { sendStatementEmail, resolveApRecipient } = require('./payer-statement-email');
const { composeAdminAlert } = require('./admin-alert-compose');
const { fitAction } = require('./admin-alert-names');
const { openAdminAlertKeys, closeAdminAlertKeys, raiseAdminAlertWithReopen } = require('./admin-alert-episodes');

const KEY = 'payer-statement-close:';
const NOTHING_OWED = 'STATEMENT_NOTHING_OWED';
const UNSENT_LOOKBACK_DAYS = 7;

async function ring(statement, company, kind, { owed, count }) {
  const amount = `$${owed.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const visits = `${count} ${count === 1 ? 'visit' : 'visits'}`;
  const why = {
    ready: `${amount} for ${visits}; the month has ended and it is not sent.`,
    no_email: `${amount} for ${visits} cannot go out until they have a billing email.`,
    failed: `${amount} for ${visits} is closed, but the email did not go out.`,
  }[kind];
  const alert = composeAdminAlert({
    area: 'Billing',
    action: fitAction('Billing', company || 'a company', [(who) => `send ${who}'s monthly statement`, (who) => `send ${who}'s statement`]),
    why,
    severity: 'needs-you',
    link: `/admin/payers?payer=${encodeURIComponent(statement.payer_id)}`,
    subject: { type: 'check', id: `payer-statement:${statement.id}` },
    doneWhen: 'statement_sent',
    who: 'person',
  });
  // A changed amount rewrites the standing bell quietly; one this job closed rings again when its condition comes back.
  await raiseAdminAlertWithReopen('billing', alert.headline, alert.why, {
    link: alert.link, metadata: alert.metadata, dedupeKey: `${KEY}${statement.id}:${kind}`,
    bellDefault: true, refreshOnDedupe: true, ringOnRefresh: () => false,
  });
}

/** Returns 'sent', 'failed', or 'nothing_owed' (put back as it was, no email). */
async function closeAndSend(statement, conn) {
  try {
    await conn.transaction(async (trx) => {
      const frozen = await finalizeStatement(statement.id, { database: trx });
      // The close recounts under its lock: the last visit may have been voided since the count above.
      if (!(Number(frozen.total) > 0)) throw Object.assign(new Error(NOTHING_OWED), { code: NOTHING_OWED });
    });
    const delivery = await sendStatementEmail(statement.id, { firstDelivery: true, database: conn });
    return delivery.ok ? 'sent' : 'failed';
  } catch (err) {
    if (err.code === NOTHING_OWED) return 'nothing_owed';
    logger.error(`[payer-statement-autoclose] statement ${statement.id} failed: ${err.message}`);
    return 'failed';
  }
}

async function handleStatement(statement, conn, live) {
  // What is owed now: a visit voided or paid since the last rollup is not in it.
  const lines = await loadStatementLines(statement.id, conn, { status: 'open' });
  const owed = lines.reduce((sum, line) => sum + Number(line.total), 0);
  if (!(owed > 0)) return 'nothing_owed';
  const { apEmail, company } = await resolveApRecipient(statement, conn);
  const outcome = !apEmail ? 'no_email' : live ? await closeAndSend(statement, conn) : 'ready';
  if (!['sent', 'nothing_owed'].includes(outcome)) await ring(statement, company, outcome, { owed, count: lines.length });
  return outcome;
}

/** A statement closed in the last week and never sent rings, never re-sends: a restart can stop a run between the two. */
async function ringUnsent(statement, conn) {
  const { company } = await resolveApRecipient(statement, conn);
  await ring(statement, company, 'failed', { owed: Number(statement.total), count: Number(statement.invoice_count) });
  return 'failed';
}

/** Closes every bell this run did not confirm. A failed send keeps its bell while the statement is closed but unsent. */
async function settleBells(conn, outcomes) {
  const keys = await openAdminAlertKeys(conn, KEY);
  if (!keys.length) return;
  const bells = keys.map((key) => {
    const [id, kind] = key.slice(KEY.length).split(':');
    return { key, id, kind };
  });
  const unsent = await conn('payer_statements').whereIn('id', bells.map((bell) => bell.id)).where({ status: 'finalized' }).pluck('id');
  const unsentIds = new Set(unsent.map(String));
  const stands = ({ id, kind }) => ['error', kind].includes(outcomes.get(id)) || (kind === 'failed' && unsentIds.has(id));
  await closeAdminAlertKeys(conn, bells.filter((bell) => !stands(bell)).map((bell) => bell.key), 'statement_sent');
}

async function runMonthEndStatements({ conn = db, today = etDateString() } = {}) {
  if (!isEnabled('payerStatements')) return { skipped: 'gate_off' };
  const live = payerStatementAutoCloseLive();
  const ended = await conn('payer_statements').where({ status: 'open' }).where('period_end', '<', today).orderBy('id');
  const unsent = !live ? [] : await conn('payer_statements').where({ status: 'finalized' }).whereNull('sent_at')
    .where('finalized_at', '>', addETDays(new Date(), -UNSENT_LOOKBACK_DAYS)).orderBy('id');
  const outcomes = new Map();
  const counts = {};
  for (const statement of [...ended, ...unsent]) {
    const step = statement.status === 'open' ? handleStatement(statement, conn, live) : ringUnsent(statement, conn);
    const outcome = await step.catch((err) => {
      logger.error(`[payer-statement-autoclose] statement ${statement.id}: ${err.message}`);
      return 'error';
    });
    outcomes.set(String(statement.id), outcome);
    counts[outcome] = (counts[outcome] || 0) + 1;
  }
  await settleBells(conn, outcomes);
  return { live, ...counts };
}

module.exports = { runMonthEndStatements };
