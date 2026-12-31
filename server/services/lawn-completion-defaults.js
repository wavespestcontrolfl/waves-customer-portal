/** Editable completion defaults projected from the existing appointment planner.
 * No application record, profile update, inventory write or delivery occurs here.
 */
const { gateEnvValue } = require('../config/feature-gates');
const bermudaRemoval = require('./lawn-bermuda-removal');
const { stepOptionFields } = bermudaRemoval;
const { addressKey } = require('./customer-properties');
const history = require('./lawn-assessment-history');
const { etCalendarDayOf } = require('../utils/datetime-et');
const { calculateLawnOverallScore, resolveStressDamage } = require('../../shared/lawn-scores.cjs');
const { detectServiceLine } = require('./service-report/service-line-configs');
const { normalizeInventoryUnit } = require('./inventory-units');
const { isServingProtocol } = require('./lawn-program');
const { correctedMethod } = require('./service-report/report-cleanup-1020');

function lawnCompletionDefaultsEnabled() {
  return gateEnvValue('GATE_LAWN_COMPLETION_DEFAULTS') && gateEnvValue('GATE_LAWN_PROPERTY_HISTORY');
}

function scoreRow(row) {
  if (!row) return null;
  return {
    id: row.id, visitId: history.resolveVisit(row).visitId, date: row.visit_date,
    turf_density: row.turf_density, weed_suppression: row.weed_suppression,
    color_health: row.color_health, stress_damage: resolveStressDamage(row),
    fungus_control: row.fungus_control, thatch_level: row.thatch_level,
    overall_score: calculateLawnOverallScore(row),
  };
}

async function loadLawnCompletionContext(service, knex) {
  const prior = await history.historyBeforeVisit({
    customerId: service.customer_id, scheduledService: service,
    throughVisitDate: etCalendarDayOf(service.scheduled_date),
  }, knex);
  const installed = await history.installedForVisit({ customerId: service.customer_id, serviceId: service.id }, knex);
  const currentHistory = installed ? await history.historyForAssessment(installed, { knex }) : null;
  const resolvedHistory = currentHistory || prior;
  const scope = resolvedHistory.scope;
  const rows = resolvedHistory.rows;
  const current = currentHistory?.current || null;
  // The turf profile is still customer-owned. Until property templates land,
  // its area/grass can seed only the proven current home, never a second lawn.
  // The proof compares the VISIT's address: the plan query joins the
  // customers row onto the unprefixed address fields, so an appointment
  // stamped to a second address (service_address_*) must be keyed by that
  // stamp, not by the account address the sole saved property matches. The
  // scope resolver already withholds a property under conflicting stamped
  // evidence; this keeps the direct check honest on its own (Codex #4113 P1).
  const visitAddress = service.service_address_line1 ? {
    address_line1: service.service_address_line1, address_line2: service.service_address_line2,
    city: service.service_address_city, zip: service.service_address_zip,
  } : service;
  const propertyMatchesProfile = !!(scope.propertyId && visitAddress.address_line1
    && scope.propertyAddressKey === addressKey(visitAddress));
  const attempts = await history.assessmentQuery(service.customer_id, knex, { confirmed: false })
    .where('ss.id', service.id).orderBy('la.created_at', 'desc').orderBy('la.id', 'desc');
  const latestAssessment = scope.propertyId ? attempts.find((row) => history.isEligible(row, scope)) || resolvedHistory.previous : null;
  return {
    propertyId: scope.propertyId, propertyMatchesProfile, latestAssessment,
    // The two keys the proof compared, so the completion transaction can
    // rebuild them from the LOCKED customer/visit/property rows and abort
    // when an address edit committed after the plan was built (Codex #4113 P2).
    addressProof: {
      // The scope keeps the candidate key after withholding its id; the proof carries a key only for a proven id.
      propertyId: scope.propertyId, propertyAddressKey: scope.propertyId ? scope.propertyAddressKey : null,
      visitAddressKey: visitAddress.address_line1 ? addressKey(visitAddress) : null,
      stamped: !!service.service_address_line1,
    },
    isLawn: detectServiceLine(service.service_type) === 'lawn',
    history: {
      available: !!scope.propertyId,
      rows: rows.map(scoreRow), current: scoreRow(current),
      previous: scoreRow(resolvedHistory.previous),
      baseline: scoreRow(resolvedHistory.baseline),
      progress: history.progress(rows, current || resolvedHistory.previous),
    },
  };
}

