// ============================================================
// estimate-proposal.js — Commercial proposal model + totals
//
// A "proposal" is the structured, multi-building line-item view of an
// estimate used to render a formal commercial bid PDF (two towers + N
// lake houses, each its own service profile). It lives in
// `estimates.estimate_data.proposal` (JSONB — no schema migration) and is
// authored by the operator in the Commercial Proposal panel.
//
// This module is the single place that:
//   1. normalizes whatever is stored into a stable shape (normalizeProposal)
//   2. computes recurring / one-time / tax totals (computeProposalTotals)
//
// Tax is intentionally NOT a business-rule engine here. Taxability is a
// CPA-signed judgement that the tax module owns; this module only sums the
// per-line `taxable` flags the operator set and applies the proposal's
// `taxRate`. With no rate set (the default for a residential HOA, where
// common-area pest is non-taxable and lawn is never taxable in FL) tax is
// $0 and every line renders as non-taxable.
// ============================================================

// per_application is internal to the synthesized fallback (residential
// recurring plans bill per completed application, never a flat monthly) —
// the Commercial Proposal editor keeps its own hardcoded option list and
// never offers it. A per_application line annualizes by its own
// visitsPerYear, not a fixed occurrence count.
const FREQUENCIES = ['monthly', 'quarterly', 'bimonthly', 'annual', 'one_time', 'per_application'];

// Occurrences per year for each recurring cadence. one_time is handled
// separately (it never contributes to the recurring/annualized totals).
const OCCURRENCES_PER_YEAR = {
  monthly: 12,
  bimonthly: 6,
  quarterly: 4,
  annual: 1,
};

const FREQUENCY_LABELS = {
  monthly: 'Monthly',
  bimonthly: 'Every 2 months',
  quarterly: 'Quarterly',
  annual: 'Annual',
  one_time: 'One-time',
  per_application: 'Per application',
};

function roundMoney(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeFrequency(value) {
  const v = String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (FREQUENCIES.includes(v)) return v;
  if (v === 'bi_monthly' || v === 'every_other_month') return 'bimonthly';
  if (v === 'yearly') return 'annual';
  if (v === 'onetime' || v === 'one_off' || v === 'once') return 'one_time';
  return 'monthly';
}

const { PROPOSAL_UNITS, roundDecimal, proposalLineAmount } = require('../../shared/proposal-bid.cjs');
const { isNoChargeStationSetup } = require('./pricing-engine/termite-operator-terms');

// Standalone Fire Ant / Tick Control identity comes only from the line's own service key.
// A shared catalogServiceKey on an `area_addon` line must not rewrite that add-on.
const STANDALONE_NEW_SERVICE_IDENTITY = new Map([
  ['area_addon_fire_ant_yard', { service: 'area_addon_fire_ant_yard', catalogServiceKey: 'area_addon_fire_ant_yard' }],
  ['tick_control', { service: 'tick_control', catalogServiceKey: 'tick_control' }],
]);

const noChargeMarker = (raw, unitPrice) => (raw.noCharge === true && unitPrice === 0 ? { noCharge: true } : {});

function normalizeLineItem(raw = {}) {
  const mistingIdentity = require('../utils/mosquito-misting-system').mistingProposalIdentity(raw);
  const q = num(raw.quantity, 1);
  const quantity = q > 0 ? roundDecimal(q) : 1;
  // Proposal lines are commercial quote amounts — never negative. Clamp at the
  // authoritative normalizer (the PDF and computeProposalTotals both read this)
  // so a bad/hostile client can't drive the persisted estimate totals negative,
  // regardless of entry path. The PUT route additionally rejects negatives so an
  // operator authoring in the modal gets feedback instead of a silent zero.
  const unitPrice = Math.max(0, roundDecimal(num(raw.unitPrice ?? raw.unit_price ?? raw.price, 0)));
  const frequency = normalizeFrequency(raw.frequency);
  // amount is the price per occurrence (qty × unit price). Annualization is
  // derived from the frequency in computeProposalTotals.
  const amount = proposalLineAmount({ quantity, unitPrice });
  // per_application lines carry their own occurrence count; without one the
  // line annualizes to $0 (same as any unknown cadence would).
  const perApplicationUnit = frequency === 'one_time' && raw.priceUnit === 'application';
  const visitsPerYear = frequency === 'per_application'
    ? Math.max(0, Math.round(num(raw.visitsPerYear ?? raw.visits_per_year, 0)))
    : 0;
  const fireAntService = STANDALONE_NEW_SERVICE_IDENTITY.get(
    [raw.service, raw.serviceKey].find((k) => raw.service !== 'area_addon' && STANDALONE_NEW_SERVICE_IDENTITY.has(k)),
  );
  return {
    ...(typeof raw.id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(raw.id) ? { id: raw.id } : {}),
    description: String(raw.description || raw.name || '').slice(0, 300),
    // Preserve mosquito misting identity (GATE_MOSQUITO_MISTING) and standalone Fire Ant identity (TopChoice 1x/yr limit) without adding old-gate addOnKey.
    ...(mistingIdentity ? { service: mistingIdentity, ...(raw.originalRequestedService === 'mosquito_misting' ? { originalRequestedService: 'mosquito_misting' } : {}), ...(raw.quoteRequired === true ? { quoteRequired: true } : {}) } : fireAntService),
    quantity,
    ...(Object.hasOwn(PROPOSAL_UNITS, raw.unit) ? { unit: raw.unit } : {}),
    // Which service a generated line is for: its tax rule and its customer responsibilities follow it.
    family: PROGRAM_FAMILIES.find((family) => family === raw.family),
    unitPrice,
    frequency,
    // A one-time line priced per application (an area add-on) reads "Per application", as on the estimate page. It stays a
    // one-time line for the totals; the marker rides the line so a re-normalization keeps the label.
    ...(perApplicationUnit ? { priceUnit: 'application' } : {}),
    // Free station setup prints "No charge" in place of $0.00, on the document page and the PDF.
    ...noChargeMarker(raw, unitPrice),
    frequencyLabel: perApplicationUnit ? FREQUENCY_LABELS.per_application : FREQUENCY_LABELS[frequency],
    taxable: raw.taxable === true,
    amount,
    ...(visitsPerYear > 0 ? { visitsPerYear } : {}),
  };
}

// ── Structured proposal sections (2026-08-08, slice 1A-i) ───────────────────
// Optional, operator-authored sections that turn the proposal into a real
// commercial service agreement (property scope, one-time corrective work,
// customer responsibilities, structured terms). ALL optional and null when
// absent — a legacy proposal (buildings + free-text terms) normalizes and
// renders exactly as before. Every section here MUST be returned by
// normalizeProposal in the same PR that writes it: PUT /:id/proposal persists
// the normalizer's output, so an unreturned field is silently dropped on save.

function cleanString(value, max) {
  const s = String(value ?? '').trim();
  return s ? s.slice(0, max) : null;
}

function cleanStringList(raw, { maxItems, maxLen }) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((line) => cleanString(line, maxLen))
    .filter(Boolean)
    .slice(0, maxItems);
}

