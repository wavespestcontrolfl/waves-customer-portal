/**
 * procurement/siteone-deals-digest.js — weekly "SiteOne deals" admin bell.
 *
 * Monday 8:00 AM ET (scheduler.js) this reads the last 7 days of the contact@
 * Gmail sync (the `emails` table), keeps the mail that looks like a deal from
 * SiteOne or one of the product makers (promos, flyers, early-order programs,
 * rebates, price increases, price-match replies), and rings ONE admin bell that
 * lists each deal with its deadline and the products from our own catalog that
 * it names. Zero deals = no bell, one info line.
 *
 * Stores that email sales (STORE_SENDERS) are read by a stricter rule, isStoreDeal: their
 * newsletters say "deals" and "offers" in every footer. Price Match (dealsForProduct) and the
 * weekly buy list (readLiveDeals, dealsOn) show the live deals on a product. Store mail never
 * gets the paid end-date read below, and is not in SENDER_DOMAINS, which also decides who the
 * inbox robot may block or unsubscribe.
 *
 * A sender must also pass Gmail's SPF/DKIM check for its own domain (a typed From
 * header proves nothing), and quarantined, SPAM, TRASH or spam rows are skipped.
 *
 * Deal tests, deadlines and product names are plain string and regex rules over rows
 * already in the database: $0, no network. One exception, dark behind
 * GATE_SITEONE_DEAL_AI_END_DATE (owner 2026-11-19 "B"): with it on, the scheduled Monday
 * run takes each deal's end date from one Claude Haiku read of the whole email, shown with
 * the email's own words (siteone-deal-end-date.js; at most 20 reads, about $0.04 a week);
 * a read that fails keeps the date-pattern deadline, and the catch-up reruns use the date
 * patterns only (and, with the gate on, leave a bell saved that week as it is). It writes
 * nothing but the bell and, with the gate on, the week's AI-pass claim (one
 * ops_email_send_state row; see claimAiPass).
 *
 * The bell follows docs/admin-notifications.md: it is raised through
 * raiseAdminAlert (headline and why inside the copy rules), and the one-line-
 * per-deal list lives in `detail` ("Show full text" on the bell). One bell per
 * ET week (dedupeKey siteone-deals:<Monday>), rewritten in place when a rerun
 * finds a different list (with the gate on, only by the run that holds the week's
 * AI pass).
 */
const logger = require('../logger');
const { hasAlignedAuth } = require('../email/inbox-hygiene');
const { stripQuotedHistory, NUMERIC_DATE, QUOTE_CHARS } = require('./deal-email-text');
const { addETDays, etWeekStart, etParts, etDateString, parseETDateTime } = require('../../utils/datetime-et');

const WINDOW_DAYS = 7;
const BODY_CHARS = 6000;
// Tags inflate HTML, so the HTML excerpt is wider than the plain-text one.
const HTML_CHARS = BODY_CHARS * 4;
// The most mail one run reads. Anyone can write to the public contact@ address, so the
// query is capped; a run that reaches the cap says so (log + a line in the bell).
const MAX_CANDIDATE_ROWS = 300;
const DEADLINE_MAX_DAYS = 180;
const PROGRAM_MAX_DAYS = 366; // a maker's rebate can run the whole year
const MAX_PRODUCTS = 6;
const SUBJECT_CLIP = 120;
const CAP_NOTE = `Note: only the newest ${MAX_CANDIDATE_ROWS} candidate emails were read; older mail this week may be missing.`;

const SITEONE_DOMAIN = 'siteone.com';
const MAKER_DOMAINS = [
  'basf.com', 'envu.com', 'bayer.com', 'syngenta.com', 'corteva.com', 'fmc.com', 'nufarm.com',
  'albaugh.com', 'mgk.com', 'zoecon.com', 'controlsolutionsinc.com', 'quali-pro.com', 'pbigordon.com',
  'adama.com', 'amvac.com', 'liphatech.com', 'ensystex.com', 'valent.com', 'lesco.com',
];
const SENDER_DOMAINS = [SITEONE_DOMAIN, ...MAKER_DOMAINS];
// Stores whose promo mail we get, by the name the vendors table gives them.
const STORE_SENDERS = { 'domyown.com': 'DoMyOwn', 'sprayerdepot.com': 'Sprayer Depot', 'gemplers.com': 'Gemplers', 'turfsigns.com': 'Turf Signs' };
const STORE_DOMAINS = Object.keys(STORE_SENDERS);
// A store newsletter's sale lines start after its styles and menus.
const STORE_HTML_CHARS = 100000;