function completionMethod(item, protocolProduct) {
  // The operating layer's explicit mode wins over the field-reference line
  // parse: classifyProtocolLine tags every SpeedZone line SPOT_ALLOWANCE, yet
  // the seeded Bahia March row is application_mode 'broadcast'. Only a row
  // without an explicit mode lets the parsed scope decide (Codex r13 P1).
  const mode = protocolProduct?.applicationMode;
  if (mode === 'spot' || (!mode && item.scope?.includes('SPOT'))) return 'spot_treatment';
  // A granular product is never planned with a broadcast spray method.
  if (item.product?.applicationMethod) return correctedMethod(item.product.applicationMethod, item.product);
  // Weighed WDG/WG/WSG/WP concentrates are still sprayed. The catalog
  // formulation, never the quantity unit, distinguishes spreader granules
  // ('Granule (G)', 'Granular pre-emergent on fertilizer', 'Granular bait')
  // from tank mixes ('Water-dispersible granule (WDG)').
  const formulation = String(item.product?.formulation || '').trim();
  const dispersible = /water[- ]?(dispersible|soluble)|\b(WDG|WG|WSG|WP|SP|DF)\b/i.test(formulation);
  const granular = /granul|\(G\)|^G$/i.test(formulation);
  return granular && !dispersible ? 'granular_broadcast' : 'broadcast_spray';
}

function matchesLawnCompletionProtocol(protocol, assigned, trackKey) {
  const exactAssignment = !!(assigned.protocolKey && assigned.protocolVersion && assigned.windowKey);
  return !!(protocol?.window && protocol.grassTrack === trackKey
    && (isServingProtocol(protocol) || (protocol.status === 'archived' && exactAssignment))
    && [[protocol.protocolKey, assigned.protocolKey], [protocol.version, assigned.protocolVersion], [protocol.window.key, assigned.windowKey]]
      .every(([resolved, expected]) => !expected || expected === resolved));
}

// A stored protocol rate must reproduce exactly. A null rate on a nutrient
// row (`lb_n` / `lb_k*`) is a derived-rate default — the operating layer
// seeds nutrition rows that way and the planner derives the rate from the
// visit's nutrient target — so that recipe is matched on the derivation: the
// visit's target must sit inside the archived gate's target range (or the
// quantity stays withheld when no target was given). A null rate anywhere
// else, or a target the archived gate cannot verify, is drift.
function targetRange(text) {
  // Only the value or range that precedes the 'lb' unit is the target
  // ('0.35-0.50 lb N/1000'); analysis digits (K2O) and the per-area
  // denominator are not.
  const match = String(text ?? '').match(/(\d+(?:\.\d+)?)(?:\s*[-–]\s*(\d+(?:\.\d+)?))?\s*lbs?\b/i);
  if (!match) return null;
  const low = Number(match[1]); const high = match[2] != null ? Number(match[2]) : low;
  return [Math.min(low, high), Math.max(low, high)];
}

const nutrientOfUnit = (unit) => (unit === 'lb_n' ? ['target_n_analysis', 'targetN', 'targetNPer1000']
  : unit.startsWith('lb_k') ? ['target_k_analysis', 'targetK', 'targetKPer1000'] : null);
const targetInRange = (range, target) => target >= range[0] - 1e-6 && target <= range[1] + 1e-6;
// Only a nitrogen row, only the exact target the plan cut to, and only when the stored row still admits the visit's
// own normal target (`from`): a row that drifted from the recipe is rejected with or without the cut. null = no cut.
const isCutTarget = (unit, range, target, nitrogenCut) => unit === 'lb_n' && nitrogenCut != null
  && target === Number(nitrogenCut.to) && targetInRange(range, Number(nitrogenCut.from));

