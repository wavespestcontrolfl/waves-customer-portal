#!/usr/bin/env node
'use strict';

/**
 * Builds server/services/intelligence-bar/claude-open-reads.json: the admin
 * screen reads the owner may open besides the hand-reviewed catalog: on the full
 * Claude key (owner 2026-12-28, "Yes." to opening the remaining admin screens)
 * and in the Intelligence Bar on the owner login (owner "Yes." 2026-12-30).
 * The office and technician logins never see this list.
 *
 * A GET is on it when the catalog's own scan (build-ib-admin-read-catalog.js)
 * follows the whole handler chain and finds no write, no outside or paid
 * service, no file or signed file link and nothing that makes a customer link.
 * A credential-looking name does not keep a screen out here: secrets are taken
 * out of every answer instead (signed-link-redaction.js, money-number-redaction.js).
 *
 * claude-read-by-hand.json adds the screens the scan stops on that were read to the end by hand (owner "Yes" 2026-12-30).
 * Each row keeps what the scan showed that day (`seen`) and why that is only a look-up (`why`). Anything new the scan
 * shows on that screen shuts it again until someone reads it.
 *
 * Run `npm run claude:open-reads` to add new screens. `--check` (on every push,
 * push-tests.yml) and claude-open-reads.test.js fail only when a listed screen
 * stopped being a plain read, never because a new admin route is missing here.
 */
const fs = require('fs');
const path = require('path');
const scan = require('./build-ib-admin-read-catalog');
const rules = require('../server/utils/admin-read-rules');
const READ_SCREENS = require('./claude-read-by-hand.json');

const OUT_FILE = path.join(__dirname, '../server/services/intelligence-bar/claude-open-reads.json');
// `outside_service:llm-cost` is a match on that file's name: its price maths reads our own tables. The price pull in the
// same file writes them, so a screen that reached it would still show `write:` and stay shut.
const SOFT_SIGNAL_RE = /^(credential_|effect_call:|outside_service:llm-cost$)/;
const MAKES_LINK_RE = /^credential_link:(mint|issue|sign)[A-Z]/;
// Query-builder calls the scan reports beside the real req.query keys.
const NOT_A_FILTER_RE = /^(where\w*|orderBy\w*|select|clone|raw|trim|forUpdate)$/;
// Calls the scan cannot follow, each read by hand: list checks on a constant, UTC date parts, files shipped with the
// app, the sign-in check, the 60-second answer cache, savepoints around a read, address and price-row helpers, logging,
// the text searches that turn an HTML email into text, the AI job list's own settings, the draft scores' tally, the pool
// list's own address key, the newest count on each truck, rounding, and the date parts behind it.
const READ_BY_HAND = [
  /#[A-Z][A-Z0-9_]*\.(includes|has|find|filter|some|every|map|get|indexOf)$/, /\.getUTC(Milliseconds|Seconds)$/,
  /#fs\.(readFileSync|readdirSync|existsSync)$/, /^middleware\/admin-auth\.js#jwt\.verify$/,
  /^routes\/admin-dashboard\.js#middleware dashboardCache$/, /^utils\/savepoint-read\.js#(query|fn|transactionQueues\.delete)$/,
  /^services\/estimate-result-container\.js#hasPricedLines$/, /^services\/estimate-property-linkage\.js#(normalizeZip|stripUnitDesignators)$/,
  /^middleware\/staff-call-recording-privacy\.js#json$/, /^middleware\/technician-scope\.js#require\.(info|warn)$/,
  /^services\/newsletter-proof\.js#(bareEnd|closeAt|marker|ends\.<dynamic>)$/,
  /^services\/model-switchboard\.js#(lane\.geminiFoldsSystem|ref\.(allowed|fallbackModel))$/, /^routes\/admin-agents\.js#bucket$/,
  /^services\/prospects\/pool-customers\.js#keyOf$/, /^services\/truck-stock\.js#conn\.distinctOn$/,
  /^services\/inventory-units\.js#(toPrecision|positiveUnitWeightOz \(depth limit\))$/, /^utils\/datetime-et\.js#(etParts|etDateString) \(depth limit\)$/,
];

// Pricing > Margins and its Price check (owner "Yes, let Claude read these two screens." 2026-12-30). Both add up our own
// tables. The scan stops early on them, so each was read to the end by hand on that day: `twilio` is only the check on
// whose phone is the owner's, the SiteOne file only its list of products by service, and the transaction is read only.
// `stripe-gap-guard` (read 2027-01-01) is only its list of payment methods that are not Stripe, for the card fees (visit-fees.js).
// `margins/trend` (read 2027-01-02) is the same read of the same tables by month.
// A write or any other outside service in the part the scan sees still shuts them.
const MARGIN_SCREENS = new Set(['/admin/job-costs/margins', '/admin/job-costs/margins/price-check', '/admin/job-costs/margins/trend']);
const MARGIN_SIGNAL_RE = /^(outside_service:(twilio|tech-scorecard-siteone-use|accounting\/stripe-gap-guard)|write:transaction)$/;

const isMarginRead = (verdict, endpoint) => MARGIN_SCREENS.has(endpoint) && Array.isArray(verdict.signals)
  && verdict.signals.every(signal => SOFT_SIGNAL_RE.test(signal) || MARGIN_SIGNAL_RE.test(signal));