// §3 Property scope — label/value facts about the property (buildings, units,
// turf sqft, device counts). Items render only when authored.
function normalizePropertyScope(raw) {
  const items = Array.isArray(raw?.items) ? raw.items : Array.isArray(raw) ? raw : [];
  const cleaned = items
    .map((item) => ({
      label: cleanString(item?.label, 80),
      value: cleanString(item?.value, 160),
    }))
    .filter((item) => item.label && item.value)
    .slice(0, 24);
  return cleaned.length ? { items: cleaned } : null;
}

// §5 Corrective work — one-time remediation lines, separated from the
// recurring programs. Amounts are real charges: computeProposalTotals folds
// them into the one-time totals, so every renderer (React document, on-page
// card, SSR card, pdfkit fallback) must print these rows beside the totals.
function normalizeCorrectiveWorkItem(raw = {}) {
  // Structured provenance for the send-time pricing audit (GH codex P1
  // ×2 on #3628): the canonical engine service id (cost family) and the
  // package's visit count — without them a derived 3-visit roach package
  // costs one treatment's COGS, and operator text decides the family.
  const visits = num(raw.visits ?? raw.visitsPerYear, 0);
  const mistingIdentity = require('../utils/mosquito-misting-system').mistingProposalIdentity(raw);
  return {
    // A stable id (same shape as a line's) so an editor save can carry the misting identity by id.
    ...(typeof raw.id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(raw.id) ? { id: raw.id } : {}),
    label: cleanString(raw.label ?? raw.description, 160),
    // Same clamp rationale as normalizeLineItem: commercial quote amounts are
    // never negative, and this normalizer is what totals + persistence read.
    amount: Math.max(0, roundMoney(num(raw.amount ?? raw.price, 0))),
    taxable: raw.taxable === true,
    includes: cleanStringList(raw.includes, { maxItems: 12, maxLen: 200 }),
    // A misting-system row keeps a canonical identity even when the editor sends no service (inferred from its text the way
    // normalizeLineItem / normalizeProgram do), so a later rename cannot shed it (pre-push audit P1).
    service: cleanString(raw.service, 80) || mistingIdentity || null,
    // A separate identity marker, persisted whatever raw.service says (a row may carry a generic family such as 'mosquito'
    // beside a misting label), so a later rename cannot shed the identity (pre-push audit P1).
    ...(mistingIdentity || raw.originalRequestedService === 'mosquito_misting' ? { originalRequestedService: 'mosquito_misting' } : {}),
    // What sets the tax rule of one-time work a bid asked for. Not `service`, which also picks the cost family.
    family: PROGRAM_FAMILIES.find((family) => family === raw.family),
    visits: visits > 0 ? Math.min(Math.round(visits), 52) : null,
  };
}

function normalizeCorrectiveWork(raw) {
  if (!Array.isArray(raw)) return null;
  const cleaned = raw
    .map(normalizeCorrectiveWorkItem)
    .filter((item) => item.label)
    .slice(0, 24);
  return cleaned.length ? cleaned : null;
}

// §6 Customer responsibilities — plain bullet list.
function normalizeCustomerResponsibilities(raw) {
  const cleaned = cleanStringList(raw, { maxItems: 16, maxLen: 200 });
  return cleaned.length ? cleaned : null;
}

// Per-proposal provenance of GENERATED responsibility lines, keyed by
// program family — the builder prunes a removed/switched family's lines
// only when THIS proposal's generation actually installed them, never by
// static-catalog membership (a hand-authored line that happens to match a
// stock sentence must survive — codex 1A-ii r15). Builder-consumed
// metadata: written by generation, read by pruning, deliberately rendered
// on no customer surface. Legacy proposals without it simply never prune.
function normalizeGeneratedResponsibilities(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const [family, lines] of Object.entries(raw).slice(0, 12)) {
    const key = cleanString(family, 40);
    const cleaned = cleanStringList(lines, { maxItems: 16, maxLen: 200 });
    if (key && cleaned.length) out[key] = cleaned;
  }
  return Object.keys(out).length ? out : null;
}

// Canonical payment-terms vocabulary — CONSUMED from the payer mechanism
// (payer.js PAYMENT_TERMS), never a local copy: proposals, payer statements,
// and acceptance invoicing must speak one term language (codex #3297
// r2/r4c: free text or a sibling vocabulary driving billing = a parallel
// mechanism). Common human spellings canonicalize; anything not in the
// canonical list is null (and the PUT route 400s it).
const { PAYMENT_TERMS: PROPOSAL_PAYMENT_TERMS } = require('./payer');
// Auto Pay is a proposal term only (owner 2026-10-24, GATE_COMMERCIAL_AUTOPAY): the charge after each service the
// Commercial Pest Service Agreement authorizes. It is never an invoice term: no payer bills on it and no due date is
// derived from it, so the payer vocabulary above stays the only invoice-term language.
const { AUTOPAY_PAYMENT_TERMS } = require('../../shared/commercial-agreement-terms.cjs');

// Carry the misting SYSTEM identity (GATE_MOSQUITO_MISTING) from the previously persisted proposal onto an incoming one, by line id
// (programs: by label, else by index when the counts match). The editor can change text and prices, but it can never launder the
// identity away by omitting the fields, so the gated and acceptance-pending refusals keep seeing the system. A line with no id
// match (a new line) carries nothing. Returns a new object; the incoming one is not mutated.
function carryMistingIdentity(incoming = {}, saved = {}) {
  const identityOf = (line) => ({
    ...(typeof line?.service === 'string' && /^mosquito_misting(?!_system$)/.test(line.service) ? { service: line.service } : {}),
    ...(line?.originalRequestedService === 'mosquito_misting' ? { originalRequestedService: 'mosquito_misting' } : {}),
  });
  const savedById = new Map();
  const remember = (line) => {
    const identity = identityOf(line);
    if (line?.id && Object.keys(identity).length) savedById.set(line.id, identity);
  };
  for (const building of Array.isArray(saved?.buildings) ? saved.buildings : []) {
    for (const line of Array.isArray(building?.lineItems) ? building.lineItems : []) remember(line);
  }
  // Corrective-work rows carry the same identity fields (pre-push audit P1): carried by id like a line.
  for (const work of Array.isArray(saved?.correctiveWork) ? saved.correctiveWork : []) remember(work);
  const carryLine = (line) => {
    const carried = line && typeof line === 'object' && line.id ? savedById.get(line.id) : null;
    if (!carried) return line;
    const { mistingProposalIdentity } = require('../utils/mosquito-misting-system');
    return mistingProposalIdentity(line) ? line : { ...line, ...carried };
  };
  const out = { ...incoming };
  if (Array.isArray(incoming.buildings)) {
    out.buildings = incoming.buildings.map((building) => {
      if (!building || typeof building !== 'object') return building;
      const key = Array.isArray(building.lineItems) ? 'lineItems' : (Array.isArray(building.line_items) ? 'line_items' : null);
      return key ? { ...building, [key]: building[key].map(carryLine) } : building;
    });
  }
  if (Array.isArray(incoming.correctiveWork)) out.correctiveWork = incoming.correctiveWork.map(carryLine);
  const savedPrograms = Array.isArray(saved?.programs) ? saved.programs : [];
  if (Array.isArray(incoming.programs) && savedPrograms.some((program) => program?.identity === 'mosquito_misting')) {
    // Carry by STABLE ID only (pre-push audit P1: a same-length array with a removed misting program and a new one
    // stamped the identity onto an unrelated program). A legacy saved program with no id matches only an EXACT label.
    const labelOf = (program) => String(program?.label ?? program?.name ?? '').trim().toLowerCase();
    const savedMisting = savedPrograms.filter((program) => program?.identity === 'mosquito_misting');
    out.programs = incoming.programs.map((program) => {
      if (!program || typeof program !== 'object' || program.identity === 'mosquito_misting') return program;
      const match = program.id
        ? savedMisting.find((candidate) => candidate?.id && candidate.id === program.id)
        : savedMisting.find((candidate) => !candidate?.id && labelOf(candidate) && labelOf(candidate) === labelOf(program));
      return match ? { ...program, identity: 'mosquito_misting' } : program;
    });
  }
  return out;
}