// `nitrogenCut` is `{ from, to }`: the visit's normal nitrogen target and the reduced one the plan applied to THIS visit
// (the November large patch cut: the decision visitNutrientTargets returned, never re-derived here), else null. A lb_n row
// whose stored range admits `from` then also admits a mix sized for exactly `to`, because the stored row keeps the program's own range (gates.targetN) and the cut is the plan's override of it. No other
// row, unit or value is loosened.
// `chinchRate` is `{ from, to, productName }` (GATE_LAWN_CHINCH_TETRINO_RATE): the May Tetrino rate the stored row states and the raised
// one the plan applied to THIS visit. A row of that product whose stored rate is exactly `from` also admits a mix at exactly `to`. No
// other row, unit or value is loosened.
const isRaisedRate = (product, mix, chinchRate) => chinchRate != null
  && String(product.productName ?? product.protocolProductName ?? '').trim() === chinchRate.productName
  && Number(product.ratePer1000) === Number(chinchRate.from) && mix?.ratePer1000 === Number(chinchRate.to);

function archivedRateMatches(product, mix, nitrogenCut = null, chinchRate = null) {
  if (product.ratePer1000 != null) {
    // Protocol rows and the catalog spell the same unit differently ('fl oz'
    // vs 'fl_oz'); only a different physical unit is recipe drift.
    return Number(product.ratePer1000) > 0 && (Number(product.ratePer1000) === mix?.ratePer1000 || isRaisedRate(product, mix, chinchRate))
      && normalizeInventoryUnit(product.rateUnit) === normalizeInventoryUnit(mix?.rateUnit);
  }
  const unit = String(product.rateUnit || '').toLowerCase();
  const nutrient = nutrientOfUnit(unit);
  if (!nutrient) return false;
  if (mix?.rateSource === 'missing_rate') return true;
  const [source, gateKey, mixKey] = nutrient;
  const range = targetRange(product.gates?.[gateKey]);
  const target = Number(mix?.[mixKey]);
  return mix?.rateSource === source && Number(mix.ratePer1000) > 0 && !!range
    && Number.isFinite(target) && (targetInRange(range, target) || isCutTarget(unit, range, target, nitrogenCut));
}

// `swap` is the rule the plan applied to THIS visit (GATE_LAWN_DEC_LARGE_PATCH_K: the decision visitNutrientTargets returned): the whole-lawn
// bag it replaced (`from`) is then not expected among the selected items, but only once the replacement is confirmed selected and linked to its
// stored row (an unmatched replacement keeps the original required). The replacement (`to`) is a non-default row of the same window
// that is checked like any other row (its stored K target, its mix), and nothing else is loosened. null = no swap.
function archivedLawnRecipeMatches(protocol, items, nitrogenCut = null, chinchRate = null, swap = null) {
  if (protocol?.status !== 'archived') return true;
  const selected = items.filter(item => item.selected && item.product);
  const products = protocol.products || [];
  const named = (product, name) => product.productName === name || product.protocolProductName === name;
  // The replaced default is waived only when its replacement is really there: the stored protocol row for `swap.to` exists, is linked to a
  // catalog product, and the plan SELECTED that product. A replacement that is unmatched (renamed without an alias, deleted, unlinked) leaves
  // the original default required, so the archived check still fails closed (lawn_archived_recipe_unavailable) as it did before the swap.
  const replacement = swap ? products.find((product) => named(product, swap.to) && product.productId) : null;
  const replacementPresent = !!replacement && selected.some((item) => item.product.id === replacement.productId);
  const replaced = (product) => !!swap && replacementPresent && named(product, swap.from);
  return products.filter(product => product.defaultInPlan && !replaced(product)).every(product => selected.some(item => item.product.id === product.productId))
    && selected.every(item => {
      const product = products.find(row => row.productId === item.product.id);
      return !!product && !item.substitution && archivedRateMatches(product, item.mix, nitrogenCut, chinchRate)
        && product.applicationMode === (item.scope?.includes('SPOT') ? 'spot' : 'broadcast');
    });
}

// The planned quantity is the tech's starting point whenever the planner
// produced one (owner ruling 2026-09-11): an unverified label stamp or a plan
// block (inventory, blackout, budget, approval) no longer withholds it —
// those still show in the plan banner, and the amount stays the tech's
// actual to confirm or edit. Only a missing quantity or a per-basis unit
// ("fl oz/acre" is a concentration, not an applied amount) leaves it blank.
function completionItem(item, protocolProduct) {
  const amountAvailable = Number(item.mix?.amount) > 0 && !String(item.mix?.amountUnit || '').includes('/');
  return {
    ...item,
    applicationMethod: completionMethod(item, protocolProduct),
    // Keep the planned area when the quantity is unavailable. It is not an
    // applied amount; the technician still records the actual quantity.
    mix: amountAvailable ? item.mix : {
      treatedSqft: item.mix?.treatedSqft ?? null, areaFactor: item.mix?.areaFactor ?? null,
      amount: null, amountUnit: String(item.mix?.amountUnit || '').split('/')[0] || null,
      ratePer1000: null, rateUnit: item.mix?.rateUnit || null,
    },
    amountReason: amountAvailable ? null : 'Enter the actual amount; a suggested quantity is unavailable.',
  };
}

