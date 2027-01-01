/**
 * What a visit was billed. One rule (owner 2027-01-01, docs/design/decisions/2027-01-01-a-visit-counts-its-own-bill.md):
 *
 *   Every live bill's service cents are split once over every visit on it, and a visit's amount is the sum of its shares.
 *
 * Who is on a bill, and who each line is for, is read from the bill, never from the visit that asks, so every visit on it
 * sees the same split and the shares add up to the bill to the cent. A bill that does not say whose line is whose is split
 * for nobody: no visit on it counts a part of it, and nothing is guessed (splitBill returns null).
 *
 * A paid year's bill is left out: job-costing.js counts its share (loadPrepayVisitShare).
 */
const logger = require('./logger');
const { etCalendarDayOf } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { firstApplicationVisits } = require('./estimate-first-application-invoice');

// Invoice statuses that bill nothing (annual-prepay-invoice-statuses.js).
const WITHDRAWN = ['void', 'voided', 'cancelled', 'canceled']; // a mistake, or replaced: the visit goes back to its price
const REFUNDED = 'refunded'; // all of the money given back: the visit counts $0. A part given back leaves the bill paid, and it counts in full.
// A one-time setup, membership or onboarding fee is not the visit's service revenue. Real descriptions:
// "WaveGuard Membership — one-time setup", "One-time setup fee", "setup fee — waived ...". Tax is never a line.
const INVOICE_NON_SERVICE_LINE_RE = /set[- ]?up|onboarding|membership fee|enrollment fee|\btax\b/i;
const NOT_DONE = ['cancelled', 'no_show', 'skipped'];

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// One invoice's lines, read as invoice.js reads them (amount, else unit_price x quantity): the positive total,
// and the net of its setup, membership and onboarding fee lines (a fee, less any waiver line). A deposit
// credit (category deposit_credit) is a prior payment and counts in neither.
function invoiceLineTotals(rawLineItems) {
  let items = rawLineItems;
  if (typeof items === 'string') {
    try { items = JSON.parse(items); } catch { items = []; }
  }
  const totals = { positive: 0, feeNet: 0 };
  for (const li of Array.isArray(items) ? items : []) {
    const line = li || {};
    const qty = line.quantity != null ? Number(line.quantity) : 1;
    const amount = line.amount != null ? Number(line.amount) : Number(line.unit_price) * qty;
    if (line.category === 'deposit_credit' || !Number.isFinite(amount)) continue;
    if (amount > 0) totals.positive += amount;
    if (INVOICE_NON_SERVICE_LINE_RE.test(`${line.description || ''} ${line.category || ''}`)) totals.feeNet += amount;
  }
  return totals;
}

// The service money on one invoice, from the totals invoice.js keeps (calculateUpdateFinancials): subtotal
// (the positive lines) less discount_amount (every discount, line-backed or document-level, once) less the
// fee lines' net, which discount_amount has already reduced by any waiver. Tax and the card fee sit outside
// these totals. A legacy invoice with no subtotal uses its positive lines.
function invoiceServiceRevenue(invoice) {
  const { positive, feeNet } = invoiceLineTotals(invoice.line_items);
  const storedSubtotal = invoice.subtotal == null ? NaN : Number(invoice.subtotal);
  const subtotal = Number.isFinite(storedSubtotal) ? storedSubtotal : positive;
  return Math.max(0, round2(subtotal - (Number(invoice.discount_amount) || 0) - feeNet));
}

const CLIENT_VISIT_ID_PATTERNS = [/^scheduled_price_topup_(.+)$/i, /^discount_scheduled_price_(.+)$/i, /^scheduled_(.+?)(?:_(?:primary|addon_.*))?$/i];
const scheduledServiceKey = (row) => row?.service_key_snapshot || row?.service_key || null;

function extractClientScheduledVisitId(clientId) {
  const raw = String(clientId || '').trim();
  for (const re of CLIENT_VISIT_ID_PATTERNS) {
    const m = raw && raw.match(re);
    if (m?.[1]) return m[1];
  }
  return null;
}

function parseInvoiceLines(invoice) {
  let items = invoice?.line_items;
  if (typeof items === 'string') { try { items = JSON.parse(items); } catch { items = []; } }
  return Array.isArray(items) ? items : [];
}

