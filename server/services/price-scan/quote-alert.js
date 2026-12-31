// Every day: is SiteOne still selling at the prices its rep quoted us (owner 2026-12-30: "check existing prices and former
// Site 1 price match prices and make sure those are accurate")? One standing bell names every quoted item now billed or
// shown above its quote. It rings when an item joins it or its price rises again, and closes by itself when none is left.
// It writes to nobody at SiteOne and changes no price.
const dbModule = require('../../models/db');
const logger = require('../logger');
const { runPriceWatch } = require('./price-watch');
const { raiseAdminAlertWithReopen, closeAdminAlertKeys } = require('../admin-alert-episodes');
const { composeAdminAlert, breaksAlertRules, cutAtWord, MAX_WHY_CHARS } = require('../admin-alert-compose');
const { formatETDate } = require('../../utils/datetime-et');

const DEDUPE_KEY = 'siteone-quotes-not-honored';
const DONE_WHEN = 'quotes_honored';
const money = (n) => `$${Number(n).toFixed(2)}`;
const dayOf = (ymd) => formatETDate(new Date(`${ymd}T17:00:00Z`));
const keyOf = (item) => `${item.itemNumber}:${item.price}`;

function lineOf({ name, quote, price, on, billed }) {
  const until = quote.expiresOn ? `, ${quote.ended ? 'ended' : 'good until'} ${dayOf(quote.expiresOn)}` : '';
  return `${name}: quoted ${money(quote.price)}${until}. ${billed ? 'Billed' : 'SiteOne shows'} ${money(price)} on ${dayOf(on)}`;
}

// A listing's own name can hold what an alert may not ("50 lb. Bag" reads as two sentences). The detail has it whole.
function nameAnd(name, rest, instead) {
  const short = cutAtWord(name.replace(/\.(?=\s|$)/g, ''), MAX_WHY_CHARS - rest.length);
  return `${breaksAlertRules(short) ? instead : short}${rest}`;
}
const whyOf = ({ name, price, quote }) => nameAnd(name, ` is ${money(price)}, quoted ${money(quote.price)}.`, 'The biggest rise');

function compose(items) {
  return composeAdminAlert({
    area: 'Inventory', action: `check ${items.length} SiteOne ${items.length === 1 ? 'price' : 'prices'} above the quote`,
    why: whyOf(items[0]),
    severity: 'needs-you', who: 'person', link: '/admin/price-match', subject: { type: 'check', id: DEDUPE_KEY }, doneWhen: DONE_WHEN,
  });
}

/** Never throws. Returns how many quoted prices SiteOne does not hold today. */
async function tellBrokenQuotes({ conn = dbModule, now = new Date() } = {}) {
  try {
    const { broken } = await runPriceWatch({ conn, now });
    if (!broken.length) {
      await closeAdminAlertKeys(conn, [DEDUPE_KEY], DONE_WHEN, { now, resolution: 'SiteOne is back at every quoted price we can check' });
      return 0;
    }
    const itemKeys = broken.map(keyOf);
    const { headline, why, link, metadata } = compose(broken);
    await raiseAdminAlertWithReopen('inventory', headline, why, {
      dedupeKey: DEDUPE_KEY, bell: true, refreshOnDedupe: true, bumpOnRefresh: true, link, detail: broken.map(lineOf).join('\n'),
      ringOnRefresh: (_row, held) => itemKeys.some((key) => !(held?.itemKeys || []).includes(key)),
      metadata: { ...metadata, itemKeys, count: broken.length },
    });
    return broken.length;
  } catch (err) {
    logger.error(`[price-scan] the quoted prices could not be checked: ${err.message}`);
    return 0;
  }
}

module.exports = { tellBrokenQuotes, nameAnd, DEDUPE_KEY };