// Order, cart, account, support-case and auto-reply mail is never a deal, whatever words it
// carries. A support case notice starts with its case ID, after any RE:/FW: ("Case: CS0012345
// has been updated.", "RE: Case Number: CS0012345", "Case #01234567"). A deal that names a code
// after "case" ("10% off by the case: CS12345XL") stays a deal. Each optional marker takes its
// own trailing spaces, so a run of spaces has one way to match and a long one cannot stall it.
const TRANSACTIONAL_SUBJECT = /invoice|order summary|order has been submitted|order\b.*\bis ready|shopping cart|ewallet|automatic reply|out of office|statement|payment received|password|verify your|^\s*(?:(?:re|fwd?)\s*:\s*)*case\s*(?:(?::\s*)?cs\s*|#\s*|number\s*(?:[:#]\s*)?(?:cs\s*)?)\d{5,}\b/i;

// One entry per kind of deal word. promo/promotion share an entry, and "cash
// discount" is not also counted as "discount", so "two different deal words"
// means two different ideas.
const DEAL_WORDS = [
  /\bpromo(?:tion)?s?\b/i,
  /\bspecials?\b/i,
  /\bflyers?\b/i,
  /\bearly order\b/i,
  /\bEOP\b/i,
  /\brebates?\b/i,
  /\bprice increases?\b/i,
  /\bfloor pric(?:e|es|ing)\b/i,
  /\bcash discounts?\b/i,
  /(?<!cash )\bdiscounts?\b/i,
  /%\s*off\b/i,
  /\bsale\b/i,
  /\btrade[\s-]in\b/i,
  /\bpoints\b/i,
  /\bdeals?\b/i,
  /\boffers?\b/i,
  /\bsavings\b/i,
  /\bprice[\s-]match(?:ing)?\b/i,
];

const dealWordsIn = (text) => DEAL_WORDS.filter((re) => re.test(text)).length;

/** Lowercased domain of an address ("Name <a@b.com>" or "a@b.com"), or ''. */
function senderDomain(address) {
  const raw = String(address || '');
  const inner = raw.match(/<([^<>]*)>/);
  const addr = (inner ? inner[1] : raw).trim().toLowerCase();
  const at = addr.lastIndexOf('@');
  return at === -1 ? '' : addr.slice(at + 1).trim().replace(/[>\s.]+$/, '');
}

/** The listed domain an address belongs to (itself or a subdomain of it), or undefined. */
function listedDomain(address, domains) {
  const d = senderDomain(address);
  return domains.find((base) => d === base || d.endsWith(`.${base}`));
}

/** True for siteone.com, a maker domain, or a subdomain of one. siteone.com.evil.example is not. */
const isDealSenderDomain = (address) => !!listedDomain(address, SENDER_DOMAINS);

const decodeEntities = (s) => s
  .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
  .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'");

/** Plain text of an email: body_text, else body_html with tags removed (line breaks kept). */
function bodyPlainText(email) {
  const text = email?.body_text;
  if (typeof text === 'string' && text.trim()) return text.slice(0, BODY_CHARS);
  const html = typeof email?.body_html === 'string' ? email.body_html : '';
  return decodeEntities(
    html
      .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<br\s*\/?>|<\/(p|div|tr|li|h[1-6])>/gi, '\n')
      .replace(/<[^>]*>/g, ' ')
      .replace(/[ \t]+/g, ' '),
  ).slice(0, BODY_CHARS);
}