function isPlainRead(verdict, endpoint = null) {
  if (isMarginRead(verdict, endpoint)) return true;
  if (!Array.isArray(verdict.signals)) return false;
  const seen = READ_SCREENS[endpoint]?.seen || [];
  return verdict.signals.every(signal => (SOFT_SIGNAL_RE.test(signal) && !MAKES_LINK_RE.test(signal)) || seen.includes(signal))
    && verdict.unresolved.every(call => READ_BY_HAND.some(known => known.test(call)) || seen.includes(call));
}

const endpointOf = route => `/${scan.uniqueParamNames(rules.splitPath(route.full)).join('/')}`;

// Could a request for `segments` land on this route?
function mayAnswer(route, segments) {
  const own = rules.splitPath(route.full);
  return own.length === segments.length && own.every((seg, i) => rules.routeSegmentIsWild(seg)
    || (!rules.isParam(segments[i]) && seg.toLowerCase() === segments[i].toLowerCase()));
}

// Express gives a request to the first route that fits, so one written later in the same file never sees what `route` takes,
// unless `route` can pass it on: a check with no handler of its own (`router.get(path, requireAdmin)`), or a bare `next()`.
// `sendCharts(...)` makes a handler that always answers.
const HANDS_ON_RE = /\bnext\(\s*(['"]route['"]\s*)?\)/;
function answersItself(route) {
  const handler = route.route.args.at(-1);
  if (handler?.callee?.name === 'sendCharts') return true;
  if (!handler?.body) return false;
  return !HANDS_ON_RE.test(fs.readFileSync(path.resolve(__dirname, '..', route.file), 'utf8').slice(handler.start, handler.end));
}
const hiddenBy = (route, other) => other.file === route.file && other.line > route.line && !/[*?()+]/.test(route.full) && answersItself(route);

// Filters the scan cannot see, because the handler hands its whole query to something else: `period` in sendCharts, the
// names in the file's own Joi schema, or a service's list of names (listSchema, payroll-pay-lines.js).
const FILTERS_BY_HAND = { '/admin/payroll/pay-lines': ['status', 'technicianId'] };
function filtersHandedOn(route) {
  const handler = route.route.args.at(-1);
  if (handler?.callee?.name === 'sendCharts') return ['period'];
  const source = fs.readFileSync(path.resolve(__dirname, '..', route.file), 'utf8');
  const schema = /\b(\w+)\.validate\(\s*req\.query\b/.exec(source.slice(handler?.start, handler?.end))?.[1];
  const names = schema && new RegExp(`const ${schema} = Joi\\.object\\(\\{([\\s\\S]*?)\\}\\)`).exec(source)?.[1];
  return [...(names || '').matchAll(/(\w+): Joi\b/g)].map(match => match[1]);
}

// Other routes a parameter value could spell (`/x/:key` and `/x/export`): the reader refuses a value that lands on one.
function blockedBy(segments, table) {
  return [...new Set(table.map(route => route.full).filter((full) => {
    const own = rules.splitPath(full);
    return own.length === segments.length && own.some((seg, i) => rules.isParam(segments[i]) && !rules.routeSegmentIsWild(seg))
      && own.every((seg, i) => rules.routeSegmentIsWild(seg) || rules.isParam(segments[i]) || seg.toLowerCase() === segments[i].toLowerCase());
  }))].sort();
}

function buildOpenReads({ routes = scan.routeTable(), reviewed = scan.loadReviewed() } = {}) {
  const { table, opaqueMounts } = routes;
  const judged = new Map(table.map(route => [route, scan.judgeRoute(route, reviewed, opaqueMounts)]));
  const isOpen = route => isPlainRead(judged.get(route), endpointOf(route));
  const listed = new Map();
  for (const route of table) {
    const segments = scan.uniqueParamNames(rules.splitPath(route.full));
    const endpoint = `/${segments.join('/')}`;
    const answering = table.filter(other => mayAnswer(other, segments) && !hiddenBy(route, other));
    if (listed.has(endpoint) || rules.denyReason(endpoint) || !answering.every(isOpen)) continue;
    const seen = answering.flatMap(other => [...judged.get(other).queryKeys, ...filtersHandedOn(other)]);
    const query = [...new Set([...seen, ...(FILTERS_BY_HAND[endpoint] || [])])].filter(key => !NOT_A_FILTER_RE.test(key)).sort();
    listed.set(endpoint, { endpoint, blocked: blockedBy(segments, table), query });
  }
  return [...listed.values()].sort((a, b) => (a.endpoint < b.endpoint ? -1 : 1));
}

// Listed screens whose row no longer matches the code.
function staleReads(entries = buildOpenReads()) {
  const now = new Map(entries.map(entry => [entry.endpoint, JSON.stringify(entry)]));
  return JSON.parse(fs.readFileSync(OUT_FILE, 'utf8')).filter(entry => now.get(entry.endpoint) !== JSON.stringify(entry)).map(entry => entry.endpoint);
}

if (require.main === module && process.argv.includes('--check')) {
  const stale = staleReads();
  if (stale.length) {
    console.error(`These screens changed and the list Claude may open is out of date: ${stale.join(', ')}\nRun: npm run claude:open-reads, and commit the result.`);
    process.exit(1);
  }
} else if (require.main === module) {
  const entries = buildOpenReads();
  fs.writeFileSync(OUT_FILE, `[\n${entries.map(entry => `  ${JSON.stringify(entry)}`).join(',\n')}\n]\n`);
  console.log(`Wrote ${entries.length} screens to ${path.relative(process.cwd(), OUT_FILE)}`);
}

module.exports = { answersItself, buildOpenReads, isPlainRead, staleReads, OUT_FILE };
