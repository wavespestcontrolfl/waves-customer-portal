/**
 * Look-ups in the outside accounts the bar could not read before (owner 2026-12-30, "Yes." to the list): the bank feed
 * (Plaid), Mercury, YouTube, Google Local Services Ads, Google Postmaster, IndexNow and Sticker Mule. Each has its own switch in
 * Settings > Account > Access (claude-access-areas.js CONNECTIONS). The bank ones are the owner's login only.
 *
 * Read only, and free: every read goes through the client or table the portal already uses. Nothing here can move money,
 * post, upload or submit. Account and routing numbers never leave plaid-sync.js and mercury-client.js.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { etDateString, addETDays } = require('../../utils/datetime-et');

const days = (most, usual) => ({ type: 'integer', minimum: 1, maximum: most, description: `How many days back, up to ${most}. Default ${usual}.` });
const tool = (name, description, properties = {}) => ({ name, description, input_schema: { type: 'object', properties, additionalProperties: false } });

const OUTSIDE_ACCOUNT_TOOLS = [
  tool('get_bank_accounts', `Bank and card balances now, and the money in and out, from the bank feed (Plaid).
Use for: "how much is in the bank?", "what did we spend at SiteOne this month?", "did the deposit land?"`, {
    days: days(365, 30),
    search: { type: 'string', maxLength: 80, description: 'Words in the bank line, such as a store or a person.' },
    direction: { type: 'string', enum: ['in', 'out'], description: 'Money in or money out only.' },
  }),
  tool('get_mercury_account', `The Mercury account: its balance, payments waiting for approval, and recent payments with their status. It cannot send money.
Use for: "did the payroll payment go through?", "what is waiting for my approval in Mercury?"`, { days: days(90, 30) }),
  tool('get_youtube_stats', `Our YouTube channel: views, watch time, likes and new subscribers by day, and how recent videos did.
Use for: "how are our videos doing?", "how many views this month?"`, { days: days(365, 28) }),
  tool('get_local_services_ads_results', `Google Local Services Ads: leads, calls, missed calls, spend and new customers, by area and by service.
Use for: "what are we getting from Google Guaranteed?", "what does an LSA customer cost?"`, { days: days(365, 90) }),
  tool('get_gmail_reputation', `What Gmail thinks of the email we send (Google Postmaster): how often people mark it as spam, and which sender checks fail, for each sending domain.
Use for: "are our emails going to spam?", "is our email set up right?"`, { days: days(30, 7) }),
  tool('get_indexnow_status', `Pages we told search engines about through IndexNow: when each was last accepted, and every page whose last try failed.
Use for: "did the new page get sent to Bing?", "are IndexNow submissions failing?"`, {
    days: days(365, 30),
    search: { type: 'string', maxLength: 200, description: 'Part of the page address.' },
  }),
  tool('get_sticker_mule_orders', `Our newest Sticker Mule orders: number, day, status, shipping and total. It cannot place an order.
Use for: "did the stickers ship?", "what did we pay Sticker Mule last time?"`),
];

const MOST_ROWS = 200;
const dollars = (cents) => Math.round(cents) / 100;
const sinceDate = (back) => etDateString(addETDays(new Date(), -back));
const anywhere = (text) => `%${text.replace(/[\\%_]/g, '\\$&')}%`;
const notSetUp = (what) => ({ configured: false, message: `${what} is not connected to the portal.` });

async function getBankAccounts({ days: back = 30, search, direction }) {
  const { readCashBalances, getStatus } = require('../plaid-sync');
  const rows = db('bank_transactions').where('txn_date', '>=', sinceDate(back)).orderBy('txn_date', 'desc').orderBy('id').limit(MOST_ROWS + 1);
  if (search) rows.whereILike('description', anywhere(search));
  if (direction) rows.where({ direction: direction === 'in' ? 'credit' : 'debit' });
  const [balances, status, found] = await Promise.all([
    readCashBalances(), getStatus(),
    rows.select(db.raw("to_char(txn_date, 'YYYY-MM-DD') as date"), 'account_label', 'description', 'amount', 'direction', 'status'),
  ]);
  return {
    ...balances,
    connections: status.items.map((item) => ({ bank: item.institutionName, status: item.status, last_synced_at: item.lastSyncedAt })),
    transactions: found.slice(0, MOST_ROWS).map((row) => ({
      date: row.date, account: row.account_label, description: row.description, amount: Number(row.amount), direction: row.direction === 'credit' ? 'in' : 'out', matched: row.status,
    })),
    more: found.length > MOST_ROWS,
  };
}

// Mercury can refuse the approval list to a key that may read the account: null then, so the balance still answers.
async function mercuryRequests(client) {
  try {
    return await client.listRequests();
  } catch (err) {
    if (err.kind !== 'auth') throw err;
    return null;
  }
}

async function getMercuryAccount({ days: back = 30 }) {
  const client = require('../mercury-client').createClient();
  if (!client.configured) return notSetUp('Mercury');
  const [balance, requests, payments] = await Promise.all([
    client.getBalance(), mercuryRequests(client), client.listTransactions({ start: sinceDate(back) }),
  ]);
  const since = sinceDate(back);
  return {
    available: dollars(balance.availableCents),
    ...(requests ? {} : { requests_note: 'Mercury does not let this key see payments waiting for approval. Check them in Mercury.' }),
    requests: requests && requests.filter((row) => row.createdAt && etDateString(new Date(row.createdAt)) >= since).slice(0, MOST_ROWS)
      .map((row) => ({ status: row.status, amount: dollars(row.amountCents), memo: row.memo, created_at: row.createdAt })),
    transactions: payments.slice(0, MOST_ROWS).map((row) => ({
      status: row.status, amount: dollars(row.amountCents), direction: row.isOutbound ? 'out' : 'in', memo: row.externalMemo, note: row.note,
      created_at: row.createdAt, posted_at: row.postedAt, failed_at: row.failedAt, returned: row.hasReturn,
    })),
    more: payments.length > MOST_ROWS || requests?.length > MOST_ROWS,
  };
}

async function getYoutubeStats({ days: back = 28 }) {
  const { isYouTubeConfigured, fetchYouTubeChannelStats } = require('../youtube-api');
  if (!isYouTubeConfigured()) return notSetUp('YouTube');
  const stats = await fetchYouTubeChannelStats({ days: back });
  // The client answers `configured: false` for a refusal and for an outage alike, once the keys are there.
  return stats.configured ? stats : { error: 'YouTube did not answer. Try again later, or check its sign-in in Settings > Integrations.' };
}

async function getLocalServicesAdsResults({ days: back = 90 }) {
  const paid = await require('../ads/lsa-paid-leads').loadPaidLeads({ days: back });
  if (!paid) return notSetUp('Local Services Ads');
  const { since, until, weekBudget, total, byArea, byLine } = paid;
  return { since, until, week_budget: weekBudget, total, by_area: byArea, by_service: byLine };
}

async function getGmailReputation({ days: back = 7 }) {
  const { getConfiguredDomains, getComplianceStatus, querySpamStats } = require('../email/postmaster-tools');
  const read = async (domain) => {
    const [checks, spam] = await Promise.all([getComplianceStatus(domain), querySpamStats(domain, { days: back })]);
    const refused = [checks, spam].find((answer) => !answer.ok);
    return {
      domain,
      ...(checks.ok ? { compliant: checks.compliant, failing: checks.failing } : {}),
      ...(spam.ok ? { spam_status: spam.status, latest_spam_rate: spam.latestRate, highest_spam_rate: spam.maxRate, by_day: spam.points } : {}),
      ...(refused ? { not_read: refused.scopeMissing || refused.configured === false ? 'Postmaster access is not connected.' : 'Google did not answer.' } : {}),
    };
  };
  return { domains: await Promise.all(getConfiguredDomains().map(read)), warn_above: 0.001, limit: 0.003 };
}

// A time is saved only when a page is accepted (seo/indexnow-submit.js), so a page whose last try failed is listed whatever its age.
async function getIndexnowStatus({ days: back = 30, search }) {
  const since = addETDays(new Date(), -back);
  const rows = db('content_index_status').where((q) => q.where('indexnow_submitted_at', '>=', since).orWhereNot('indexnow_status', 'ok'))
    .orderByRaw("(indexnow_status <> 'ok') DESC, indexnow_submitted_at DESC NULLS LAST, url").limit(MOST_ROWS + 1);
  if (search) rows.whereILike('url', anywhere(search));
  const found = await rows.select('url', 'indexnow_submitted_at', 'indexnow_status', 'indexnow_last_error', 'indexnow_submit_count');
  const pages = found.slice(0, MOST_ROWS).map((row) => ({
    url: row.url, last_accepted_at: row.indexnow_submitted_at, status: row.indexnow_status, error: row.indexnow_last_error, tries: row.indexnow_submit_count,
  }));
  return { pages, not_accepted: pages.filter((page) => page.status !== 'ok').length, more: found.length > MOST_ROWS };
}

async function getStickerMuleOrders() {
  const stickerMule = require('../procurement/adapters/stickermule');
  if (!stickerMule.configured()) return notSetUp('Sticker Mule');
  const orders = await stickerMule.recentOrders();
  return {
    orders: orders.map((row) => ({
      number: row.number, placed_at: row.placedAt, status: row.state, payment: row.paymentState, shipping: row.shipmentState, total: row.total, currency: row.currency,
    })),
  };
}

const RUN = {
  get_bank_accounts: getBankAccounts,
  get_mercury_account: getMercuryAccount,
  get_youtube_stats: getYoutubeStats,
  get_local_services_ads_results: getLocalServicesAdsResults,
  get_gmail_reputation: getGmailReputation,
  get_indexnow_status: getIndexnowStatus,
  get_sticker_mule_orders: getStickerMuleOrders,
};

async function executeOutsideAccountTool(name, input = {}) {
  const run = Object.hasOwn(RUN, name) ? RUN[name] : null;
  if (!run) return { error: `Unknown tool: ${name}` };
  try {
    return await run(input);
  } catch (err) {
    // The kind only: a database or bank error can echo a row.
    const kind = [err.kind || err.code || err.name || 'error', err.status].filter(Boolean).join(' ');
    logger.error(`[intelligence-bar:outside-accounts] ${name} failed (${kind})`);
    if (err.kind === 'auth') return { error: `Mercury refused the key (HTTP ${err.status}). 401 means the saved key is wrong or was removed. 403 means the key may not read this account.` };
    return { error: 'That account could not be read right now.' };
  }
}

module.exports = { OUTSIDE_ACCOUNT_TOOLS, executeOutsideAccountTool };
