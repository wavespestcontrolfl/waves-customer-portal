/**
 * The word list (the transcriber's `prompt`) for general staff dictation
 * (routes/tech-dictation.js, GATE_SERVER_DICTATION).
 *
 * Built ONLY from our own records, never from text the client sends: the
 * customer the request names (by id), the active technicians, the product
 * catalog (the same source and aliases Fast Complete voice fill primes with),
 * the service catalog, and the pest and lawn words the codebase already keeps.
 * The transcriber only uses it as a spelling hint.
 *
 * The prompt is capped at the voice-fill transcriber's own limit. When the
 * lists do not all fit, the earlier section wins: the named customer, then
 * technicians, then products, then services, then pest and lawn words. Each
 * section also has its own ceiling so a long product list cannot push out the
 * sections below it.
 *
 * buildDictationHints adds "Customers who may be named" right after the
 * named customer: the customer on screen, customers with a visit today or tomorrow, customers
 * who texted or called in the last 48 hours, then recently updated active customers; full
 * names, "First Last". Products shrink to make room (the 1800-character cap does not move).
 * A technician login gets the first group for its OWN stops only; the texts, calls and
 * recent-customer groups are office reads and stay admin-only. The list is cached 5 minutes
 * per (login scope, ET day); the on-screen customer is added per request. The on-screen
 * customer's first name, then the same names' surnames, come back as `keywords` for the
 * transcriber's keywords[] hint.
 *
 * It also returns `recordName` (the on-screen customer's first and last name) for
 * respellRecordName (utils/name-spelling.js), which puts the record's spelling back on a listed
 * spelling of that customer's first name in the transcript.
 *
 * Nothing here is logged. Names never leave the transcription call.
 */
const db = require('../models/db');
const logger = require('./logger');
const { STT_HINTS } = require('../config/transcription-vocabulary');
const {
  classifyVisitDomain,
  shortSpokenProductNames,
  pickContextTerms,
  getDictationWordBankSnapshot,
} = require('./dictation-word-bank');