// A lawn plan attributes the visit only when a program actually applies: a
// WaveGuard tier or a COMPLETE explicit appointment assignment (key, version
// and window). The planner can still resolve an active protocol by grass
// track for anyone; that resolution must not become a one-time or commercial
// visit's protocol — and a partial assignment (window only) must not let the
// matcher's wildcards adopt the calendar-resolved protocol either.
// Owner ruling 2026-10-26 ("v13 yes"): a per_visit customer with a WaveGuard
// tier gets the lawn program like a member (completion defaults, protocol
// attribution and ledger stamp, the report's program line). That reverses the
// 2026-09-11 rule (#4365) for per_visit ONLY. An EXPLICIT one_time lane still
// defeats the tier fallback: a customer reclassified to one_time can keep a
// legacy Bronze-Platinum tier on the row, and that is not a program, so its
// applied products are not recorded as seasonal protocol actuals. per_visit,
// per_application and annual_prepay are program lanes; null / inferred keeps
// the tier rule. This predicate decides lawn PROGRAM attribution only. Billing
// coverage (a per_visit customer is never dues-covered) is decided in
// billing-lane and is unchanged.
const NON_PROGRAM_BILLING_MODES = new Set(['one_time']);

function lawnPlanProgramApplies(plan) {
  const assigned = plan?.appointmentAssignment || {};
  const tierApplies = ['Bronze', 'Silver', 'Gold', 'Platinum'].includes(plan?.propertyGate?.serviceTier)
    && !NON_PROGRAM_BILLING_MODES.has(plan?.propertyGate?.billingMode);
  return tierApplies || !!(assigned.protocolKey && assigned.protocolVersion && assigned.windowKey);
}

// The ledger stamps a visit's protocol only when a program applies, the
// saved turf profile PROVES this service property (the plan's protocol,
// grass and products come from that profile — another property's profile
// must not be stamped onto this one), AND the plan the completion built
// actually resolved that visit's assignment (key / version / window, exact
// archived version included). With the completion-defaults gates off the
// planner neither proves the property nor resolves the assignment, so
// attribution is withheld — the honest record.
function lawnPlanAttributesVisit(plan) {
  return lawnPlanProgramApplies(plan)
    && plan?.propertyGate?.propertyMatchesProfile === true
    && matchesLawnCompletionProtocol(plan?.protocol?.structured, plan?.appointmentAssignment || {}, plan?.propertyGate?.trackKey);
}

// The window's other protocol products, as the plan built them: its opt-in
// rows (conditional options the plan did not select, and any selected row that
// is not a default), each once, with the plan's own product (the visit's
// substitute where one applies), mix, method and gate notes. The lawn Fast
// Complete sheet offers them as one-tap add-ons ("Also in this month's
// protocol"), so an add-on row and a planned row come from one plan.
function completionAddOns(mix, defaults, protocolProductFor) {
  const seen = new Set(defaults.map((item) => String(item.product.id)));
  const addOns = [];
  for (const item of [...mix.items, ...(mix.conditionalOptions || [])]) {
    const id = item.product?.id ? String(item.product.id) : null;
    // The bermuda removal step's three lines are one grouped selection (the `options`, with their
    // group, spot mode, no-prefill marker and spray conditions), never three loose one-tap add-ons:
    // a lone Recognition or Fusilade II is refused at completion.
    if (!id || item.bermudaStep || item.fieldHold || seen.has(id) || item.product.active === false || !protocolProductFor(item)) continue;
    seen.add(id);
    addOns.push(completionItem(item, protocolProductFor(item)));
  }
  return addOns;
}

