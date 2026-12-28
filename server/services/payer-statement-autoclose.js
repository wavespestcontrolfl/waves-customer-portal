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
const { etDateString } = require('../utils/datetime-et');
const { finalizeStatement } = require('./payer-statements');
const { sendStatementEmail, resolveApRecipient } = require('./payer-statement-email');
const { raiseAdminAlert } = require('./admin-alert-compose');
const { fitAction } = require('./admin-alert-names');
const { openAdminAlertKeys, closeAdminAlertKeys } = require('./admin-alert-episodes');

const KEY = 'payer-statement-close:';
const NOTHING_OWED = 'STATEMENT_NOTHING_OWED';

async function ring(statement, company, kind) {
  const amount = `$${Number(statement.total).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const visits = `${statement.invoice_count} ${Number(statement.invoice_count) === 1 ? 'visit' : 'visits'}`;
  const why = {
    ready: `${amount} for ${visits}; the month has ended and it is not sent.`,
    no_email: `${amount} for ${visits} cannot go out until they have a billing email.`,
    failed: `${amount} for ${visits} is closed, but the email did not go out.`,
  }[kind];
  await raiseAdminAlert('billing', {
    area: 'Billing',
    action: fitAction('Billing', company || 'a company', [(who) => `send ${who}'s monthly statement`, (who) => `send ${who}'s statement`]),
    why,
    severity: 'needs-you',
    link: `/admin/payers?payer=${encodeURIComponent(statement.payer_id)}`,
    subject: { type: 'check', id: `payer-statement:${statement.id}` },
    doneWhen: 'statement_sent',
    who: 'person',
  }, { dedupeKey: `${KEY}${statement.id}:${kind}`, bellDefault: true });
}

/** Closes and emails one statement. Returns 'sent', 'failed', or 'nothing_owed' (left open, no email). */
async function closeAndSend(statement, conn) {
  try {
    await conn.transaction(async (trx) => {
      const frozen = await finalizeStatement(statement.id, { database: trx });
      // The close recounts what is still owed; a statement that comes to $0 is put back as it was.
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
  const { apEmail, company } = await resolveApRecipient(statement, conn);
  const outcome = !apEmail ? 'no_email' : live ? await closeAndSend(statement, conn) : 'ready';
  if (['ready', 'no_email', 'failed'].includes(outcome)) await ring(statement, company, outcome);
  return outcome;
}

/** Closes the bell of every statement that has since been sent, paid or voided. */
async function settleBells(conn) {
  const keys = await openAdminAlertKeys(conn, KEY);
  if (!keys.length) return;
  const idOf = (key) => key.slice(KEY.length).split(':')[0];
  const waiting = await conn('payer_statements').whereIn('id', keys.map(idOf)).whereIn('status', ['open', 'finalized']).pluck('id');
  const still = new Set(waiting.map(String));
  await closeAdminAlertKeys(conn, keys.filter((key) => !still.has(idOf(key))), 'statement_sent');
}

async function runMonthEndStatements({ conn = db, today = etDateString() } = {}) {
  if (!isEnabled('payerStatements')) return { skipped: 'gate_off' };
  const live = payerStatementAutoCloseLive();
  const ended = await conn('payer_statements')
    .where({ status: 'open' })
    .where('period_end', '<', today)
    .where('total', '>', 0)
    .orderBy('id');
  const counts = {};
  for (const statement of ended) {
    const outcome = await handleStatement(statement, conn, live).catch((err) => {
      logger.error(`[payer-statement-autoclose] statement ${statement.id}: ${err.message}`);
      return 'error';
    });
    counts[outcome] = (counts[outcome] || 0) + 1;
  }
  await settleBells(conn);
  return { live, ...counts };
}

module.exports = { runMonthEndStatements };