// Same ceiling as the voice-fill transcriber's prompt (benchmarked 2026-10-03).
const PROMPT_MAX_CHARS = 1800;
const INTRO = 'Dictated by Waves Pest Control staff (pest control and lawn care, Southwest Florida).';
// Own ceiling per section, in characters of the list itself (the label is extra).
const SECTION_CAPS = Object.freeze({ customer: 150, technicians: 300, products: 750, services: 300, terms: 450 });
// The product list gives up room for the customer names.
const NAMES_SECTION_CAPS = Object.freeze({ ...SECTION_CAPS, products: 400, customers: 350 });
const NAME_MAX_CHARS = 60;
// Live visit statuses the route list counts (a finished or cancelled stop is not "on the route").
const LIVE_VISIT_STATUSES = Object.freeze(['pending', 'confirmed', 'en_route', 'on_site']);
const NAME_CACHE_TTL_MS = 5 * 60 * 1000;
const NAME_CACHE_MAX_ENTRIES = 100;
const RECENT_CONTACT_HOURS = 48;
const NAME_ROWS = Object.freeze({ visits: 40, contacts: 30, recent: 40 });
const KEYWORD_MAX = 50;
// Voice-fill idioms that mean nothing outside a visit sheet.
const SHEET_IDIOMS = new Set(['no wait', 'same as last time']);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One name as it may sit in a comma list: no control characters, quotes or commas, bounded. */
function cleanName(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[,;:"`<>{}[\]\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NAME_MAX_CHARS)
    .trim();
}

/** Distinct, cleaned names (case-insensitive), order kept. */
function uniqueNames(values) {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    const name = cleanName(value);
    const key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

/** The leading names that fit in `limit` characters of a ", "-joined list (same rule as fitList). */
function fitNames(names, limit) {
  const kept = [];
  let length = 0;
  for (const name of names) {
    const next = length + (kept.length ? 2 : 0) + name.length;
    if (next > limit) break;
    kept.push(name);
    length = next;
  }
  return kept;
}

/**
 * The prompt for the given sections, in priority order, and the names each section kept.
 * `sections` is [{ key, label, names }]; pure, so the cap and the order are testable.
 */
function composeSections(sections, caps = SECTION_CAPS) {
  let prompt = INTRO;
  const kept = {};
  for (const { key, label, names } of sections) {
    const room = PROMPT_MAX_CHARS - prompt.length - label.length - 2;
    const used = fitNames(names, Math.min(caps[key] ?? room, room));
    if (!used.length) continue;
    kept[key] = used;
    prompt += ` ${label}${used.join(', ')}.`;
  }
  return { prompt: prompt.slice(0, PROMPT_MAX_CHARS), kept };
}

function composePrompt(sections, caps = SECTION_CAPS) {
  return composeSections(sections, caps).prompt;
}

/** Base pest and lawn sheet words plus context-ordered terms from the daily Waves word bank. */
function termList({ channel = 'general', visitDomain = null, wordBank = null } = {}) {
  const voiceFill = require('./fast-complete-voice-fill');
  const pestWords = [
    ...voiceFill.PEST_SHEET_PESTS.filter((pest) => pest !== 'Other'),
    ...String(voiceFill.TRANSCRIBE_SHEET_WORDS || '').split(','),
  ];
  const lawnWords = String(voiceFill.LAWN_TRANSCRIBE_WORDS || '').split(',');
  const bankWords = pickContextTerms(wordBank, { channel, visitDomain });

  let ordered;
  if (channel === 'sms') {
    ordered = [...bankWords, ...STT_HINTS, ...pestWords, ...lawnWords];
  } else if (visitDomain === 'lawn' || visitDomain === 'tree_shrub') {
    ordered = [...bankWords, ...lawnWords, ...pestWords, ...STT_HINTS];
  } else if (visitDomain) {
    ordered = [...bankWords, ...pestWords, ...lawnWords, ...STT_HINTS];
  } else {
    const coreLawn = lawnWords.filter((w) => /dollarweed|floratam|st\.\s*augustine|zoysia|chinch/i.test(w)).slice(0, 4);
    const coreWords = [...STT_HINTS.slice(0, 2), ...pestWords.slice(0, 4), ...coreLawn];
    ordered = [...coreWords, ...bankWords.slice(0, 18), ...pestWords, ...lawnWords, ...STT_HINTS, ...bankWords];
  }

  const words = ordered
    .map((word) => String(word || '').trim())
    .filter((word) => word && !SHEET_IDIOMS.has(word.toLowerCase()));
  return uniqueNames(words);
}

// A failed read of one source drops that section; it never fails the clip.
async function safely(label, read) {
  try {
    return await read();
  } catch (err) {
    logger.warn(`[dictation-word-list] ${label} unavailable: ${err?.code || err?.name || 'Error'}`);
    return [];
  }
}

/** The named customer's row and optional visit service type: from `customerId`, else behind `serviceId`. */
async function namedCustomerAndVisit(knex, { customerId, serviceId }) {
  let id = UUID_RE.test(String(customerId || '')) ? String(customerId) : null;
  let serviceType = null;
  if (UUID_RE.test(String(serviceId || ''))) {
    const svc = await knex('scheduled_services').where({ id: String(serviceId) }).first('customer_id', 'service_type');
    if (!id) id = svc?.customer_id || null;
    serviceType = svc?.service_type || null;
  }
  const customerRow = id
    ? (await knex('customers').where({ id }).first('first_name', 'last_name', 'secondary_contact_name', 'company_name')) || null
    : null;
  return { customerRow, resolvedCustomerId: id, serviceType };
}

/** Products already recorded for the on-screen visit or customer's recent applications (short spoken names first). */
async function onScreenProductNames(knex, { serviceId, customerId }) {
  const hasSvc = UUID_RE.test(String(serviceId || ''));
  const hasCust = UUID_RE.test(String(customerId || ''));
  if (!hasSvc && !hasCust) return [];
  const readBy = (col, val) => knex('product_inventory_movements as pim')
    .join('products_catalog as pc', 'pc.id', 'pim.product_id')
    .where('pim.movement_type', 'usage')
    .where(col, String(val))
    .orderBy('pim.created_at', 'desc')
    .limit(12)
    .select('pc.id', 'pc.name', 'pc.display_name', 'pc.category');
  let rows = hasSvc ? await readBy('pim.scheduled_service_id', serviceId) : [];
  if ((!rows || !rows.length) && hasCust) rows = await readBy('pim.customer_id', customerId);
  const voiceFill = require('./fast-complete-voice-fill');
  return uniqueNames((rows || [])
    .filter((r) => r && r.name && !voiceFill.HIDDEN_CATEGORIES.has(voiceFill.categoryKey(r)))
    .flatMap((r) => shortSpokenProductNames(r)));
}

async function technicianNames(knex) {
  const rows = await knex('technicians').where({ employment_status: 'active' }).orderBy('name').select('name');
  const names = [];
  for (const row of rows) {
    const full = cleanName(row.name);
    if (!full) continue;
    names.push(full);
  }
  // First names are what people say aloud ("tell Marcus"); after the full names so a tight cap keeps those.
  const firsts = names.map((full) => full.split(' ')[0]).filter((first) => first.length > 1);
  return uniqueNames([...names, ...firsts]);
}

async function productNames(knex, { productUsage = null, visitProducts = [] } = {}) {
  const voiceFill = require('./fast-complete-voice-fill');
  const { loadRecapCatalogProducts } = require('./pest-recap');
  const catalog = (await loadRecapCatalogProducts(knex))
    .filter((row) => row && row.id != null && String(row.name || '').trim()
      && !voiceFill.HIDDEN_CATEGORIES.has(voiceFill.categoryKey(row)));
  const aliases = await voiceFill.loadProductAliases(knex, catalog.map((row) => row.id));
  const usageOf = (row) => (productUsage instanceof Map ? (productUsage.get(String(row.id)) || 0) : 0);
  const ranked = catalog
    .map((row, idx) => ({ row, idx, uses: usageOf(row) }))
    .sort((a, b) => (b.uses - a.uses) || (a.idx - b.idx))
    .map((item) => item.row);
  return uniqueNames([
    ...visitProducts,
    ...ranked.flatMap((row) => shortSpokenProductNames(row, aliases.get(String(row.id)) || [])),
  ]);
}

async function serviceNames(knex, { serviceUsage = null } = {}) {
  const rows = await knex('services').where({ is_active: true }).orderBy('name').select('id', 'name', 'short_name');
  const usesFor = (row) => {
    if (!serviceUsage) return 0;
    const byId = row.id != null ? (serviceUsage.byId?.get(String(row.id)) || 0) : 0;
    const labels = new Set([row.name, row.short_name].map((v) => String(v || '').trim().toLowerCase()).filter(Boolean));
    let byLabels = 0;
    for (const lbl of labels) byLabels += serviceUsage.byLabel?.get(lbl) || 0;
    return Math.max(byId, byLabels);
  };
  const ranked = (rows || [])
    .map((row, idx) => ({ row, idx, uses: usesFor(row) }))
    .sort((a, b) => (b.uses - a.uses) || (a.idx - b.idx))
    .map((item) => item.row);
  return uniqueNames(ranked.flatMap((row) => [row.name, row.short_name]));
}

// ── Customer names ──────────────────────────────────────────────────────────

// (scope key|ET day) -> { at, people }. In memory, 5 minutes, so each clip does not re-query.
const nameCache = new Map();

function resetNameCache() { nameCache.clear(); }

/** A person row as { full, last }, or null when there is no usable name. */
function personFrom(row) {
  const first = cleanName(row?.first_name);
  const last = cleanName(row?.last_name);
  const full = cleanName(`${first} ${last}`);
  return full ? { full, last } : null;
}

/** Distinct people by full name (case-insensitive), order kept. */
function uniquePeople(people) {
  const seen = new Set();
  const out = [];
  for (const person of people) {
    if (!person) continue;
    const key = person.full.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(person);
  }
  return out;
}

/** Who this login may be told about: a technician sees its own stops, an admin sees the office's view. */
function loginScope(scope) {
  const technicianId = scope?.technicianId;
  return technicianId ? { key: `tech:${technicianId}`, technicianId: String(technicianId) } : { key: 'admin', technicianId: null };
}

async function routePeople(knex, scope, today, tomorrow) {
  const q = knex('scheduled_services')
    .join('customers as c', 'c.id', 'scheduled_services.customer_id')
    .whereNull('c.deleted_at')
    .whereIn('scheduled_services.status', LIVE_VISIT_STATUSES)
    .whereBetween('scheduled_services.scheduled_date', [today, tomorrow])
    .orderBy('scheduled_services.scheduled_date')
    .orderBy('scheduled_services.window_start')
    .limit(NAME_ROWS.visits);
  if (scope.technicianId) q.where('scheduled_services.technician_id', scope.technicianId);
  const rows = await q.select('c.first_name', 'c.last_name');
  return rows.map(personFrom);
}

async function contactPeople(knex) {
  const since = new Date(Date.now() - RECENT_CONTACT_HOURS * 3600 * 1000);
  const rows = await knex('conversations as cv')
    .join('customers as c', 'c.id', 'cv.customer_id')
    .whereNull('c.deleted_at')
    .whereIn('cv.channel', ['sms', 'voice', 'voicemail'])
    .where('cv.last_inbound_at', '>=', since)
    .orderBy('cv.last_inbound_at', 'desc')
    .limit(NAME_ROWS.contacts)
    .select('c.first_name', 'c.last_name');
  return rows.map(personFrom);
}

async function recentPeople(knex) {
  const rows = await knex('customers')
    .where({ active: true })
    .whereNull('deleted_at')
    .orderBy('updated_at', 'desc')
    .limit(NAME_ROWS.recent)
    .select('first_name', 'last_name');
  return rows.map(personFrom);
}

/**
 * Customers who may be named, best first, for one login scope: today's and tomorrow's route (ET),
 * then (admin only) customers who texted or called in the last 48 hours, then recently updated
 * active customers. Cached per (scope, ET day) for 5 minutes. A failed read drops its group.
 */
async function customerPeople(knex, scope, now = new Date()) {
  const { addETDays, etDateString } = require('../utils/datetime-et');
  const today = etDateString(now);
  const cacheKey = `${scope.key}|${today}`;
  const hit = nameCache.get(cacheKey);
  if (hit && now.getTime() - hit.at < NAME_CACHE_TTL_MS && now.getTime() >= hit.at) return hit.people;
  const tomorrow = etDateString(addETDays(now, 1));
  const groups = [await safely('route customers', () => routePeople(knex, scope, today, tomorrow))];
  if (!scope.technicianId) {
    groups.push(await safely('texting customers', () => contactPeople(knex)));
    groups.push(await safely('recent customers', () => recentPeople(knex)));
  }
  const people = uniquePeople(groups.flat());
  // Every read failed: do not pin an empty list for 5 minutes.
  if (people.length) {
    if (nameCache.size >= NAME_CACHE_MAX_ENTRIES) nameCache.delete(nameCache.keys().next().value);
    nameCache.set(cacheKey, { at: now.getTime(), people });
  }
  return people;
}

/**
 * The prompt AND the transcriber keyword hints for one dictation request with
 * `context` = { customerId?, serviceId?, scope? } where
 * `scope` = { technicianId } for a technician login (absent = admin). The ids must already
 * be fenced by the route. Never throws on a failed source.
 */
function extractCustomerNames(row) {
  if (!row) return [];
  return uniqueNames([
    cleanName(`${row.first_name || ''} ${row.last_name || ''}`),
    row.first_name,
    row.last_name,
    row.secondary_contact_name,
    row.company_name,
  ]);
}

function buildHintKeywords(ordered, keptCustomers, row) {
  const keptFull = new Set((keptCustomers || []).map((name) => name.toLowerCase()));
  const surnames = ordered
    .filter((person) => keptFull.has(person.full.toLowerCase()) && person.last.length > 1)
    .map((person) => person.last);
  const onScreenFirst = cleanName(row?.first_name);
  return uniqueNames([...(onScreenFirst.length > 1 ? [onScreenFirst] : []), ...surnames]).slice(0, KEYWORD_MAX);
}

async function buildDictationHints(context = {}, knex = db) {
  const ctx = context || {};
  const scope = loginScope(ctx.scope);
  const channel = ctx.channel || 'general';
  const wordBank = ctx.wordBank || getDictationWordBankSnapshot(knex);
  const [visitInfoArr, technicians, services, people] = await Promise.all([
    safely('customer', async () => [await namedCustomerAndVisit(knex, ctx)]),
    safely('technicians', () => technicianNames(knex)),
    safely('services', () => serviceNames(knex, { serviceUsage: wordBank.serviceUsage })),
    safely('customer names', () => customerPeople(knex, scope)),
  ]);
  const visitInfo = visitInfoArr[0] || { customerRow: null, resolvedCustomerId: null, serviceType: null };
  const visitProducts = await safely('visit products', () => onScreenProductNames(knex, {
    serviceId: ctx.serviceId,
    customerId: visitInfo.resolvedCustomerId || ctx.customerId,
  }));
  const products = await safely('products', () => productNames(knex, {
    productUsage: wordBank.productUsage,
    visitProducts,
  }));
  const row = visitInfo.customerRow || null;
  const visitDomain = visitInfo.serviceType ? classifyVisitDomain(visitInfo.serviceType) : null;
  const customer = extractCustomerNames(row);
  const ordered = uniquePeople([personFrom(row), ...people]);
  const { prompt, kept } = composeSections([
    { key: 'customer', label: 'Customer on this screen: ', names: customer },
    { key: 'customers', label: 'Customers who may be named: ', names: ordered.map((person) => person.full) },
    { key: 'technicians', label: 'Staff who may be named: ', names: technicians },
    { key: 'products', label: 'Products that may be said: ', names: products },
    { key: 'services', label: 'Services that may be said: ', names: services },
    { key: 'terms', label: 'Other words that may be said: ', names: termList({ channel, visitDomain, wordBank }) },
  ], NAMES_SECTION_CAPS);
  const keywords = buildHintKeywords(ordered, kept.customers, row);
  const recordName = row ? { firstName: row.first_name || '', lastName: row.last_name || '' } : null;
  const cleanupContext = { customerNames: customer, staffNames: technicians.slice(0, 12) };
  const meta = { bankSize: Number(wordBank?.size) || 0, productsSent: (kept.products || []).length };
  return { prompt, keywords, recordName, cleanupContext, meta };
}

module.exports = {
  PROMPT_MAX_CHARS,
  SECTION_CAPS,
  NAMES_SECTION_CAPS,
  KEYWORD_MAX,
  buildDictationHints,
  resetNameCache,
  composePrompt,
  cleanName,
  UUID_RE,
};
