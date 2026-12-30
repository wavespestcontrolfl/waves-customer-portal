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
 * Run `npm run claude:open-reads` to add new screens. claude-open-reads.test.js
 * fails only when a listed screen stopped being a plain read, never because a
 * new admin route is missing here.
 */
const fs = require('fs');
const path = require('path');
const scan = require('./build-ib-admin-read-catalog');
const rules = require('../server/utils/admin-read-rules');

const OUT_FILE = path.join(__dirname, '../server/services/intelligence-bar/claude-open-reads.json');
// `outside_service:llm-cost` is a match on that file's name: its price maths reads our own tables. The price pull in the
// same file writes them, so a screen that reached it would still show `write:` and stay shut.
const SOFT_SIGNAL_RE = /^(credential_|effect_call:|outside_service:llm-cost$)/;
const MAKES_LINK_RE = /^credential_link:(mint|issue|sign)[A-Z]/;
// Query-builder calls the scan reports beside the real req.query keys.
const NOT_A_FILTER_RE = /^(where\w*|orderBy\w*|select|clone|raw|trim)$/;
// Calls the scan cannot follow, each read by hand: list checks on a constant, UTC date parts, files shipped with the
// app, the sign-in check, the 60-second answer cache, savepoints around a read, address and price-row helpers, logging,
// the text searches that turn an HTML email into text, the AI job list's own settings, the draft scores' tally, the pool
// list's own address key.
const READ_BY_HAND = [
  /#[A-Z][A-Z0-9_]*\.(includes|has|find|filter|some|every|map|get|indexOf)$/, /\.getUTC(Milliseconds|Seconds)$/,
  /#fs\.(readFileSync|readdirSync|existsSync)$/, /^middleware\/admin-auth\.js#jwt\.verify$/,
  /^routes\/admin-dashboard\.js#middleware dashboardCache$/, /^utils\/savepoint-read\.js#(query|fn|transactionQueues\.delete)$/,
  /^services\/estimate-result-container\.js#hasPricedLines$/, /^services\/estimate-property-linkage\.js#(normalizeZip|stripUnitDesignators)$/,
  /^middleware\/staff-call-recording-privacy\.js#json$/, /^middleware\/technician-scope\.js#require\.(info|warn)$/,
  /^services\/newsletter-proof\.js#(bareEnd|closeAt|marker|ends\.<dynamic>)$/,
  /^services\/model-switchboard\.js#(lane\.geminiFoldsSystem|ref\.(allowed|fallbackModel))$/, /^routes\/admin-agents\.js#bucket$/,
  /^services\/prospects\/pool-customers\.js#keyOf$/,
];

const isPlainRead = verdict => Array.isArray(verdict.signals)
  && verdict.signals.every(signal => SOFT_SIGNAL_RE.test(signal) && !MAKES_LINK_RE.test(signal))
  && verdict.unresolved.every(call => READ_BY_HAND.some(known => known.test(call)));

// Could a request for `segments` land on this route?
function mayAnswer(route, segments) {
  const own = rules.splitPath(route.full);
  return own.length === segments.length && own.every((seg, i) => rules.routeSegmentIsWild(seg)
    || (!rules.isParam(segments[i]) && seg.toLowerCase() === segments[i].toLowerCase()));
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
  const listed = new Map();
  for (const route of table) {
    const segments = scan.uniqueParamNames(rules.splitPath(route.full));
    const endpoint = `/${segments.join('/')}`;
    const answering = table.filter(other => mayAnswer(other, segments));
    if (listed.has(endpoint) || rules.denyReason(endpoint) || !answering.every(other => isPlainRead(judged.get(other)))) continue;
    const query = [...new Set(answering.flatMap(other => judged.get(other).queryKeys))].filter(key => !NOT_A_FILTER_RE.test(key)).sort();
    listed.set(endpoint, { endpoint, blocked: blockedBy(segments, table), query });
  }
  return [...listed.values()].sort((a, b) => (a.endpoint < b.endpoint ? -1 : 1));
}

if (require.main === module) {
  const entries = buildOpenReads();
  fs.writeFileSync(OUT_FILE, `[\n${entries.map(entry => `  ${JSON.stringify(entry)}`).join(',\n')}\n]\n`);
  console.log(`Wrote ${entries.length} screens to ${path.relative(process.cwd(), OUT_FILE)}`);
}

module.exports = { buildOpenReads, isPlainRead, OUT_FILE };