// A From header is text the sender typed, and the Gmail sync also stores spam and
// blocked mail, so a deal needs (1) Gmail's own Authentication-Results showing the
// message authenticated as the From domain (the strict reader: Google's authserv-id,
// real method results only; missing or unreadable = no), and (2) a row the sync did
// not quarantine, label SPAM or TRASH, or classify as spam.
const HELD_LABELS = ['SPAM', 'TRASH'];
function labelsOf(email) {
  let labels = email.label_ids; // jsonb array; the driver may hand it over as a string
  if (typeof labels === 'string') {
    try { labels = JSON.parse(labels); } catch { labels = []; }
  }
  return Array.isArray(labels) ? labels : [];
}
const isHeldBack = (email) => !!email.quarantined_at
  || email.classification === 'spam'
  || labelsOf(email).some((label) => HELD_LABELS.includes(label));
const isAuthenticatedSender = (email, domains = SENDER_DOMAINS) => !!listedDomain(email.from_address, domains)
  && hasAlignedAuth(email.authentication_results, senderDomain(email.from_address), { strict: true });

/**
 * Is this email a SiteOne / maker deal? The sender must be on the list AND
 * authenticated as that domain, the row must not be held back, the mail must not be
 * transactional, and the deal-word test must pass: a deal word in the subject, OR
 * one in the body with an attachment, OR two different ones in the body.
 */
function isDealEmail(email) {
  if (!email || !isAuthenticatedSender(email) || isHeldBack(email)) return false;
  if (email.classification === 'vendor_invoice') return false;
  const subject = String(email.subject || '');
  if (TRANSACTIONAL_SUBJECT.test(subject)) return false;
  if (dealWordsIn(subject) > 0) return true;
  const hits = dealWordsIn(bodyPlainText(email));
  return (hits >= 1 && !!email.has_attachments) || hits >= 2;
}

// ---- store sales ------------------------------------------------------------

const AMOUNT_OFF = /(?:\$\s?\d[\d,.]*|\b\d{1,2}\s?%)\s*off\b/i;
// "5% off orders $250+", "$5 OFF Your Next Purchase": good for whatever we buy there.
const WHOLE_ORDER_OFF = new RegExp(`${AMOUNT_OFF.source}\\s+(?:(?:your|all|any|entire|next|first)\\s+)*(?:purchases?|orders?)\\b`, 'i');
// Mail about an order already placed: "Order Confirmation", "Your Order #SO1 Has Shipped!", "Thank you for your order".
const STORE_ORDER_SUBJECT = /\border\s*#|\border (?:number|details|update|status|(?:is|has|was)\b)|\bfor your (?:order|purchase)\b|\bconfirm(?:ed|ation)\b|\breceipt\b|\bshipped\b|\bdelivered\b/i;
// "code BFCM5", "Use Code WINTER5", "COUPON CODE: SAVE10"; in capitals the next word can be a plain one ("CODE BELOW").
const PROMO_CODE = /\b(?:[Cc]ode|CODE|[Cc]oupon|COUPON)(?:\s+(?:[Cc]ode|CODE))?:?\s+(?!(?:CODE|BELOW|INSIDE|WITH|FROM|WHEN|YOUR|THIS)\b)([A-Z0-9]{4,20})\b/g;

const dealText = (email) => `${email.subject || ''}\n${bodyPlainText(email)}`;

/** Is this email a sale at a store we get promos from? It must state an amount off. */
function isStoreDeal(email) {
  const subject = String(email.subject || '');
  return isAuthenticatedSender(email, STORE_DOMAINS) && !isHeldBack(email) && email.classification !== 'vendor_invoice'
    && !TRANSACTIONAL_SUBJECT.test(subject) && !STORE_ORDER_SUBJECT.test(subject) && AMOUNT_OFF.test(dealText(email));
}

const readStoreDeals = async (conn, since, now) => (await candidateEmailQuery(conn, since, now, { domains: STORE_DOMAINS, htmlChars: STORE_HTML_CHARS }))
  .filter(isStoreDeal);

// ---- deadlines -------------------------------------------------------------

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const MONTH_DAY = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b(?:,?\s+(20\d{2})\b)?/gi;
const pad2 = (n) => String(n).padStart(2, '0');
const isoOf = (y, m, d) => `${y}-${pad2(m)}-${pad2(d)}`;
function validYmd(y, m, d) {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}
const dayNumber = (iso) => Math.floor(Date.parse(`${iso}T00:00:00Z`) / 86400000);