const usableServiceLines = (items) => items.filter(
  (li) => li && li.category !== 'deposit_credit' && !INVOICE_NON_SERVICE_LINE_RE.test(`${li.description || ''} ${li.category || ''}`),
);

function signedLineAmount(li) {
  const amt = li.amount != null ? Number(li.amount) : Number(li.unit_price) * (li.quantity != null ? Number(li.quantity) : 1);
  return Number.isFinite(amt) ? amt : 0;
}

function hasInternalVisitIdConflict(line) {
  const ids = [line.scheduled_service_id, extractClientScheduledVisitId(line.client_id), extractClientScheduledVisitId(line.discount_for)].filter(Boolean);
  return new Set(ids).size > 1;
}

function lineOwnVisitId(line, bucketMap = null) {
  if (hasInternalVisitIdConflict(line)) return null;
  const direct = line.scheduled_service_id || extractClientScheduledVisitId(line.client_id) || extractClientScheduledVisitId(line.discount_for);
  if (direct) return direct;
  const parent = line.discount_for && bucketMap?.get(String(line.discount_for));
  return parent?.startsWith('svc:') ? parent.slice(4) : null;
}

function lineOwnerBucketKey(li, index, bucketMap = null) {
  if (hasInternalVisitIdConflict(li)) return `conflict:${index}`;
  const parent = li.discount_for && bucketMap?.get(String(li.discount_for));
  if (parent) return parent;
  const visitId = lineOwnVisitId(li, bucketMap);
  if (visitId) return `svc:${visitId}`;
  return li.service_record_id ? `rec:${li.service_record_id}` : `line:${index}`;
}

function buildClientIdBucketMap(usable) {
  const map = new Map();
  usable.forEach((li, index) => { if (li.client_id && !li.discount_for) map.set(String(li.client_id), lineOwnerBucketKey(li, index)); });
  return map;
}

function lineMatchesServiceIdentity(line, svc) {
  const svcKey = scheduledServiceKey(svc);
  if (svcKey && line.service_key) return line.service_key === svcKey;
  const norm = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const svcName = norm(svc.service_type);
  if (!svcName) return false;
  const lineText = norm(`${line.category || ''} ${line.description || ''}`);
  return lineText === svcName || (svcName.length >= 6 && lineText.includes(svcName));
}

function bucketMatchesDocumentScope(bucket, disc) {
  const scopeKey = disc.document_scope_service_key || null;
  const scopeCat = disc.document_scope_service_category || null;
  return bucket.lines.some((line) => (
    (!scopeKey || String(line.service_key || '') === String(scopeKey))
    && (!scopeCat || String(line.service_category || line.category || '') === String(scopeCat))
  ));
}

function applyScopedDocumentDiscounts(buckets, scopedDiscounts) {
  for (const disc of scopedDiscounts) {
    const credit = Math.abs(signedLineAmount(disc));
    const eligible = buckets.filter((b) => b.net > 0 && bucketMatchesDocumentScope(b, disc));
    const eligTotal = eligible.reduce((sum, b) => sum + b.net, 0);
    if (!(eligTotal > 0)) continue;
    for (const b of eligible) b.net = Math.max(0, b.net - (credit * (b.net / eligTotal)));
  }
}

// Whole cents split by weight, adding up to the total: the spare cents go to the largest fractions, the earliest first.
function splitCents(totalCents, weights) {
  const totalWeight = weights.reduce((sum, w) => sum + w, 0);
  const shares = weights.map((w, index) => {
    const exact = (w * totalCents) / totalWeight;
    return { index, floor: Math.floor(exact), frac: exact - Math.floor(exact) };
  });
  const remainder = totalCents - shares.reduce((sum, s) => sum + s.floor, 0);
  [...shares].sort((a, b) => (b.frac - a.frac) || (a.index - b.index)).slice(0, remainder).forEach((s) => { s.floor += 1; });
  return shares.map((s) => s.floor);
}

