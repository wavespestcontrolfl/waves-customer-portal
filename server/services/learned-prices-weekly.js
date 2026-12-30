'use strict';

/**
 * The weekly half of learned prices (learned-prices.js): files one Approvals card for each service whose AI drafts he keeps
 * raising, or keeps lowering back. The card is the bar's own confirm card, asked for in the owner's name and decided only by
 * his tap; this job has no login and can approve nothing.
 */
const db = require('../models/db');
const logger = require('./logger');
const { runExclusive } = require('../utils/cron-lock');
const Learned = require('./learned-prices');

const TOOL = 'set_learned_price';

async function ownerLogin() {
  const { fullAccessAllowlist } = require('./intelligence-bar/ib-access');
  return db('technicians').where({ role: 'admin', active: true }).whereIn(db.raw('lower(trim(email))'), fullAccessAllowlist()).orderBy('created_at').first();
}

async function waitingLines(owner) {
  const waiting = await require('./intelligence-bar/voice-waiting').list(owner.id, { from: 'claude' });
  return new Set(waiting.filter(({ tool }) => tool === TOOL).map(({ row }) => row.params?.service));
}

/** One service: the card it filed, or null. */
async function askAbout(line, owner) {
  const state = await Learned.readState();
  const now = Learned.raiseNow(state, line);
  const raises = await Learned.raisesSent(line, { since: state.asked[line] || null });
  const to = Learned.raiseToOffer(raises, now);
  if (to === null) return null;
  const { suggestChange } = require('./claude-changes');
  const actor = { tech: owner, areasOff: [], authorization: () => undefined };
  const asked = await suggestChange(actor, { change: TOOL, input: { service: line, raise_per_visit: to }, why: `Your ${Learned.nameOf(line)} price edits on AI drafts` });
  if (!asked.waiting_for_owner) throw Object.assign(new Error('The learned price card could not be made'), { code: asked.code });
  await Learned.changeState((saved) => { saved.asked[line] = new Date().toISOString(); });
  return { line, to };
}

async function runLearnedPricesWeekly() {
  if (!Learned.live()) return { skipped: 'gate_off' };
  const owner = await ownerLogin();
  if (!owner) throw new Error('No owner login to ask');
  const waiting = await waitingLines(owner);
  const asked = [];
  for (const line of Learned.LINES.filter((each) => !waiting.has(each))) {
    const card = await askAbout(line, owner);
    if (card) asked.push(card);
  }
  return { asked };
}

async function learnedPricesTick() {
  try {
    await runExclusive('learned-prices-weekly', async () => {
      const result = await runLearnedPricesWeekly();
      logger.info(`[learned-prices] weekly run: ${result.skipped || `${result.asked.length} asked`}`);
    });
  } catch (err) { logger.error(`[learned-prices] weekly run failed (code=${err.code || err.name})`); }
}

module.exports = { runLearnedPricesWeekly, learnedPricesTick };