/**
 * The earliest explicit date in `text` that falls on or after receivedAt's ET date
 * and within 180 days, as YYYY-MM-DD; null when there is none. Quoted reply
 * history is ignored. A date with no year takes receivedAt's year, or the next
 * year when that date has already passed. Weekday-only phrases give null.
 */
const END_MARKER_BEFORE = /(?:through|thru|ends?(?:\s+on)?|ending|expires?(?:\s+on)?|until|before|valid\s+(?:through|thru|until)|[-–—])\s*$/i;

// With `maxDays`, an end date further out than a deal's 180 days counts too, unless its year had to be guessed as the next one.
function collectDeadlineCandidates(text, receivedAt, { includePastExplicit = false, maxDays = DEADLINE_MAX_DAYS } = {}) {
  const received = receivedAt instanceof Date ? receivedAt : new Date(receivedAt);
  if (!text || Number.isNaN(received.getTime())) return [];
  const today = etDateString(received);
  const todayNum = dayNumber(today);
  const todayYear = Number(today.slice(0, 4));
  const body = stripQuotedHistory(String(text));

  const candidates = [];
  const consider = (month, day, yearText, index) => {
    let year;
    if (yearText) {
      year = yearText.length === 2 ? 2000 + Number(yearText) : Number(yearText);
      if (!validYmd(year, month, day)) return;
    } else {
      year = todayYear;
      if (!validYmd(year, month, day)) return;
      if (dayNumber(isoOf(year, month, day)) < todayNum) {
        year += 1;
        if (!validYmd(year, month, day)) return;
      }
    }
    const iso = isoOf(year, month, day);
    const away = dayNumber(iso) - todayNum;
    const minAway = includePastExplicit && yearText ? -DEADLINE_MAX_DAYS : 0;
    const isEnd = END_MARKER_BEFORE.test(body.slice(Math.max(0, index - 24), index));
    const furthest = isEnd && (yearText || year === todayYear) ? maxDays : DEADLINE_MAX_DAYS;
    if (away >= minAway && away <= furthest) candidates.push({ iso, isEnd });
  };

  for (const m of body.matchAll(MONTH_DAY)) consider(MONTHS[m[1].slice(0, 3).toLowerCase()], Number(m[2]), m[3], m.index);
  for (const m of body.matchAll(NUMERIC_DATE)) consider(Number(m[1]), Number(m[2]), m[3], m.index);
  return candidates;
}

function extractDeadline(text, receivedAt) {
  const dates = collectDeadlineCandidates(text, receivedAt).map((c) => c.iso).sort();
  return dates.length ? dates[0] : null;
}

/**
 * Promotion end date for expiration filtering: prefers explicit end-marker
 * dates (including explicit past years before receipt), else latest offer date.
 */
function extractOfferEndDate(text, receivedAt, { maxDays } = {}) {
  const candidates = collectDeadlineCandidates(text, receivedAt, { includePastExplicit: true, maxDays });
  if (!candidates.length) return null;
  const ended = candidates.filter((c) => c.isEnd).map((c) => c.iso).sort();
  if (ended.length) return ended.at(-1);
  return candidates.map((c) => c.iso).sort().at(-1);
}

// ---- products --------------------------------------------------------------

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function wholeWord(phrase) {
  const body = phrase.trim().split(/\s+/).map(escapeRe).join('\\s+');
  return new RegExp(`(?<![A-Za-z0-9])${body}(?![A-Za-z0-9])`, 'i');
}

const firstTwoWords = (name) => String(name || '').trim().split(/\s+/).slice(0, 2).join(' ');
function sharesFirstTwo(name, catalog) {
  const own = firstTwoWords(name).toLowerCase();
  return catalog.some((other) => String(other || '').trim() !== name && firstTwoWords(other).toLowerCase() === own);
}
function phrasesFor(name, catalog) {
  const firstTwo = firstTwoWords(name);
  return firstTwo.length >= 6 && firstTwo.length < name.length && !sharesFirstTwo(name, catalog) ? [name, firstTwo] : [name];
}

/**
 * Catalog product names that `text` names: whole-word, case-insensitive, by full
 * name (4+ chars) or by its first two words (6+ chars together, "Taurus SC 1 gal"
 * -> "Taurus SC"). Unique original names, at most six. With `catalog` (every product name),
 * two first words that another product shares ("LESCO T-Storm") name neither of them.
 */