function normalizePaymentTerms(value) {
  const t = String(value ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (!t) return null;
  const candidate = t === 'dueonreceipt' ? 'due_on_receipt' : t;
  if (candidate === AUTOPAY_PAYMENT_TERMS) return AUTOPAY_PAYMENT_TERMS;
  return PROPOSAL_PAYMENT_TERMS.includes(candidate) ? candidate : null;
}

// §2/§9 Service programs (slice 1A-ii) — the per-service cards a generated
// commercial agreement is built from. When programs are authored they ARE
// the recurring itemization: computeProposalTotals sums recurring from them
// and the PUT route rejects top-level building line items beside them (one
// source of recurring truth — never two lists that can disagree). Buildings
// demote to DISPLAY-ONLY subdivisions inside a program (name/note, no
// pricing) for multi-building properties.
const PROGRAM_FAMILIES = ['pest', 'lawn', 'tree_shrub', 'mosquito', 'termite', 'rodent', 'other'];

function normalizeProgram(raw = {}) {
  const family = PROGRAM_FAMILIES.includes(String(raw.service || '').trim()) ? String(raw.service).trim() : 'other';
  const mistingIdentity = require('../utils/mosquito-misting-system').mistingProposalIdentity(raw);
  const frequencyPerYear = (() => {
    const n = Number(raw.frequencyPerYear ?? raw.visitsPerYear);
    return Number.isFinite(n) && n >= 1 && n <= 52 ? Math.round(n) : 0;
  })();
  const pricePerApplication = Math.max(0, roundMoney(num(raw.pricePerApplication ?? raw.perApplication, 0)));
  // annual is DERIVED (per-application × frequency), never trusted from the
  // payload — a caller-supplied annual that disagrees with its own factors
  // would let the rendered per-visit math contradict the billed total.
  const annual = roundMoney(pricePerApplication * frequencyPerYear);
  // The builder's visit length in minutes (services/commercial-first-visit.js sizes a self-booked first visit and its
  // series from it). Absent when unset, so a proposal saved before the field normalizes exactly as before.
  const visitMinutes = cleanBoundedInt(raw.visitMinutes, { min: 5, max: 480 });
  return {
    // A stable id (same shape as a line's) so an editor save can carry a program's identity by identity, never by position.
    ...(typeof raw.id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(raw.id) ? { id: raw.id } : {}),
    service: family,
    ...(mistingIdentity ? { identity: 'mosquito_misting' } : {}),
    label: cleanString(raw.label ?? raw.name, 120) || 'Recurring service program',
    frequencyPerYear,
    pricePerApplication,
    annual,
    ...(visitMinutes ? { visitMinutes } : {}),
    taxable: raw.taxable === true,
    note: cleanString(raw.note, 300),
    inclusions: cleanStringList(raw.inclusions, { maxItems: 12, maxLen: 200 }),
    exclusions: cleanStringList(raw.exclusions, { maxItems: 8, maxLen: 160 }),
    // Per-program provenance of GENERATED narrative lines — the builder's
    // family-change resync prunes ONLY lines this program's generation
    // installed, never catalog membership (a hand-authored line matching a
    // stock sentence must survive — codex 1A-ii r17, same doctrine as
    // generatedResponsibilities). Builder-consumed metadata: written by
    // generation, read on reload, rendered on no customer surface.
    generatedInclusions: cleanStringList(raw.generatedInclusions, { maxItems: 12, maxLen: 200 }),
    generatedExclusions: cleanStringList(raw.generatedExclusions, { maxItems: 8, maxLen: 160 }),
    buildings: (Array.isArray(raw.buildings) ? raw.buildings : [])
      .map((b) => ({ name: cleanString(b?.name, 120), note: cleanString(b?.note, 300) }))
      .filter((b) => b.name)
      .slice(0, 12),
  };
}

function normalizePrograms(raw) {
  if (!Array.isArray(raw)) return null;
  const cleaned = raw
    .map(normalizeProgram)
    .filter((program) => program.frequencyPerYear > 0 && program.pricePerApplication > 0)
    .slice(0, 10);
  return cleaned.length ? cleaned : null;
}

function cleanBoundedInt(value, { min, max }) {
  // Number(null) and Number('') are 0 — a blank editor field must stay
  // "unset", never coerce to the 0-means-month-to-month claim the operator
  // didn't select (pre-push codex P1).
  if (value == null || String(value).trim() === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const rounded = Math.round(n);
  return rounded >= min && rounded <= max ? rounded : null;
}

// §10 Commercial terms — the structured agreement block. Free-text `terms`
// demotes to an "Additional terms" override rendered beneath these.
// Bid validity is a separate proposal.validThrough calendar date, enforced
// through expires_at by both proposal authoring and delivery.
function normalizeCommercialTerms(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const terms = {
    paymentTerms: normalizePaymentTerms(raw.paymentTerms),
    initialTermMonths: cleanBoundedInt(raw.initialTermMonths, { min: 0, max: 60 }),
    renewal: cleanString(raw.renewal, 120),
    priceAdjustment: cleanString(raw.priceAdjustment, 160),
    cancellation: cleanString(raw.cancellation, 160),
    accessRequirements: cleanString(raw.accessRequirements, 200),
  };
  return Object.values(terms).some((v) => v !== null) ? terms : null;
}

// What the site is used for, which decides Florida sales tax on pest work (Rule 12A-1.009): homes, apartments,
// condos and their common areas are residential and not taxed, whoever pays; a business building is taxed. The
// builder's pick sets each row's Taxable default (owner 2026-10-28, proposal defaults check). Null when unset (every
// proposal saved before the pick existed).
const BUILDING_USES = new Set(['residential', 'nonresidential']);
function normalizeBuildingUse(raw) {
  const value = String(raw ?? '').trim().toLowerCase();
  return BUILDING_USES.has(value) ? value : null;
}

function normalizeBuilding(raw = {}, index = 0) {
  const lineItems = Array.isArray(raw.lineItems || raw.line_items)
    ? (raw.lineItems || raw.line_items).map(normalizeLineItem)
    : [];
  return {
    name: String(raw.name || raw.label || `Building ${index + 1}`).slice(0, 120),
    note: String(raw.note || '').slice(0, 300) || null,
    lineItems,
  };
}

function parseEstimateData(estimateData) {
  if (!estimateData) return {};
  if (typeof estimateData === 'string') {
    try { return JSON.parse(estimateData) || {}; } catch { return {}; }
  }
  return typeof estimateData === 'object' ? estimateData : {};
}

// Sections whose per-visit price and visit count do NOT prove per-application
// billing: legacy flat-monthly termite rows carry both yet genuinely bill the
// flat monthly (the #2965 carve-out that also keeps them out of
// TIER_BILLED_PER_APP_SECTION_KEYS in estimate-public.js). Only an explicit
// billedPerApplication flag can speak for these.
const AMBIGUOUS_CADENCE_SECTION_KEYS = new Set(['termite_bait', 'termite_bond']);

function sectionKeyForRow(row = {}, candidate = {}) {
  return String(row.service ?? row.serviceCategory ?? candidate.serviceCategory ?? '').toLowerCase();
}

// Recurring lines quoted the way residential plans actually bill — per
// completed application (owner rule 2026-07-23 / 2026-07-31: billing is per
// application or annual prepay, never a flat monthly).
//
// The BILLING LANE is the caller's to establish (estimate-proposal-billing.js
// resolves it live, the way the estimate page does) — this function only
// describes the plan once that lane says per-application. It reads the send
// snapshot's pricing bundle and considers BOTH top-level frequencies and
// serviceCadenceCombos, because an accept that picked independent per-service
// cadences is priced by the matching combo while accepted_frequency_key
// records only the top-level key. Candidates are tried in confidence order
// and the first one that reconciles to the stored annual total wins, so a
// mis-picked cadence can never reach the document.
//
// ── PRICING AUTHORITY ───────────────────────────────────────────────────────
// Which numbers this document may quote depends on where the estimate sits
// between send and acceptance. Enumerated once, here, because fixing these one
// at a time is what produced four rounds of review findings on #3120:
//
//   OUTSTANDING (caller passes livePricing)
//     snapshot served   live bundle == the snapshot   anchor: stored totals
//     lapsed member     reconciled, then live bundle  anchor: reconciled totals
//     snapshot REBUILT  live bundle                   anchor: the default
//                                                     candidate's OWN annual;
//                                                     stored-total matching is
//                                                     SKIPPED, because the
//                                                     route's fast path
//                                                     requires those columns to
//                                                     match, so a rejected
//                                                     snapshot's columns are
//                                                     stale and any "match"
//                                                     against them is a
//                                                     coincidence (#3120 r8)
//     rebuild failed    none — legacy document        (livePricing.unresolved:
//                                                     never silently fall back
//                                                     to the snapshot the route
//                                                     just refused to serve)
//
//   FROZEN (caller passes no livePricing — accepted, price-locked, declined)
//     snapshot matches  frozen send snapshot          anchor: frozen totals
//     snapshot stale    NONE — see below
//
// The frozen-stale case has no authority anywhere and deliberately prints no
// recurring pricing. Acceptance prices from a rebuilt bundle and discards it
// (buildEstimateSendSnapshot, at SEND time, is the only writer of
// sendSnapshot.pricingBundle), so the frozen snapshot can describe a plan the
// accepted totals never matched. customerSelection looks like it should fill
// the gap and does NOT: for lawn / tree&shrub / mosquito TIER plans the accept
// path resolves billingFrequencyKey 'monthly' with visits != 12, so
// billingAmount is the monthly DISPLAY rate, not a per-application charge
// (estimate-public.js, T&S audit 2026-07-18 P1). Deriving 12 applications from
// it prints $45 x 12 for a plan that charges $90 x 6 — and reconciling that
// back to the annual total still passes, because an arithmetic identity cannot
// validate billing semantics (#3120 r8). Closing this row needs acceptance to
// persist a per-application cadence; until then, no line beats a wrong one.
//
// Returns null — legacy monthly synthesis, i.e. today's rendering — whenever
// the plan can't be described this way with confidence: no bundle, a row with
// an unprovable cadence, or lines that don't reconcile. Failing to the old
// document beats asserting a billing cadence the customer isn't on.
// Returns { lines, candidate } or null: the lines AND the candidate cadence (a top-level frequency or a service-cadence
// combo) they were quoted from, so a caller that must describe the SAME plan (the
// monthly average's credit) reads the candidate the document used, never a guess.
const FLAT_MONTHLY_SECTION_KEYS = new Set(['termite_bait', 'termite_bond', 'mosquito_misting']);

function isFlatMonthlySection(section) {
  return Boolean(section) && (FLAT_MONTHLY_SECTION_KEYS.has(section) || section.startsWith('termite_bond'));
}

function syntheticFallbackBundleForEstimate(estimate) {
  return {
    fallback: 'no_engine_inputs',
    frequencies: [{
      key: 'quarterly',
      label: 'Quarterly',
      monthly: num(estimate.monthly_total) || null,
      annual: num(estimate.annual_total) || null,
      perVisit: null,
    }],
  };
}

function repairedFallbackBundleForProposal(bundle, estimate, estimateData) {
  let repairFallbackPerApplicationBundle;
  try {
    ({ repairFallbackPerApplicationBundle } = require('../routes/estimate-public'));
  } catch {
    return bundle;
  }
  if (typeof repairFallbackPerApplicationBundle !== 'function') return bundle;
  if (bundle && bundle.fallback === 'no_engine_inputs') {
    return repairFallbackPerApplicationBundle(bundle, estimate, estimateData);
  }
  if (bundle || !Array.isArray(estimateData?.engineResult?.lineItems)) return bundle;
  const repaired = repairFallbackPerApplicationBundle(syntheticFallbackBundleForEstimate(estimate), estimate, estimateData);
  const rows = repaired?.frequencies?.[0]?.perServiceTreatments;
  return Array.isArray(rows) && rows.length > 0 ? repaired : null;
}

function lineHasNonMonthlyCadence(line) {
  if (!line || !(Number(line.annual) > 0 || Number(line.monthly) > 0)) return false;
  const visits = Number(line.visitsPerYear ?? line.visits ?? line.appsPerYear);
  if (Number.isFinite(visits) && visits > 0 && visits !== 12) return true;
  const freq = String(line.frequency ?? line.cadence ?? '').trim().toLowerCase();
  return Boolean(freq) && freq !== 'monthly' && freq !== '12';
}

function isQuarterlyFallbackSnapshot(snap) {
  if (!snap || snap.fallback !== 'no_engine_inputs') return false;
  return Array.isArray(snap.frequencies) && snap.frequencies[0]?.key === 'quarterly';
}

function lineIsExplicitMonthlyCadence(line) {
  if (!line || !(Number(line.annual) > 0 || Number(line.monthly) > 0)) return false;
  const visits = Number(line.visitsPerYear ?? line.visits ?? line.appsPerYear);
  if (Number.isFinite(visits) && visits === 12) return true;
  const freq = String(line.frequency ?? line.cadence ?? '').trim().toLowerCase();
  return freq === 'monthly' || freq === '12';
}

function hasNonMonthlyRecurringCadence(estimateData) {
  if (!estimateData || typeof estimateData !== 'object') return false;
  const lines = Array.isArray(estimateData.engineResult?.lineItems) ? estimateData.engineResult.lineItems : [];
  if (lines.some(lineHasNonMonthlyCadence)) return true;
  const pestFreq = String(estimateData.services?.pest?.frequency || '').trim().toLowerCase();
  if (Boolean(pestFreq) && pestFreq !== 'monthly') return true;
  if (lines.some(lineIsExplicitMonthlyCadence) || pestFreq === 'monthly') return false;
  return isQuarterlyFallbackSnapshot(estimateData.sendSnapshot?.pricingBundle);
}

function preservesMonthlyMembershipLine(estimateData, recurringMode) {
  if (recurringMode === 'monthly_membership') return true;
  const snap = estimateData && estimateData.membershipSnapshot;
  return Boolean(snap && snap.isExistingCustomer === true && snap.billingMode !== 'per_application');
}

function legacyFallbackRecurringLine(estimate, estimateData, recurringMode = 'legacy') {
  if (!preservesMonthlyMembershipLine(estimateData, recurringMode)) {
    const reconciled = reconciledLegacyQuarterlyLine(estimate, estimateData);
    if (reconciled) return reconciled;
    if (hasNonMonthlyRecurringCadence(estimateData)) return null;
  }
  const monthly = num(estimate.monthly_total);
  return monthly > 0
    ? normalizeLineItem({ description: 'Recurring service plan', unitPrice: monthly, frequency: 'monthly' })
    : null;
}

function reconciledLegacyQuarterlyLine(estimate, estimateData) {
  const snap = estimateData && estimateData.sendSnapshot ? estimateData.sendSnapshot.pricingBundle : null;
  const repaired = repairedFallbackBundleForProposal(snap, estimate, estimateData);
  if (!repaired || repaired.fallback !== 'no_engine_inputs') return null;
  const first = Array.isArray(repaired.frequencies) ? repaired.frequencies[0] : null;
  const rows = first && Array.isArray(first.perServiceTreatments) ? first.perServiceTreatments : [];
  if (rows.length !== 1) return null;
  const row = rows[0];
  const price = num(row.displayPrice);
  const annualTotal = num(estimate.annual_total);
  if (!(price > 0) || Math.round(num(row.visitsPerYear)) !== 4) return null;
  if (annualTotal > 0 && Math.abs(roundMoney(price * 4) - annualTotal) >= 0.01) return null;
  return normalizeLineItem({
    description: `${row.label || row.service || 'Recurring service'} — 4 applications/yr`,
    unitPrice: price,
    frequency: 'quarterly',
    taxable: false,
  });
}

function perApplicationRecurringResolution(estimate = {}, estimateData = {}, livePricing = null) {
  // An UNLOCKED estimate whose rebuild failed must not silently fall back to
  // the send snapshot — that snapshot may be exactly the retired / below-floor
  // / stale-membership bundle buildPricingBundle exists to reject. Absence of
  // live pricing means "frozen"; unresolved means "unknown", and unknown
  // renders the legacy document (#3120 r8).
  if (livePricing?.unresolved === true) return null;
  const rawBundle = livePricing?.bundle || estimateData?.sendSnapshot?.pricingBundle;
  const bundle = repairedFallbackBundleForProposal(rawBundle, estimate, estimateData);
  if (!bundle || typeof bundle !== 'object') return null;

  const frequencies = (Array.isArray(bundle.frequencies) ? bundle.frequencies : [])
    .filter((entry) => entry && entry.quoteRequired !== true);
  const combos = (Array.isArray(bundle.serviceCadenceCombos) ? bundle.serviceCadenceCombos : [])
    .filter((combo) => combo && combo.quoteRequired !== true
      && Array.isArray(combo.perServiceTreatments) && combo.perServiceTreatments.length > 0);
  if (frequencies.length === 0 && combos.length === 0) return null;

  const acceptedKey = String(estimate.accepted_frequency_key || '').trim();
  const annualTotal = num(estimate.annual_total);
  const monthlyTotal = num(estimate.monthly_total);
  const matchesAnnual = (c) => annualTotal > 0 && Math.abs(num(c.annual) - annualTotal) < 0.01;
  const matchesMonthly = (c) => monthlyTotal > 0 && Math.abs(num(c.monthly) - monthlyTotal) < 0.01;
  const matchesKey = (c) => !!acceptedKey && (c.key === acceptedKey || c.billingFrequencyKey === acceptedKey);
  // Combos first within each tier: when a combo and a top-level frequency
  // both match the stored totals, the combo carries the per-service rows the
  // accept path actually priced.
  const all = [...combos, ...frequencies];
  const ordered = [
    ...all.filter((c) => matchesAnnual(c) && matchesKey(c)),
    ...all.filter((c) => matchesAnnual(c) && !matchesKey(c)),
    ...all.filter((c) => !matchesAnnual(c) && matchesMonthly(c)),
    ...all.filter((c) => !matchesAnnual(c) && !matchesMonthly(c) && matchesKey(c)),
  ];
  // The plan-level manual credit lives on the BUNDLE (withManualDiscount)
  // and on top-level frequencies; buildServiceCadenceCombos omits it from
  // combo entries, whose annual is nonetheless net of it (codex #3120 r2).
  const bundleCredit = num(bundle.manualDiscount?.recurringAmount ?? bundle.manualDiscount?.amount);
  // A REBUILT bundle (the route refused to fast-path the snapshot) leaves the
  // stored columns describing the rejected plan, so any candidate "matching"
  // them matches a stale number by coincidence — two lawn tiers pinned to the
  // same floor is enough. Acceptance with no selectedFrequency takes the
  // default cadence, so that is the only defensible pick here (#3120 r8).
  const orderedForBundle = livePricing && livePricing.snapshotHit !== true ? [] : ordered;
  for (const candidate of orderedForBundle) {
    const lines = perApplicationLinesForCandidate(candidate, estimate, { annualTotal, bundleCredit });
    if (lines) return { lines, candidate };
  }
  // OUTSTANDING + rebuilt snapshot: nothing matched the stored columns because
  // they are stale by construction (see the authority table above). Quote the
  // cadence the page defaults to, anchored on its own annual — the guard is
  // re-anchored, not dropped, so a candidate whose rows do not add up to its
  // own annual is still rejected.
  const fallback = livePricing?.defaultCandidate;
  if (fallback && num(fallback.annual) > 0) {
    const lines = perApplicationLinesForCandidate(fallback, estimate, {
      annualTotal: num(fallback.annual),
      bundleCredit,
    });
    if (lines) return { lines, candidate: fallback };
  }
  return null;
}


function candidateRowName(row, hasRows, rowlessName) {
  if (!hasRows) return rowlessName;
  return row.label || row.service || 'Recurring service';
}

function candidateRowDraft(row, candidate, hasRows, rowlessName) {
  const visits = Math.round(num(row.visitsPerYear ?? candidate.visitsPerYear));
  const perApplication = num(row.displayPrice ?? row.perTreatment);
  const monthly = num(row.monthly);
  const section = sectionKeyForRow(row, candidate);
  // A per-visit price and a visit count describe per-application billing
  // once the caller's lane says so — EXCEPT on the sections where legacy
  // flat-monthly payloads look identical, which need THIS ROW's own flag
  // (an entry-level flag describes the entry, not its termite rider).
  // Combo rows never carry the flag (the backfill walks only frequencies)
  // and every real combo carries a mandatory pest row, so inferring from
  // the row alone is what makes combos describable at all (codex #3120 r2).
  const hasPerApp = perApplication > 0 && visits > 0;
  // One visit a year is the yearly termite plan: one bill a year, never a flat month.
  const provable = !AMBIGUOUS_CADENCE_SECTION_KEYS.has(section) || row.billedPerApplication === true
    || (section === 'termite_bait' && visits === 1);
  if (hasPerApp && provable) {
    const name = candidateRowName(row, hasRows, rowlessName);
    return { draft: { name, visits, perApplication, annual: roundMoney(perApplication * visits) } };
  }
  if (monthly > 0 && hasRows && isFlatMonthlySection(section)) {
    // Flat-monthly rows (termite bait monitoring) genuinely charge a
    // monthly amount on accept — keep the honest label, even when an unflagged
    // legacy row also carries derived per-treatment fields. Never turn a
    // rowless/unitemized fallback billing month into a monthly cadence.
    const name = candidateRowName(row, hasRows, rowlessName);
    return { draft: { name, monthly, annual: roundMoney(monthly * 12) } };
  }
  // Priced, but missing a provable per-application or flat-monthly cadence.
  // Rows with neither price are display-only; dropping one that DID carry
  // dollars fails the reconcile below.
  return (hasPerApp || monthly > 0) ? null : { skip: true };
}

// One candidate cadence (a top-level frequency or a serviceCadenceCombo) →
// its per-application lines, or null if it can't be described or priced.
function perApplicationLinesForCandidate(candidate, estimate, { annualTotal, bundleCredit = 0 }) {
  // Split entries carry per-service treatment rows; rowless single-service
  // entries carry perTreatment/visitsPerYear on the frequency itself — but
  // their label is the CADENCE name ("Bi-monthly"), so the service name comes
  // from the estimate instead.
  const hasRows = Array.isArray(candidate.perServiceTreatments) && candidate.perServiceTreatments.length > 0;
  const rows = hasRows ? candidate.perServiceTreatments : [candidate];
  const rowlessName = String(estimate.service_interest || '').trim() || 'Recurring service plan';
  const drafts = [];
  for (const row of rows) {
    const resolved = candidateRowDraft(row, candidate, hasRows, rowlessName);
    if (!resolved) return null;
    if (resolved.draft) drafts.push(resolved.draft);
  }
  if (drafts.length === 0) return null;

  // Reconcile against the stored annual total, which is authoritative (accept
  // stamps it, and it is what the plan bills) — this picks the right CADENCE,
  // it does not reprice one. A plan-level manual credit is priced into the
  // cadence total, while a multi-service plan's per-service treatment rows
  // stay pre-credit (estimate-public.js treatmentDisplayPrice applies only the
  // tier discount), so a gap of exactly the declared credit still identifies
  // this candidate.
  //
  // Rounding is not a mismatch: each application price and each month of the
  // cadence total is rounded to the cent (a v1 cadence annual is its rounded
  // monthly x 12, net of a rounded monthly credit slice), so the two sides can
  // sit a few cents apart. A missing service, a wrong cadence or a wrong
  // credit is off by dollars.
  //
  // The rows are then quoted UNSCALED, because that is what the customer is
  // actually charged: the accepted first-application amount comes from the
  // unscaled treatment rows and multi-service plans stay pre-credit with no
  // discount itemization, so allocating the credit into the per-application
  // prices would print figures the invoice never charges (codex #3120 r4).
  // Nothing on this document contradicts that — a per-application plan prints
  // no recurring roll-up for the unscaled rows to disagree with.
  const gross = roundMoney(drafts.reduce((acc, d) => acc + d.annual, 0));
  const roundingTolerance = 0.01 * (drafts.reduce((acc, d) => acc + (d.visits || 0), 0) + 12);
  if (annualTotal > 0 && Math.abs(gross - annualTotal) > roundingTolerance) {
    const creditAnnual = num(candidate.manualDiscount?.recurringAmount ?? candidate.manualDiscount?.amount)
      || num(bundleCredit);
    if (!(creditAnnual > 0) || Math.abs(gross - creditAnnual - annualTotal) > roundingTolerance || !(gross > 0)) return null;
  }

  return drafts.map((draft) => (draft.visits
    ? normalizeLineItem({
      description: `${draft.name} — ${draft.visits} application${draft.visits === 1 ? '' : 's'}/yr`,
      unitPrice: draft.perApplication,
      frequency: 'per_application',
      visitsPerYear: draft.visits,
      taxable: false,
    })
    : normalizeLineItem({
      description: draft.name,
      unitPrice: draft.monthly,
      frequency: 'monthly',
      taxable: false,
    })));
}

function isAcceptedRecurringDualOption(estimate) {
  return estimate?.status === 'accepted' && estimate.accepted_service_mode === 'recurring' && Boolean(estimate.show_one_time_option);
}

function dropUnselectedOneTimePestRows(rows, estimate) {
  if (!isAcceptedRecurringDualOption(estimate)) return rows;
  return rows.filter((row) => String(row?.service || '').trim().toLowerCase() !== 'one_time_pest');
}

function pushFallbackOneTimeLine(lineItems, raw, estimate) {
  if (isAcceptedRecurringDualOption(estimate) && String(raw?.service || '').trim().toLowerCase() === 'one_time_pest') return;
  lineItems.push(normalizeLineItem(raw));
}

function shouldEmitGenericOneTimeFallback(lineItems, estimate, keptOneTimeRows) {
  if (lineItems.some((item) => item.frequency === 'one_time')) return false;
  if (!isAcceptedRecurringDualOption(estimate)) return true;
  return keptOneTimeRows.some((row) => row && row.kind === 'charge' && num(row.amount) > 0);
}

function filterAcceptedModeProposalLines(lineItems, estimate) {
  if (estimate?.status === 'accepted' && estimate.accepted_service_mode === 'one_time') {
    return lineItems.filter((item) => item.frequency === 'one_time');
  }
  return lineItems;
}

// The free station setup prints last, whether the one-time rows print or a discount leaves one total in their place.
function pushNoChargeSetup(lineItems, oneTimeRows) {
  const row = oneTimeRows.find((r) => r && isNoChargeStationSetup(r));
  if (row) lineItems.push(normalizeLineItem({ service: row.service, description: row.label || 'Station setup', noCharge: true, unitPrice: 0, frequency: 'one_time', taxable: false }));
}

// Build a single-building fallback proposal from the engine line items /
// estimate fields so ANY estimate can still produce a PDF even before the
// operator has authored an explicit multi-building proposal.
function synthesizeFallbackProposal(estimate = {}, estimateData = {}, { recurringMode = 'legacy', livePricing = null } = {}) {
  const perApplicationMode = recurringMode === 'per_application';
  const lineItems = perApplicationMode
    ? [...(perApplicationRecurringResolution(estimate, estimateData, livePricing)?.lines || [])]
    : [];
  const havePerApplicationRecurring = lineItems.length > 0;
  // A per-application plan whose lines could not be derived (no snapshot, or a
  // reconcile failure) prints NO recurring pricing rather than reverting to
  // the monthly copy the rule forbids for this lane (pre-push r5). One-time
  // work and the rest of the document are unaffected; the customer's price is
  // on the estimate page and in the plan's own paperwork.
  const suppressRecurringPricing = perApplicationMode && !havePerApplicationRecurring;
  const engineLines = Array.isArray(estimateData?.sendSnapshot?.pricingBundle?.lineItems)
    ? estimateData.sendSnapshot.pricingBundle.lineItems
    : Array.isArray(estimateData?.lineItems)
    ? estimateData.lineItems
    : [];

  for (const line of engineLines) {
    const monthly = num(line.monthlyPrice ?? line.monthly_price);
    const oneTime = num(line.oneTimePrice ?? line.onetime_price ?? line.oneTime);
    if (monthly > 0) {
      // The per-application lines already cover the recurring side.
      if (havePerApplicationRecurring || suppressRecurringPricing) continue;
      lineItems.push(normalizeLineItem({
        service: line.service,
        description: line.displayName || line.name || line.service || 'Recurring service',
        unitPrice: monthly,
        frequency: 'monthly',
        taxable: false,
      }));
    } else if (oneTime > 0) {
      pushFallbackOneTimeLine(lineItems, { service: line.service, description: line.displayName || line.name || line.service || 'One-time service', unitPrice: oneTime, frequency: 'one_time', taxable: false }, estimate);
    }
  }

  // One-time work the engine itemized (result.oneTime rows — rodent
  // trapping + per-section exclusion, a flea package, …) prints as those
  // rows, matching the estimate page (owner 2026-08-27), but ONLY when the
  // rows account for the stored one-time total to the cent: a manual
  // one-time discount or an engine adjustment lives outside these rows,
  // and printing rows that don't sum to the total would quote a number
  // the page never showed. Otherwise the single total line below stands.
  let keptOneTimeRows = [];
  if (!lineItems.some((item) => item.frequency === 'one_time')) {
    const oneTimeTotal = num(estimate.onetime_total);
    // The page's own normalizer: reads result OR engineResult (agent
    // estimates persist the latter), merges items + specItems + the nested
    // results bucket, dedupes, and classifies rows — so the PDF prints
    // exactly the rows the estimate page prints. Lazy require: the route
    // module requires this service lazily too; loading it at module scope
    // would create a cycle.
    // The frozen/live pricing bundle is the page's own itemization: a sent
    // estimate that persists only engineInputs keeps its per-section rows
    // under sendSnapshot.pricingBundle.oneTimeBreakdown (or the caller's
    // livePricing bundle) while the raw data has no result at all (codex
    // #3521 r16 P2). Read those first; re-normalize raw data only when no
    // bundle rows exist.
    let normalizedRows = [];
    const bundleRows = livePricing?.bundle?.oneTimeBreakdown?.items
      ?? estimateData?.sendSnapshot?.pricingBundle?.oneTimeBreakdown?.items;
    if (Array.isArray(bundleRows) && bundleRows.length > 0) {
      normalizedRows = bundleRows;
    } else {
      try {
        const { normalizeOneTimeBreakdown } = require('../routes/estimate-public');
        if (typeof normalizeOneTimeBreakdown === 'function') {
          normalizedRows = normalizeOneTimeBreakdown(estimateData).items || [];
        }
      } catch (_) { normalizedRows = []; }
    }
    // Charged rows must reconcile; rows a service credit zeroed print too,
    // as "(Included)" at $0 — they are approved scope the page shows and
    // the PDF must not drop (codex #3521 r4 P1).
    keptOneTimeRows = dropUnselectedOneTimePestRows(normalizedRows, estimate);
    normalizedRows = keptOneTimeRows;
    const charged = normalizedRows.filter((row) => row && row.kind === 'charge' && num(row.amount) > 0);
    const included = normalizedRows.filter((row) => row && row.kind === 'included' && !isNoChargeStationSetup(row));
    const rowsTotal = Math.round(charged.reduce((sum, row) => sum + num(row.amount), 0) * 100) / 100;
    // Included-only (every row comped, stored total $0) still prints the
    // approved scope — the charged sum ($0) reconciles to the $0 total.
    if ((charged.length > 0 || included.length > 0) && Math.abs(rowsTotal - oneTimeTotal) < 0.005) {
      for (const row of normalizedRows) {
        const isCharged = charged.includes(row);
        if (!isCharged && !included.includes(row)) continue;
        lineItems.push(normalizeLineItem({
          service: row.service,
          description: isCharged
            ? (row.label || row.service || 'One-time service')
            : `${row.label || row.service || 'One-time service'} (Included)`,
          unitPrice: isCharged ? num(row.amount) : 0,
          frequency: 'one_time',
          taxable: false,
          // A row priced per application (an area add-on) keeps its unit: see normalizeLineItem.
          ...(row.priceUnit === 'application' ? { priceUnit: 'application' } : {}),
        }));
      }
    }
  }

  // Last-ditch: fill whichever side is still missing from the stored totals
  // so the PDF still shows a number rather than an empty table. Never print a
  // billing month as a treatment cadence on a known non-monthly recurring plan.
  if (!suppressRecurringPricing && !lineItems.some((item) => item.frequency !== 'one_time')) {
    const fallbackLine = legacyFallbackRecurringLine(estimate, estimateData, recurringMode);
    if (fallbackLine) lineItems.push(fallbackLine);
  }
  const oneTime = num(estimate.onetime_total);
  if (oneTime > 0 && shouldEmitGenericOneTimeFallback(lineItems, estimate, keptOneTimeRows)) {
    lineItems.push(normalizeLineItem({ description: 'One-time service', unitPrice: oneTime, frequency: 'one_time' }));
  }
  pushNoChargeSetup(lineItems, keptOneTimeRows);

  return {
    enabled: false,
    synthesized: true,
    // Synthesized fallbacks serve ANY estimate (incl. the customer-facing
    // /api/estimates/:token/pdf download) — a residential quote must not be
    // headed "Commercial Service Proposal". Authored proposals keep their
    // stored title (the commercial modal's default).
    title: 'Service Proposal',
    buildings: [{ name: estimate.address || 'Service location', note: null, lineItems: filterAcceptedModeProposalLines(lineItems, estimate) }],
  };
}

/**
 * A row belongs to the Commercial Proposal editor when a proposal is
 * authored (enabled) OR machine-scaffolded by the estimator engine's
 * commercial lane (scaffold, enabled:false). A disabled scaffold must not
 * enter the normal edit flow: the list would offer "Edit estimate" and
 * edit-source would report it editable, but the revise write rejects
 * COMMERCIAL rows — the operator would lose their edits at save time.
 */
function isCommercialProposalData(estimateData) {
  const proposal = parseEstimateData(estimateData)?.proposal;
  return proposal?.enabled === true || proposal?.scaffold === true;
}

/**
 * Normalize whatever is stored in estimate_data.proposal into a stable shape.
 * Falls back to a synthesized single-building proposal when none is authored.
 *
 * @param {object} estimate
 * @param {{ recurringMode?: 'legacy'|'per_application' }} [options]
 *   How a SYNTHESIZED proposal quotes its recurring lines. Defaults to
 *   'legacy' (the flat-monthly engine lines this has always produced).
 *   **Rendering-only**: the richer modes are opt-in from the PDF path and
 *   never from the Commercial Proposal editor's read — the editor's
 *   FREQUENCY_OPTIONS/PER_YEAR map has no per_application cadence and its
 *   payload round-trip drops visitsPerYear, so a promoted line would save back
 *   with no occurrence count and annualize to $0, overwriting the estimate's
 *   authoritative annual_total on PUT.
 *
 * @returns {{ enabled, synthesized, title, preparedFor, propertyAddress,
 *   taxRate, taxLabel, terms, buildings: Array }}
 */
function normalizeProposal(estimate = {}, { recurringMode = 'legacy', livePricing = null } = {}) {
  const estimateData = parseEstimateData(estimate.estimate_data ?? estimate.estimateData);
  const stored = estimateData.proposal;

  // A stored proposal is authoritative when it carries ANY itemization:
  // legacy building line items, (1A-ii) service programs, or corrective
  // work alone — a one-time-only commercial proposal is corrective-work-
  // only by design. None of these may fall through to the synthesized
  // fallback (which would double the charge beside them).
  const storedHasBuildings = stored && Array.isArray(stored.buildings) && stored.buildings.length;
  const storedHasPrograms = stored && Array.isArray(stored.programs) && stored.programs.length;
  const storedHasCorrective = stored && Array.isArray(stored.correctiveWork) && stored.correctiveWork.length;
  const base = storedHasBuildings || storedHasPrograms || storedHasCorrective
    ? stored
    : synthesizeFallbackProposal(estimate, estimateData, { recurringMode, livePricing });

  const buildings = (Array.isArray(base.buildings) ? base.buildings : []).map(normalizeBuilding);
  const buildingUse = normalizeBuildingUse(base.buildingUse);

  return {
    enabled: base.enabled === true,
    synthesized: base.synthesized === true,
    title: String(base.title || 'Commercial Service Proposal').slice(0, 160),
    preparedFor: String(base.preparedFor || estimate.customer_name || '').slice(0, 160),
    propertyAddress: String(base.propertyAddress || estimate.address || '').slice(0, 200),
    taxRate: Math.min(1, Math.max(0, num(base.taxRate, 0))),
    taxLabel: String(base.taxLabel || 'Sales tax').slice(0, 60),
    // Present only when picked, so a proposal saved before the pick keeps its exact shape.
    ...(buildingUse ? { buildingUse } : {}),
    terms: base.terms ? String(base.terms).slice(0, 2000) : null,
    ...(base.validThrough ? { validThrough: base.validThrough } : {}),
    buildings,
    // Structured sections (slice 1A-i) — null when absent, so legacy
    // proposals round-trip and render exactly as before. Read from the
    // STORED proposal only: the synthesized fallback never authors these.
    // Deliberately NO accountManager field yet — every customer surface
    // uses the shared constant, and a storage-only field would just force
    // saves to preserve dead state; it lands with its authoring + rendering
    // slice (codex #3297 r3, same rule as validDays).
    propertyScope: normalizePropertyScope(base.propertyScope),
    programs: normalizePrograms(base.programs),
    correctiveWork: normalizeCorrectiveWork(base.correctiveWork),
    customerResponsibilities: normalizeCustomerResponsibilities(base.customerResponsibilities),
    generatedResponsibilities: normalizeGeneratedResponsibilities(base.generatedResponsibilities),
    commercialTerms: normalizeCommercialTerms(base.commercialTerms),
  };
}

function annualizedAmount(item) {
  if (item.frequency === 'one_time') return 0;
  const occ = item.frequency === 'per_application'
    ? (Number(item.visitsPerYear) || 0)
    : (OCCURRENCES_PER_YEAR[item.frequency] || 0);
  return roundMoney(item.amount * occ);
}

/**
 * Compute recurring / one-time / tax totals for a normalized proposal.
 * Tax is applied only to lines flagged `taxable`, at the proposal taxRate.
 */
function computeProposalTotals(proposal) {
  const taxRate = num(proposal?.taxRate, 0);
  let annualRecurring = 0;
  let oneTime = 0;
  let taxableAnnualRecurring = 0;
  let taxableBuildingsAnnual = 0;
  let taxableOneTime = 0;

  for (const building of proposal.buildings || []) {
    for (const item of building.lineItems || []) {
      if (item.frequency === 'one_time') {
        oneTime += item.amount;
        if (item.taxable) taxableOneTime += item.amount;
      } else {
        const annual = annualizedAmount(item);
        annualRecurring += annual;
        if (item.taxable) {
          taxableAnnualRecurring += annual;
          taxableBuildingsAnnual += annual;
        }
      }
    }
  }

  // Structured corrective-work lines (slice 1A-i) are real one-time charges —
  // they fold into the one-time totals exactly like a one_time line item, so
  // the operator authors remediation once, in its own section, without a
  // shadow line item to keep in sync.
  for (const work of proposal.correctiveWork || []) {
    oneTime += work.amount;
    if (work.taxable) taxableOneTime += work.amount;
  }

  // Service programs (slice 1A-ii) are the recurring itemization when
  // authored — the PUT route rejects top-level building line items beside
  // them, so this never double-counts a legacy buildings list.
  // Program tax rounds PER APPLICATION × cadence, exactly how billing
  // collects it (proposal-win's acceptance invoice and every ongoing
  // per-application invoice each round that application's tax) — an
  // annual-bucket rounding can display tax the invoices never collect
  // ($100.07 × 4 at 7%: bucket says $28.02, four invoices collect $28.00)
  // (pre-push codex r15b P0). Buildings keep the bucket (their invoices
  // bill periods, and programs never coexist with them).
  let programTax = 0;
  for (const program of proposal.programs || []) {
    annualRecurring += program.annual;
    if (program.taxable) {
      taxableAnnualRecurring += program.annual;
      programTax += roundMoney(program.pricePerApplication * taxRate) * program.frequencyPerYear;
    }
  }

  annualRecurring = roundMoney(annualRecurring);
  oneTime = roundMoney(oneTime);
  const monthlyEquivalent = roundMoney(annualRecurring / 12);
  const recurringTax = roundMoney(roundMoney(taxableBuildingsAnnual * taxRate) + programTax);
  const oneTimeTax = roundMoney(taxableOneTime * taxRate);
  const totalTax = roundMoney(recurringTax + oneTimeTax);

  return {
    annualRecurring,
    monthlyEquivalent,
    oneTime,
    taxRate,
    taxableAnnualRecurring: roundMoney(taxableAnnualRecurring),
    taxableOneTime: roundMoney(taxableOneTime),
    recurringTax,
    oneTimeTax,
    totalTax,
    // Grand total = full first-year cost (annual recurring + one-time) + tax.
    firstYearTotal: roundMoney(annualRecurring + oneTime + totalTax),
    hasTax: totalTax > 0,
    isMultiBuilding: (proposal.buildings || []).length > 1,
  };
}

module.exports = {
  FREQUENCIES,
  FREQUENCY_LABELS,
  OCCURRENCES_PER_YEAR,
  normalizeFrequency,
  normalizeLineItem,
  normalizeBuilding,
  normalizePropertyScope,
  normalizeCorrectiveWork,
  normalizeCustomerResponsibilities,
  normalizeCommercialTerms,
  normalizeBuildingUse,
  normalizePrograms,
  PROGRAM_FAMILIES,
  normalizePaymentTerms,
  PROPOSAL_PAYMENT_TERMS,
  normalizeProposal,
  carryMistingIdentity,
  perApplicationRecurringResolution,
  annualizedAmount,
  computeProposalTotals,
  isCommercialProposalData,
};

// The server-owned provenance marker PUT /:id/proposal stamps on every
// proposal it writes (proposal.provenance.source). The pricing-authority
// send gate exempts an authored proposal only on this marker (#3750).
module.exports.PROPOSAL_PROVENANCE_SOURCE = 'proposal-editor';
module.exports.isProposalAuthoredByEditor = function isProposalAuthoredByEditor(proposal) {
  return !!proposal && proposal.enabled === true && proposal?.provenance?.source === 'proposal-editor';
};
