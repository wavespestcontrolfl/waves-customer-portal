'use strict';

/**
 * The monthly half of the price check (price-study.js): one bell when a service's price turns out too high or too low, and that
 * was not already said. It changes no price and tells no customer. Days 1 to 7 are the catch-up for a lost run on the 1st.
 */
const db = require('../models/db');
const logger = require('./logger');
const { runExclusive } = require('../utils/cron-lock');
const { etDateString } = require('../utils/datetime-et');
const { getPriceStudy } = require('./price-study');
const { raiseAdminAlert } = require('./admin-alert-compose');

const LINK = '/admin/pricing-logic?area=margins&view=check';
const SAID_FOR_DAYS = 100; // then a price that is still off is said again
const WORDS = { high: 'too high', low: 'too low' };
const nameOf = ({ name }) => (/^[A-Z]{2}/.test(name) ? name : name.charAt(0).toLowerCase() + name.slice(1));
const whyOf = (off) => {
  const said = off.slice(0, 2).map((one) => `${nameOf(one)} looks ${WORDS[one.verdict]}`).join(' and ');
  return `${said.charAt(0).toUpperCase()}${said.slice(1)} after 12 months of estimates.`;
};

/** What the bells of the last months already said, as `service:verdict`, and whether this month has one. */
async function alreadySaid(month) {
  const bells = await db('notifications').where('recipient_type', 'admin').whereRaw("metadata->>'dedupeKey' LIKE 'price-study:%'")
    .whereRaw(`created_at > now() - interval '${SAID_FOR_DAYS} days'`).select('metadata');
  return {
    thisMonth: bells.some(({ metadata }) => metadata.dedupeKey === `price-study:${month}`),
    said: new Set(bells.flatMap(({ metadata }) => metadata.priceStudy || [])),
  };
}

async function runPriceStudyMonthly({ now = new Date() } = {}) {
  const month = etDateString(now).slice(0, 7);
  const { thisMonth, said } = await alreadySaid(month);
  if (thisMonth) return { skipped: 'already_said' };
  const keyOf = (one) => `${one.key}:${one.verdict}`;
  const off = (await getPriceStudy(db, { now })).services.filter((one) => WORDS[one.verdict] && !said.has(keyOf(one)));
  if (!off.length) return { found: 0 };
  await raiseAdminAlert('estimate', {
    area: 'Estimates',
    action: off.length === 1 ? 'check one service price' : `check ${off.length} service prices`,
    why: whyOf(off),
    severity: 'needs-you',
    link: LINK,
    subject: { type: 'check', id: 'price-study' },
    doneWhen: 'prices_checked',
    who: 'person',
  }, { bellDefault: true, dedupeKey: `price-study:${month}`, metadata: { priceStudy: off.map(keyOf) } });
  return { found: off.length };
}

async function priceStudyTick() {
  try {
    await runExclusive('price-study-monthly', async () => {
      const result = await runPriceStudyMonthly();
      logger.info(`[price-study] monthly run: ${result.skipped || `${result.found} to check`}`);
    });
  } catch (err) { logger.error(`[price-study] monthly run failed (code=${err.code || err.name})`); }
}

module.exports = { runPriceStudyMonthly, priceStudyTick };