function matchProducts(text, productNames, { limit = MAX_PRODUCTS, catalog = [] } = {}) {
  const haystack = String(text || '');
  const found = [];
  for (const raw of productNames || []) {
    const name = String(raw || '').trim();
    if (name.length < 4 || found.includes(name)) continue;
    if (phrasesFor(name, catalog).some((p) => wholeWord(p).test(haystack))) {
      found.push(name);
      if (limit && found.length >= limit) break;
    }
  }
  return found;
}

// ---- the weekly run --------------------------------------------------------

const clip = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length <= n ? t : `${t.slice(0, n - 1).trimEnd()}…`;
};

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function shortDate(date) {
  const p = etParts(date);
  return `${MONTH_NAMES[p.month - 1]} ${p.day}`;
}

/**
 * The deadline part of a line. `aiRead` is the AI end-date read ({ endDate, quote,
 * priceIncrease }; endDate null = the email states no end; priceIncrease = endDate is the day
 * a new price starts, so the line says "price rises", not "ends"), absent when the gate is off
 * or the read failed; then the date patterns decide, as they always have.
 */
function deadlineNote(email, received, aiRead) {
  if (aiRead?.endDate) {
    const [year, month, day] = aiRead.endDate.split('-').map(Number);
    const sameYear = year === etParts(received).year;
    const what = aiRead.priceIncrease === true ? 'price rises' : 'ends';
    return `${what} ${MONTH_NAMES[month - 1]} ${day}${sameYear ? '' : `, ${year}`} ("${clip(aiRead.quote, QUOTE_CHARS)}")`;
  }
  if (aiRead) return 'deadline not stated';
  const deadline = extractDeadline(`${email.subject || ''}\n${bodyPlainText(email)}`, received);
  return `deadline ${deadline || 'not stated'}`;
}

function dealLine(email, products, aiRead) {
  const received = new Date(email.received_at);
  const who = clip(email.from_name, 60) || clip(email.from_address, 80);
  return [
    shortDate(received),
    who,
    clip(email.subject, SUBJECT_CLIP) || '(no subject)',
    deadlineNote(email, received, aiRead),
    `your products: ${matchProducts(`${email.subject || ''}\n${bodyPlainText(email)}`, products).join(', ') || 'none named'}`,
  ].join(' · ');
}

/**
 * The candidate rows, narrowed in SQL so a mail flood to the public contact@ address
 * cannot load unbounded bodies into the worker. Every filter here is a SUPERSET of what
 * the JS checks accept (sender domain by substring, a coarse dkim/spf pass, rows not
 * obviously held back); isDealEmail stays the authority. Bodies come back as bounded
 * excerpts under their own column names. label_ids is jsonb; jsonb_exists, never the
 * "?" operator, which knex reads as a binding.
 */
function candidateEmailQuery(conn, since, now, { domains = SENDER_DOMAINS, htmlChars = HTML_CHARS } = {}) {
  return conn('emails')
    .select(
      'id', 'from_address', 'from_name', 'subject', 'has_attachments', 'received_at', 'classification',
      'authentication_results', 'label_ids', 'quarantined_at',
      conn.raw('left(body_text, ?) as body_text', [BODY_CHARS]),
      conn.raw('left(body_html, ?) as body_html', [htmlChars]),
    )
    .where('received_at', '>=', since)
    .where('received_at', '<', now)
    .where((qb) => { for (const domain of domains) qb.orWhere('from_address', 'ilike', `%${domain}%`); })
    .where((qb) => qb.where('authentication_results', 'ilike', '%dkim=pass%').orWhere('authentication_results', 'ilike', '%spf=pass%'))
    .whereNull('quarantined_at')
    .whereRaw("COALESCE(classification, '') NOT IN ('spam', 'vendor_invoice')")
    .whereRaw("NOT jsonb_exists(COALESCE(label_ids::jsonb, '[]'::jsonb), ?)", ['SPAM'])
    .whereRaw("NOT jsonb_exists(COALESCE(label_ids::jsonb, '[]'::jsonb), ?)", ['TRASH'])
    .orderBy('received_at', 'desc')
    .limit(MAX_CANDIDATE_ROWS);
}