function buildLawnCompletionDefaults(plan, context) {
  const protocol = plan.protocol.structured;
  const assigned = plan.appointmentAssignment;
  const programApplies = lawnPlanProgramApplies(plan);
  const protocolMatches = matchesLawnCompletionProtocol(protocol, assigned, plan.propertyGate.trackKey);
  const known = context.isLawn && context.propertyMatchesProfile && protocolMatches;
  const eligible = known && programApplies;
  const products = protocol?.products || [];
  // A step line reads the step's own row, an ordinary line its own (the two may name one product).
  const protocolProductFor = (item) => bermudaRemoval.productRowFor(products, item.substitution?.originalProductId || item.product?.id, item.bermudaStep === true);
  const mix = known ? plan.mixCalculator : { items: [] };
  const planned = mix.items.filter((item) => {
    const product = protocolProductFor(item);
    // defaultInPlan distinguishes defaults from opt-in rows. Gates can also
    // carry annual counters or safety metadata on a selected base product.
    // `productSwapIn` (GATE_LAWN_DEC_LARGE_PATCH_K): the plan swapped this bag in for the window's default, so it is the visit's default.
    return item.selected === true && item.product?.active !== false && !!product && (product.defaultInPlan || item.productSwapIn === true);
  }).map((item) => completionItem(item, protocolProductFor(item)));
  const offered = completionAddOns(mix, planned, protocolProductFor);
  // `monthLines`: a lawn no program is assigned to starts with nothing planned. These are what its month calls for, in the protocol's order,
  // so a list of products can put them first (owner 2026-12-29). They are never a default and never recorded as the visit's protocol.
  const [items, addOns, monthLines] = eligible ? [planned, offered, []] : [[], [], [...planned, ...offered]];
  // The planner's recipe comes from the field reference (protocols.json);
  // the defaults list is the owner-edited operating layer. When a live
  // window registers none of the recipe's selected products as defaults,
  // an unexplained empty prefill would read as "nothing to apply" — say
  // why instead (Codex P1 #4126 r4). The data alignment is the owner's.
  const recipeUnregistered = eligible && items.length === 0
    && plan.mixCalculator.items.some(item => item.selected === true && item.product?.active !== false);
  return {
    enabled: true, serviceId: plan.serviceId, propertyId: context.propertyId,
    // Whether the plan offers anything for this visit at all (a lawn visit, the saved profile matches the
    // property, a program applies and the resolved protocol is the visit's): the rule the items, the
    // add-ons and the options are all built behind. Readers that offer a product outside the month's
    // add-ons (the sheet's chinch tap) stand behind the same rule.
    eligible: !!eligible,
    lawnSqft: context.propertyMatchesProfile ? plan.mixCalculator.lawnSqft : null,
    propertyMatchesProfile: context.propertyMatchesProfile,
    items, addOns, monthLines, history: context.history,
    // An option carries the protocol row's application mode: the catalog
    // category alone reads a broadcast herbicide (SpeedZone in its window) as
    // spot work, and the closeout must record the mode the protocol prescribes.
    // A protocol row whose catalog product was deactivated is not offered:
    // the completion writer rejects an inactive product row, so the option
    // would be an action that cannot be completed (Codex r12 P2).
    options: eligible ? [...plan.mixCalculator.items, ...plan.mixCalculator.conditionalOptions]
      .filter(item => !item.fieldHold && protocolProductFor(item) && item.product?.active !== false)
      .map(item => ({ product: { id: item.product.id, name: item.product.name }, applicationMethod: completionMethod(item, protocolProductFor(item)), ...(item.bermudaStep ? stepOptionFields(item) : {}) })) : [],
    message: !context.propertyMatchesProfile ? 'The saved turf profile could not be matched to this property. Enter the actual work.'
      : !programApplies ? 'No assigned lawn plan for this visit. Add the products actually applied.'
        : !protocolMatches ? 'The appointment protocol could not be resolved. Enter the actual work.'
          : plan.propertyGate.blocks.find(block => block.code === 'lawn_archived_recipe_unavailable')?.message
            || (recipeUnregistered ? 'The assigned protocol window lists none of this recipe\'s products as defaults. Enter the actual work.' : null),
  };
}

module.exports = { completionMethod, lawnCompletionDefaultsEnabled, lawnPlanProgramApplies, lawnPlanAttributesVisit, loadLawnCompletionContext, buildLawnCompletionDefaults, matchesLawnCompletionProtocol, archivedLawnRecipeMatches };