function serviceFamilyForCosting(svc) {
  const s = svc || {};
  const pattern = String(s.recurring_pattern || '').trim().toLowerCase();
  if (['one_time', 'once', 'single'].includes(pattern)) return null;
  if (s.is_recurring === false && !pattern && !s.recurring_parent_id) return null;
  const serviceKey = s.service_key || s.service_key_snapshot;
  const hay = [serviceKey, s.category, s.service_type].filter(Boolean).join(' ').toLowerCase().replace(/_/g, ' ');
  if (!pattern && /\bone[\s_-]*time\b|\bsingle\b|\bknockdown\b|\bfire[\s_]*ant\b/.test(hay)) return null;
  const { serviceFamilyKeyForAdoption } = require('../routes/estimate-public');
  const { boundedFamilyKey } = require('./plan-rate-ledger');
  const family = serviceFamilyKeyForAdoption({ service_key: serviceKey, service_type: s.service_type, name: s.service_type });
  return family ? boundedFamilyKey(family) : null;
}

// The lines of a bill in groups, one a charge: a line and the discounts that name it, or every line of one visit or record.
function billBuckets(bill) {
  const usable = usableServiceLines(parseInvoiceLines(bill));
  const bucketMap = buildClientIdBucketMap(usable);
  const byKey = new Map();
  const scopedDiscounts = [];
  usable.forEach((li, index) => {
    const amt = signedLineAmount(li);
    const isScopedDocDisc = amt < 0 && (li.document_scope_service_key || li.document_scope_service_category)
      && !lineOwnVisitId(li, bucketMap) && !li.service_record_id && !li.discount_for;
    if (isScopedDocDisc) { scopedDiscounts.push(li); return; }
    const key = lineOwnerBucketKey(li, index, bucketMap);
    const bucket = byKey.get(key) || { key, net: 0, lines: [] };
    byKey.set(key, bucket);
    bucket.net += amt;
    if (amt > 0) bucket.lines.push(li);
  });
  const buckets = [...byKey.values()];
  applyScopedDocumentDiscounts(buckets, scopedDiscounts);
  return buckets.filter((bucket) => bucket.net > 0);
}

const isUntagged = ({ key }) => key.startsWith('line:');

function lineIsForService(line, visit) {
  if (lineMatchesServiceIdentity(line, visit)) return true;
  const family = serviceFamilyForCosting(visit);
  return Boolean(family) && serviceFamilyForCosting({ service_type: line.description, recurring_pattern: visit.recurring_pattern }) === family;
}

// Untagged charges of one service for several visits of it (several homes): one charge a visit, split by the visits' own prices. Each visit's
// part is one charge for its own service: the bill does not say which line is whose, and the other homes' lines are not its charges.
function partsByPrice({ visits, buckets }) {
  const prices = visits.map((visit) => Number(visit.estimated_price) || 0);
  if (buckets.length !== visits.length || prices.some((price) => !(price > 0))) return null;
  const net = buckets.reduce((sum, bucket) => sum + bucket.net, 0);
  const all = prices.reduce((sum, price) => sum + price, 0);
  return visits.map((visit, index) => {
    const part = (net * prices[index]) / all;
    return [visit.id, { net: part, lines: [{ description: visit.service_type, amount: round2(part) }] }];
  });
}

// The charges that carry no visit id, as [visit id, { net, lines }], or null when the bill does not say. Each goes to the one visit of its
// service (one that has no charge of its own yet comes first). A charge that names no service on the bill goes to the one visit
// still without a charge, else to the visit the bill is linked to.
function partsOfUntagged(buckets, visits, tagged, owner) {
  if (visits.length === 1) return buckets.map((bucket) => [visits[0].id, bucket]);
  const groups = new Map();
  for (const bucket of buckets) {
    const alike = visits.filter((visit) => bucket.lines.some((line) => lineIsForService(line, visit)));
    const open = alike.filter((visit) => !tagged.has(visit.id));
    const forWhom = open.length ? open : alike;
    const key = forWhom.map((visit) => visit.id).join();
    groups.set(key, { visits: forWhom, buckets: [...(groups.get(key)?.buckets || []), bucket] });
  }
  const loose = groups.get('')?.buckets || [];
  groups.delete('');
  const parts = [...groups.values()].map((group) => (group.visits.length === 1
    ? group.buckets.map((bucket) => [group.visits[0].id, bucket]) : partsByPrice(group)));
  if (parts.includes(null)) return null;
  const charged = new Set([...tagged, ...parts.flat().map(([id]) => id)]);
  const waiting = visits.filter((visit) => !charged.has(visit.id)).map((visit) => visit.id);
  const last = waiting.length ? waiting : [owner].filter(Boolean);
  if (loose.length && last.length !== 1) return null;
  return [...parts.flat(), ...loose.map((bucket) => [last[0], bucket])];
}