// ---- live deals for a product (Price Match, the weekly buy list) ---------------

const DEAL_DAYS = 30;
const NO_END_DAYS = 14; // a deal that states no end counts this long
const PRICE_MATCH_SUBJECT = /\bprice[\s-]match/i; // Mark's own answers: the owner's list has those

function toLiveDeal(email, { maxDays } = {}) {
  const text = dealText(email);
  const store = STORE_SENDERS[listedDomain(email.from_address, STORE_DOMAINS)];
  return {
    text,
    store: store || (listedDomain(email.from_address, [SITEONE_DOMAIN]) ? 'SiteOne' : clip(email.from_name, 60) || senderDomain(email.from_address)),
    subject: clip(email.subject, SUBJECT_CLIP), receivedOn: etDateString(new Date(email.received_at)), endsOn: extractOfferEndDate(text, email.received_at, { maxDays }),
    codes: [...new Set([...text.matchAll(PROMO_CODE)].map((m) => m[1]))], wholeOrder: Boolean(store) && WHOLE_ORDER_OFF.test(text),
  };
}

/** Every deal email that is live now, newest first. Read once, then ask dealsOn about each product. */
async function readLiveDeals({ conn, now = new Date() }) {
  const since = addETDays(now, -DEAL_DAYS);
  const suppliers = await candidateEmailQuery(conn, since, now); // one after the other: the buy list reads inside a savepoint
  const shops = await readStoreDeals(conn, since, now);
  const states = (email) => dealWordsIn(String(email.subject || '')) > 0 || AMOUNT_OFF.test(dealText(email));
  const offered = suppliers.filter((email) => isDealEmail(email) && !PRICE_MATCH_SUBJECT.test(email.subject || '') && states(email));
  const [today, noEndSince] = [etDateString(now), etDateString(addETDays(now, -NO_END_DAYS))];
  const isLive = ({ endsOn, receivedOn }) => (endsOn ? endsOn >= today : receivedOn >= noEndSince);
  return [...offered, ...shops].sort((a, b) => new Date(b.received_at) - new Date(a.received_at)).map((email) => toLiveDeal(email)).filter(isLive);
}

/**
 * The deal mail of SiteOne, the makers and `extraSenders` since a day, newest first, for the Rebates list
 * (price-scan/rebate-sources.js). The same sender proof and held-back rules as the bell.
 */
async function readMakerPrograms({ conn, now, since, extraSenders = [] }) {
  const domains = [...SENDER_DOMAINS, ...extraSenders];
  return (await candidateEmailQuery(conn, since, now, { domains }))
    .filter((email) => isAuthenticatedSender(email, domains) && !isHeldBack(email) && !TRANSACTIONAL_SUBJECT.test(email.subject || ''))
    .map((email) => ({ ...toLiveDeal(email, { maxDays: PROGRAM_MAX_DAYS }), receivedAt: email.received_at }));
}

/**
 * The live deals about a product: an email that names it (any of `names`), or a store's offer on
 * a whole order when that store is one of `stores`. An email can name a product that is not
 * itself on sale, and its codes are untested: this says what to look at, never a saving.
 */
function dealsOn(liveDeals, { names, stores, catalog }) {
  const sold = new Set(stores.map((store) => store.toLowerCase()));
  return liveDeals
    .map(({ text, ...deal }) => ({ ...deal, namesItem: matchProducts(text, names, { catalog }).length > 0 }))
    .filter((deal) => deal.namesItem || (deal.wholeOrder && sold.has(deal.store.toLowerCase())));
}

const dealsForProduct = async (item, opts) => dealsOn(await readLiveDeals(opts), item);

// ---- the week's paid AI pass -----------------------------------------------
// With the gate on, the Monday run claims the ET week's AI pass before the first model call:
// one ops_email_send_state row (the job markers' table; no new table), stamped only when its
// stamp is older than this ET week's Monday 00:00. A second Monday run that week (a deploy-
// overlap tick that waited out the first one's lock) finds the claim taken and keeps the date
// patterns, so a week pays for one pass at most. A claim that cannot be written pays nothing.
// Either way that run leaves a bell already saved this week as it is (see runSiteOneDealsDigest).
// `key` is for the Postgres test only, so its cleanup never touches the live claim.
const AI_PASS_KEY = 'siteone-deal-end-date-pass';