/**
 * Pure: one bill's service cents over every visit on it, adding up to the bill. on = { owner, visits, visitOfRecord, sameDay }:
 * the visit the bill is linked to, every visit on it in one fixed order, and the visit of each service record. sameDay is given for a
 * bill linked to no visit: a tag, or a name and a day, owns its own charge only, so its other untagged charges are nobody's.
 * @returns {Map<string, {cents:number, lines:Array}>|null} by visit id, its cents ($0 = on the bill, charged nothing) and the lines they
 * are for, or null when the bill does not say.
 */
function splitBill(bill, { owner, visits, visitOfRecord, sameDay = null }) {
  const total = Math.max(0, Math.round(invoiceServiceRevenue(bill) * 100));
  const found = billBuckets(bill);
  const buckets = found.length ? found : [{ key: 'line:0', net: 1, lines: [] }]; // an old bill with a total and no lines
  const visitOf = ({ key }) => sameDay?.get(key) || (key.startsWith('svc:') ? key.slice(4) : visitOfRecord.get(key.slice(4)) || key);
  if (total > 0 && buckets.some(({ key }) => key.startsWith('conflict:'))) return null;
  const isOwned = (bucket) => Boolean(sameDay) || !isUntagged(bucket);
  const tagged = buckets.filter(isOwned).map((bucket) => [visitOf(bucket), bucket]);
  const taggedIds = new Set(tagged.map(([id]) => id));
  const everyone = [...visits, ...[...taggedIds].filter((id) => !visits.some((visit) => visit.id === id)).map((id) => ({ id }))];
  const shares = new Map(everyone.map((visit) => [visit.id, { cents: 0, lines: [] }]));
  if (!everyone.length || total === 0) return shares;
  const rest = partsOfUntagged(buckets.filter((bucket) => !isOwned(bucket)), everyone, taggedIds, owner);
  if (!rest) return null;
  const weights = new Map();
  for (const [id, { net, lines }] of [...tagged, ...rest]) {
    weights.set(id, (weights.get(id) || 0) + net);
    shares.get(id).lines.push(...lines);
  }
  splitCents(total, [...weights.values()]).forEach((cents, index) => { shares.get([...weights.keys()][index]).cents = cents; });
  return shares;
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i; // a line's ids are free text

// Who is on each bill: the visit it is linked to (itself or through its service record), the ones the office named on it in
// Billing Recovery, the ones its plan's first bill covers, and the ones its lines name. An old service record may name no visit: only the
// visit that answers to it knows it is its own. So a bill on such a record and on anyone else, with a charge that
// names no visit, does not say (unsure), whichever visit asks.
async function visitsOnBills(db, bills, svc, record) {
  const ids = bills.map((bill) => bill.id);
  const lines = new Map(bills.map((bill) => [bill.id, usableServiceLines(parseInvoiceLines(bill))]));
  const recordIds = [...bills.map((bill) => bill.service_record_id), ...[...lines.values()].flat().map((li) => li.service_record_id).filter((id) => UUID.test(id))].filter(Boolean);
  const unread = [...new Set(recordIds)].filter((id) => id !== record?.id);
  const records = unread.length ? await db('service_records').whereIn('id', unread).select('id', 'scheduled_service_id') : [];
  const visitOfRecord = new Map([...records.map((row) => [row.id, row.scheduled_service_id]), ...(record?.id ? [[record.id, svc.id]] : [])]);
  const namesNoVisit = new Set([...records, ...(record?.id ? [record] : [])].filter((row) => !row.scheduled_service_id).map((row) => row.id));
  const named = await db('visit_billing_dispositions').whereIn('invoice_id', ids).select('invoice_id', 'scheduled_service_id');
  const first = await firstApplicationVisits(db, bills);
  const on = new Map(bills.map((bill) => {
    const byRecord = bill.scheduled_service_id ? null : bill.service_record_id; // the bill's own link comes first
    const owner = bill.scheduled_service_id || visitOfRecord.get(byRecord) || (byRecord ? `rec:${byRecord}` : null);
    const bucketMap = buildClientIdBucketMap(lines.get(bill.id));
    const tagged = lines.get(bill.id).map((li) => lineOwnVisitId(li, bucketMap) || visitOfRecord.get(li.service_record_id));
    const others = [named, first].flatMap((rows) => rows.filter((row) => row.invoice_id === bill.id).map((row) => row.scheduled_service_id));
    const linked = [owner, ...others].filter(Boolean);
    const charges = billBuckets(bill);
    const nameless = [byRecord, ...lines.get(bill.id).map((li) => li.service_record_id)].filter((id) => namesNoVisit.has(id));
    const everyone = new Set([...linked, ...tagged, ...nameless.map((id) => visitOfRecord.get(id) || `rec:${id}`)].filter(Boolean));
    return [bill.id, { owner, linked, tagged: tagged.filter(Boolean), sameDay: new Map(), unsure: nameless.length > 0 && everyone.size > 1 && !(charges.length && charges.every((charge) => !isUntagged(charge))) }];
  }));
  const wanted = [...new Set([...on.values()].flatMap(({ linked, tagged }) => [...linked, ...tagged]))].filter((id) => id !== svc.id && UUID.test(id));
  const rows = wanted.length ? await db('scheduled_services').whereIn('id', wanted).select('*') : [];
  return { on, visitOfRecord, known: new Map([...rows, svc].map((visit) => [visit.id, visit])) };
}

const sameDay = (bill, day) => {
  if (!bill.service_date) return false;
  try { return etCalendarDayOf(bill.service_date) === day; } catch { return false; }
};

// A bill linked to no visit, of the visit's own day: each untagged charge that only one visit of that day answers to is that visit's.
// on.sameDay = the visit of each such charge, by its key. The bill's other charges stay nobody's (splitBill).
async function addSameDayVisits(db, bills, svc, { on, known }) {
  const day = dateOnlyString(svc.scheduled_date);
  const open = bills.filter((bill) => !on.get(bill.id).linked.length && sameDay(bill, day) && billBuckets(bill).some(isUntagged));
  if (!open.length || !svc.customer_id) return;
  const visits = await db('scheduled_services').where({ customer_id: svc.customer_id, scheduled_date: day }).whereNotIn('status', NOT_DONE).select('*');
  for (const bill of open) {
    for (const { key, lines } of billBuckets(bill).filter(isUntagged)) {
      const alike = visits.filter((visit) => lines.some((line) => lineMatchesServiceIdentity(line, visit)));
      if (alike.length === 1) { on.get(bill.id).sameDay.set(key, alike[0].id); known.set(alike[0].id, alike[0]); }
    }
  }
}

// What the office decided about the visit's billing (one row a visit), or null. The table may be absent before 20260619000001.
const loadDisposition = (db, svc) => db('visit_billing_dispositions').where({ scheduled_service_id: svc.id }).first().then((row) => row || null, () => null);

// Every bill that could be the visit's, whatever its status, oldest first: its customer's, and any other linked to it, its record or its name.
async function billsAround(db, svc, record, disposition) {
  const terms = svc.customer_id
    ? await db('annual_prepay_terms').where({ customer_id: svc.customer_id }).whereNotNull('prepay_invoice_id').select('prepay_invoice_id') : [];
  const columns = ['id', 'status', 'customer_id', 'scheduled_service_id', 'service_record_id', 'service_date', 'title', 'notes', 'line_items', 'subtotal', 'discount_amount', 'created_at'];
  return db('invoices').whereNull('annual_prepay_term_id')
    .whereNotIn('id', terms.map((term) => term.prepay_invoice_id).filter(Boolean))
    .where((any) => {
      any.where({ scheduled_service_id: svc.id }).orWhereIn('id', [disposition?.invoice_id].filter(Boolean));
      if (svc.customer_id) any.orWhere({ customer_id: svc.customer_id });
      if (record?.id) any.orWhere({ service_record_id: record.id });
    }).orderBy('created_at', 'asc').select(...columns);
}

// The same charges billed twice (one visit, one service, one amount) count once: one charge by what it comes to after its discounts, several
// line by line. Any other two bills both count, and the office hears that the visit may be billed twice (duplicate-bell-kinds.js loadBilledTwice).
const chargeKey = ({ cents, lines }, svc) => JSON.stringify([cents, ...lines.map((line) => [
  lineIsForService(line, svc) ? 'its own service' : String(line.description || '').trim().toLowerCase(), ...(lines.length > 1 ? [signedLineAmount(line)] : [])].join(' ')).sort()]);

const NO_BILL = { total: null, chargedNothing: false, withdrawn: [] };

// The visit's share of each of these bills, by charge, and whether they charged anyone. A bill found only by its day and its words
// (addSameDayVisits) counts when no other of them is the visit's.
function chargesOn(bills, svc, { on, known, visitOfRecord }) {
  const isOn = (ids) => bills.filter((bill) => ids(on.get(bill.id)).includes(svc.id));
  const sure = isOn(({ linked, tagged }) => [...linked, ...tagged]);
  const charges = new Map();
  let anyoneCharged = false;
  for (const bill of sure.length ? sure : isOn(({ sameDay: guessed }) => [...guessed.values()])) {
    const { owner, linked, tagged, sameDay: guessed, unsure } = on.get(bill.id);
    if (unsure) continue;
    const visits = [...new Set([...linked, ...tagged, ...guessed.values()])].sort().map((id) => known.get(id) || { id });
    const shares = splitBill(bill, { owner, visits, visitOfRecord, sameDay: linked.length ? null : guessed });
    const share = shares?.get(svc.id);
    if (!share) continue;
    charges.set(chargeKey(share, svc), share.cents);
    anyoneCharged ||= [...shares.values()].some((part) => part.cents > 0);
  }
  return { charges: [...charges.values()], anyoneCharged };
}

const sumOf = (amounts) => amounts.reduce((sum, amount) => sum + amount, 0);

// Was the visit done under a paid year whose money was all given back since? A finished visit keeps the year's stamp; a refund clears it from
// the visits still to come (clearPrepaidStampsForTerm), which bill as usual. So a visit with no stamp does not say, and is not taken for one.
async function yearRefunded(db, svc) {
  if (!svc.annual_prepay_term_id || !(Number(svc.prepaid_amount) > 0) || svc.prepaid_method !== require('./annual-prepay-renewals').ANNUAL_PREPAY_PREPAID_METHOD) return false;
  return Boolean(await db('annual_prepay_terms as t').join('invoices as i', 'i.id', 't.prepay_invoice_id').where({ 't.id': svc.annual_prepay_term_id, 'i.status': REFUNDED }).first('t.id'));
}

/**
 * What the visit was billed: the sum of its shares of every live bill it is on; with none above $0, $0 when its bill or its year was refunded.
 * disposition: the visit's row when the caller has read it already.
 * @returns {Promise<{total:number|null, chargedNothing:boolean, withdrawn:number[]}>} dollars (null = no bill decides), whether its bills leave
 * it $0 (they charged only other visits, or the money was given back), and what its void or cancelled bills gave it, each and together
 */
async function loadVisitBilled(db, svc, record, disposition) {
  try {
    const bills = await billsAround(db, svc, record, disposition === undefined ? await loadDisposition(db, svc) : disposition);
    const around = await visitsOnBills(db, bills, svc, record);
    await addSameDayVisits(db, bills, svc, around);
    const chargesOf = (among) => chargesOn(bills.filter((bill) => among(bill.status)), svc, around);
    const live = chargesOf((status) => status !== REFUNDED && !WITHDRAWN.includes(status));
    const gone = chargesOf((status) => WITHDRAWN.includes(status)).charges;
    const total = sumOf(live.charges);
    const chargedNothing = total === 0 && (live.anyoneCharged || chargesOf((status) => status === REFUNDED).anyoneCharged || await yearRefunded(db, svc));
    return {
      total: live.charges.length || chargedNothing ? total / 100 : null,
      chargedNothing,
      withdrawn: gone.length ? [...gone, sumOf(gone)].map((cents) => cents / 100) : [],
    };
  } catch (err) {
    logger.warn(`[visit-bills] bills not read: ${err.message}`);
    return NO_BILL;
  }
}

module.exports = { lineOwnVisitId, loadDisposition, loadVisitBilled, splitBill, scheduledServiceKey, serviceFamilyForCosting };