async function claimAiPass(conn, now, key = AI_PASS_KEY) {
  try {
    const claimed = await conn.raw(
      `INSERT INTO ops_email_send_state (email_key, last_sent_at, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (email_key) DO UPDATE SET last_sent_at = EXCLUDED.last_sent_at, updated_at = EXCLUDED.updated_at
       WHERE ops_email_send_state.last_sent_at IS NULL OR ops_email_send_state.last_sent_at < ?
       RETURNING email_key`,
      [key, now, now, parseETDateTime(`${etWeekStart(now)}T00:00`)],
    );
    if (claimed?.rows?.length) return true;
    logger.info('[siteone-deals] end dates: this week\'s AI pass already ran; date patterns kept');
  } catch (err) {
    logger.warn(`[siteone-deals] end dates not read by AI: weekly claim not written: ${err.message}`);
  }
  return false;
}

/**
 * Scans the last 7 days of mail, rings ONE bell when there are deals.
 * `notify` has raiseAdminAlert's shape (category, spec, opts); tests pass a fake.
 * `aiEndDates: true` is the scheduled Monday run only (scheduler.js): it alone may pay
 * for the AI end-date reads, so a catch-up after a failed save or a restart pays nothing
 * again and the week's reads stay at one run's cap.
 * Returns { scanned, deals, notified }.
 */
async function runSiteOneDealsDigest({ now = new Date(), db, notify, aiEndDates = false } = {}) {
  const conn = db || require('../../models/db');
  const raise = notify || ((...args) => require('../admin-alert-compose').raiseAdminAlert(...args));
  const since = new Date(now.getTime() - WINDOW_DAYS * 86400000);

  const rows = await candidateEmailQuery(conn, since, now);
  const capped = rows.length >= MAX_CANDIDATE_ROWS;
  if (capped) logger.warn(`[siteone-deals] candidate cap of ${MAX_CANDIDATE_ROWS} emails reached; older mail this week was not read`);
  const scanned = rows.length;
  const deals = [...rows.filter(isDealEmail), ...await readStoreDeals(conn, since, now)]
    .sort((a, b) => new Date(b.received_at) - new Date(a.received_at));

  if (!deals.length) {
    logger.info(`[siteone-deals] ${scanned} emails scanned, no deals this week`);
    return { scanned, deals: 0, notified: false };
  }

  let productNames = [];
  try {
    productNames = (await conn('products_catalog').where({ active: true }).select('name')).map((r) => r.name);
  } catch (err) {
    logger.warn(`[siteone-deals] product names not read: ${err.message}`);
  }

  // Gate off: no model call, every line keeps its date-pattern deadline, and a rerun rewrites
  // the week's bell as it does today. Gate on: only the scheduled Monday run that holds this ET
  // week's AI pass reads, and only it may rewrite a bell saved this week. Any other run (a
  // catch-up after a run that saved its bell but not its job_health stamp, a duplicate Monday
  // run, a claim that failed) makes no model call and adds a bell only when none was saved, so
  // the AI dates a paid pass saved stay.
  let endDates = new Map();
  let keepSavedBell = false;
  if (require('../../config/feature-gates').siteOneDealAiEndDateLive?.() === true) {
    if (aiEndDates === true && await claimAiPass(conn, now)) endDates = await require('./siteone-deal-end-date').readDealEndDates(conn, deals.filter(isDealEmail));
    else keepSavedBell = true;
  }

  const dedupeKey = `siteone-deals:${etWeekStart(now)}`;
  const count = deals.length;
  const result = await raise('system', {
    area: 'Inventory',
    action: `review ${count} supplier ${count === 1 ? 'deal' : 'deals'} this week`,
    why: 'Supplier emails with promos, rebates or price changes; details are in the full text.',
    severity: 'needs-you',
    link: '/admin/communications#tab=email',
    subject: { type: 'check', id: dedupeKey },
    doneWhen: 'deals_reviewed',
    who: 'person',
  }, {
    // 'system' alone is suppressed under the bell policy; a deal list is a handoff.
    bell: true,
    detail: [...deals.map((e) => dealLine(e, productNames, endDates.get(e.id))), ...(capped ? [CAP_NOTE] : [])].join('\n'),
    dedupeKey,
    refreshOnDedupe: !keepSavedBell,
    metadata: { source: 'siteone-deals-digest', dealCount: count, emailIds: deals.map((e) => e.id) },
  });
  // The notification service resolves null when it could not save the row.
  if (!result) throw new Error('SiteOne deals bell was not saved');
  logger.info(`[siteone-deals] ${scanned} emails scanned, ${count} deals, bell sent`);
  return { scanned, deals: count, notified: true };
}

// ---- missed-tick catch-up --------------------------------------------------
// The Monday 8:00 tick (scheduler.js) can be lost: a deploy restart on that minute,
// or node-cron dropping a tick while the event loop is busy. The cron-lock records
// every finished run of the wrapped job in job_health.last_success_at, so "did this
// week's digest run" is that stamp being on or after this ET week's Monday. No new
// table. The bell's own dedupeKey (siteone-deals:<Monday>) still blocks a second bell.
const JOB_NAME = 'siteone-deals-digest';
const TICK_TIME = '08:00';

/** The instant this ET week's Monday tick is scheduled for: the end of the 7-day window. */
const scheduledTickFor = (now) => parseETDateTime(`${etWeekStart(now)}T${TICK_TIME}`);

/**
 * True when this ET week's digest has NOT finished yet. THROWS when job_health cannot
 * be read. Code that runs under the job lock must use this form: a resolved callback is
 * recorded by runExclusive as a successful run, so a read failure answered as "already
 * ran" would stamp last_success_at with nothing digested and hide the week from the
 * next catch-up tick.
 */
async function readWeekMissing({ now = new Date(), db } = {}) {
  const conn = db || require('../../models/db');
  const row = await conn('job_health').where({ job_name: JOB_NAME }).first('last_success_at');
  const weekStartMs = parseETDateTime(`${etWeekStart(now)}T00:00`).getTime();
  const ranMs = row?.last_success_at ? new Date(row.last_success_at).getTime() : NaN;
  return !(Number.isFinite(ranMs) && ranMs >= weekStartMs);
}

/**
 * Pre-lock form for the cron tick: a read failure answers false (skip, take no lock,
 * record nothing; the next tick tries again), so a database blip never makes a second run.
 */
async function weekIsMissing(opts = {}) {
  try {
    return await readWeekMissing(opts);
  } catch (err) {
    logger.warn(`[siteone-deals] catch-up check could not read job_health: ${err.message}`);
    return false;
  }
}

/**
 * Catch-up run. Reads the SAME 7-day window the Monday tick would have: it is
 * pinned to Monday 8:00 ET, not to the moment the catch-up fires. Mail that
 * arrives after Monday 8:00 falls in next week's window, so nothing is lost.
 * Meant to run inside runExclusive(JOB_NAME); it checks again under that lock, so
 * a tick that finished while this one waited for the lock is not run twice. That
 * second read throws on failure (see readWeekMissing), so the run is recorded as failed.
 * It never asks for AI end dates (no aiEndDates): the Monday run may already have paid
 * for them, so this bell keeps the date-pattern deadlines. With the gate on it adds a bell
 * only when none was saved this week: a Monday run that saved its bell but stopped before
 * job_health recorded the run keeps its AI dates.
 */
async function runSiteOneDealsCatchUp({ now = new Date(), db, notify } = {}) {
  if (!(await readWeekMissing({ now, db }))) return { skipped: 'already_ran' };
  return runSiteOneDealsDigest({ now: scheduledTickFor(now), db, notify });
}

module.exports = {
  weekIsMissing, runSiteOneDealsCatchUp, scheduledTickFor,
  runSiteOneDealsDigest, isDealEmail, extractDeadline, extractOfferEndDate, matchProducts, isDealSenderDomain, isStoreDeal, dealsForProduct, readLiveDeals, dealsOn, readMakerPrograms,
  candidateEmailQuery, MAX_CANDIDATE_ROWS, BODY_CHARS, HTML_CHARS, claimAiPass, AI_PASS_KEY,
};
