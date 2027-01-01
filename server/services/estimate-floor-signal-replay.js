/**
 * Saved floor-signal replay
 *
 * One reader for the lawn cost-floor arm state, the lawn program minimum and
 * the pest post-discount floor that a STORED estimate priced under. Every
 * replay re-runs generateEstimate against the CURRENT mutable globals, so a
 * global re-arm or disarm between save and view would otherwise re-price a
 * sent quote.
 *
 * Shared by the two replay paths so view-time and save-time resolve the same
 * evidence — estimate-public (savedFloorReplayOverrides, the public read) and
 * admin-estimate-persistence (serverRecomputeFromEstimateData's
 * replaySavedPricingKnobs branch, the authoritative recompute whose output is
 * persisted). Same split, and the same reason, as commercial-floor-replay.js.
 *
 * Tri-state is the contract: a signal is returned ONLY when the estimate
 * carries actual evidence. Absence means "replay live" and the caller must
 * inject nothing — never coerce a null to false.
 */

// ── stored inputs ───────────────────────────────────────────────

// Raw stored inputs, no replay injection — the signal readers
// (estimateLawnFloorArmed) use this to avoid recursing through the
// injection below, which itself consults those readers.
function rawEngineInputs(estData) {
  if (!estData || typeof estData !== 'object') return null;
  return (estData.engineInputs && typeof estData.engineInputs === 'object')
    ? estData.engineInputs
    : (estData.inputs && typeof estData.inputs === 'object')
      ? estData.inputs
      : null;
}

// ── lawn cost floor ─────────────────────────────────────────────

function estimateLawnFloorArmed(estData = {}) {
  // Highest priority: the engine stamps its RESOLVED arm state into
  // pricingMetadata on every post-#2827 pricing run — the authoritative
  // record of what actually priced the saved result, covering estimates the
  // GLOBAL switch armed without any explicit per-request flag (a later
  // global flip must not change how a sent quote replays).
  const stamped = estData?.result?.pricingMetadata?.lawnCostFloorArmed
    ?? estData?.engineResult?.pricingMetadata?.lawnCostFloorArmed
    ?? estData?.pricingMetadata?.lawnCostFloorArmed
    ?? estData?.result?.routingMetadata?.lawnCostFloorArmed;
  if (typeof stamped === 'boolean') return stamped;
  // Admin V2 saves persist the exact /calculate-estimate payload under
  // engineRequest ({ profile, selectedServices, options }); the adapter maps
  // options.useLawnCostFloor into services.lawn.useLawnCostFloor at replay,
  // so the raw option is that shape's arm signal.
  const reqOptions = estData?.engineRequest?.options;
  if (reqOptions && typeof reqOptions === 'object' && reqOptions.useLawnCostFloor != null) {
    return !!reqOptions.useLawnCostFloor;
  }
  const engineInputs = rawEngineInputs(estData) || {};
  const stored = engineInputs.services?.lawn?.useLawnCostFloor ?? engineInputs.useLawnCostFloor;
  if (stored != null) return !!stored;
  // Legacy engine-backed saves ({ engineInputs, engineResult }, pre-stamp,
  // no explicit flag): the stored engine rows are the only evidence the
  // quote was cost-floor priced — same enforcement-stamp rule as the v1
  // ladder path (lawnRowsShowFloorEnforcement: reporting fields are NOT
  // evidence). Without this, extractEngineInputs replays an already-sent
  // floor-priced estimate under the current disarmed default and lowers
  // view/accept (codex P2 round 11 on #2827). Evidence only arms — its
  // absence stays null (tri-state preserved; caller falls to the global).
  const engineRows = [];
  for (const li of [
    ...(Array.isArray(estData?.engineResult?.lineItems) ? estData.engineResult.lineItems : []),
    ...(Array.isArray(estData?.result?.lineItems) ? estData.result.lineItems : []),
  ]) {
    if ((li?.service || '') !== 'lawn_care') continue;
    engineRows.push(li);
    if (Array.isArray(li.tiers)) engineRows.push(...li.tiers);
  }
  if (engineRows.length && lawnRowsShowFloorEnforcement(engineRows)) return true;
  return null;
}

// Lawn cost-plus list mode (saved-quote replay; live env gate retired).
// Server-written evidence only: the engine's own pricingMetadata stamp (the
// mode plus the knob snapshot it priced with). A browser-posted option or
// stored input is never evidence. An estimate that priced a lawn line (or had
// one opted out) and carries no stamp was priced before the mode existed: it
// pins OFF. An estimate that never priced a lawn pins nothing, so a lawn added
// later prices off the market table.
function savedLawnCostPlusSignal(estData) {
  const roots = [estData?.result, estData?.engineResult, estData].filter(Boolean);
  const pricedLawn = roots.some((r) => [].concat(r.lineItems || []).some((li) => li?.service === 'lawn_care')
    || [].concat(r.results?.lawn || []).length > 0)
    || [].concat(estData?.serviceOptOut?.events || []).some((e) => e?.serviceKey === 'lawn_care');
  if (!pricedLawn) return {};
  const stamp = roots.flatMap((r) => [r.pricingMetadata, r.routingMetadata])
    .find((m) => typeof m?.lawnCostPlusList === 'boolean');
  const on = stamp?.lawnCostPlusList === true;
  return { lawnCostPlusList: on, ...(on && stamp.lawnCostPlusListBasis ? { lawnCostPlusListBasis: stamp.lawnCostPlusListBasis } : {}) };
}

// Legacy pre-disarm estimates (engine armed the cost floor by default, so
// builder payloads never needed to persist the flag): the floor evidence
// lives on the stored rows as ENFORCEMENT stamps. Only stamps the armed
// machinery writes count — costFloorApplied, marginFloorGuardApplied, a
// COST_FLOOR pricing source. The reporting fields
// (minimumCollectedAnnualPrice / costFloorAnnual) ride every post-disarm
// quote too and are deliberately NOT evidence, or every new estimate would
// silently re-arm (the exact trap this branch closes).
function lawnRowsShowFloorEnforcement(rows) {
  return (Array.isArray(rows) ? rows : []).some((row) => (
    row?.costFloorApplied === true
    || row?.marginFloorGuardApplied === true
    || row?.pricingSource === 'COST_FLOOR'
    || row?.prov?.costFloorApplied === true
    || row?.prov?.pricingSource === 'COST_FLOOR'
  ));
}

// ── pest program floor ──────────────────────────────────────────

// Saved pest post-discount floor state: pricingMetadata stamps first, then
// legacy row evidence — armed-era rows carry the floor metadata itself
// (server tiers: programFloorPerVisit/programFloorAnnual; client-fallback
// rows: floorPa/floorAnn, per-visit derived through the cadence discount).
// armed stays null (inject nothing) when the estimate is silent.
const CLIENT_PEST_CADENCE_DISC = { 4: 1.0, 6: 0.85, 12: 0.7 };
function estimatePestFloorSignal(estData = {}) {
  const armStamp = estData?.result?.pricingMetadata?.pestProgramFloorArmed
    ?? estData?.engineResult?.pricingMetadata?.pestProgramFloorArmed
    ?? estData?.pricingMetadata?.pestProgramFloorArmed
    ?? estData?.result?.routingMetadata?.pestProgramFloorArmed;
  const perVisitStamp = estData?.result?.pricingMetadata?.pestProgramFloorPerVisit
    ?? estData?.engineResult?.pricingMetadata?.pestProgramFloorPerVisit
    ?? estData?.pricingMetadata?.pestProgramFloorPerVisit
    ?? estData?.result?.routingMetadata?.pestProgramFloorPerVisit;
  if (typeof armStamp === 'boolean') {
    const stampedPerVisit = Number(perVisitStamp);
    return {
      armed: armStamp,
      perVisit: Number.isFinite(stampedPerVisit) && stampedPerVisit > 0 ? stampedPerVisit : null,
    };
  }
  const result = estData?.result && typeof estData.result === 'object' ? estData.result : (estData || {});
  const rows = [];
  if (Array.isArray(result?.results?.pestTiers)) rows.push(...result.results.pestTiers);
  if (result?.results?.pest && typeof result.results.pest === 'object') rows.push(result.results.pest);
  const lineItemSources = [
    ...(Array.isArray(result?.lineItems) ? result.lineItems : []),
    ...(Array.isArray(estData?.engineResult?.lineItems) ? estData.engineResult.lineItems : []),
  ];
  for (const li of lineItemSources) {
    if ((li?.service || '') !== 'pest_control') continue;
    rows.push(li);
    if (Array.isArray(li.tiers)) rows.push(...li.tiers);
  }
  let armed = null;
  let perVisit = null;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const direct = Number(row.programFloorPerVisit);
    if (Number.isFinite(direct) && direct > 0) {
      armed = true;
      perVisit = Math.max(perVisit ?? 0, direct);
      continue;
    }
    const floorPa = Number(row.floorPa);
    if (Number.isFinite(floorPa) && floorPa > 0) {
      armed = true;
      const disc = CLIENT_PEST_CADENCE_DISC[Number(row.apps)] ?? null;
      if (disc) perVisit = Math.max(perVisit ?? 0, Math.round((floorPa / disc) * 100) / 100);
    } else if (Number(row.programFloorAnnual) > 0 || Number(row.floorAnn) > 0) {
      armed = true;
    }
  }
  return { armed, perVisit };
}

// ── lawn minimum per visit after discounts ──────────────────────

// The lawn minimum (owner 2026-11-06) a saved quote was priced with, from the
// engine's pricingMetadata stamp. Same shape as savedLawnCostPlusSignal: an
// estimate that priced a lawn line (or had one opted out) with no stamp was
// priced before the rule and pins 0, so a quote already sent never moves; an
// estimate that never priced lawn pins nothing, so a lawn added later takes
// the live minimum (new quotes only).
function savedLawnMinimumAfterDiscountSignal(estData) {
  const roots = [estData?.result, estData?.engineResult, estData].filter(Boolean);
  const pricedLawn = roots.some((r) => [].concat(r.lineItems || []).some((li) => li?.service === 'lawn_care')
    || [].concat(r.results?.lawn || []).length > 0)
    || [].concat(estData?.serviceOptOut?.events || []).some((e) => e?.serviceKey === 'lawn_care');
  if (!pricedLawn) return {};
  const stamped = roots.flatMap((r) => [r.pricingMetadata, r.routingMetadata])
    .map((m) => Number(m?.lawnMinimumPerVisitAfterDiscount))
    .find((n) => Number.isFinite(n) && n >= 0);
  return { lawnMinimumPerVisitAfterDiscount: stamped ?? 0 };
}

// ── price rules fixed 2026-11-26 ────────────────────────────────

// Which price rules a saved quote was priced with (owner 2026-11-26, "fix all seven": palm credit minimum, one-time
// lawn flat-stretch rise, barrel hold, commercial interior area, urgent removal). The engine stamps pricingMetadata.legacyPricingRules on every run: false = priced under the fixes, true
// = replayed on the rules before them. An estimate with priced lines and no stamp was priced before the fixes and pins
// the old rules, so a quote already sent never moves; an estimate with no priced lines pins nothing, so a service
// added later takes the current rules (new quotes only). Same shape as savedLawnMinimumAfterDiscountSignal.
// A line that carries a price. A quote-required placeholder (null prices) is not evidence the quote was priced.
const lineCarriesPrice = (line) => !!line && typeof line === 'object'
  && ['price', 'amount', 'annual', 'monthly', 'total', 'perApp', 'annualAfterDiscount', 'monthlyAfterDiscount', 'priceAfterDiscount',
    'oneTimeTotal', 'anchorOneTimePrice', 'monthlyTotal', 'annualTotal']
    .some((key) => Number(line[key]) > 0);

// One reader for every "which rules priced this estimate" stamp (legacyPricingRules, legacyTwoStoryRoof): the stamp lives
// at pricingMetadata[key] (or routingMetadata), on the lines the rule touches, or on the frozen send snapshot, and a priced estimate with
// none of them predates the rule. Returns { container, flag } where flag is the stamped
// boolean, true for a priced estimate with no stamp, or undefined for an estimate with nothing priced.
// A stored estimate arrives as an object or as JSON text: read both the same way (every lookup below sees the parsed object).
function normalizeStored(estData) {
  if (typeof estData !== 'string') return estData;
  try { const parsed = JSON.parse(estData); return parsed && typeof parsed === 'object' ? parsed : {}; } catch { return {}; }
}

function readRuleStamp(rawEstData, key) {
  const estData = normalizeStored(rawEstData);
  // The authoritative stored container only (a revision can keep a stale engineResult beside the current result).
  const container = require('./estimate-result-container').storedEstimateContainer(estData) || estData || {};
  const metadataFlag = [container.pricingMetadata, container.routingMetadata]
    .map((m) => m?.[key])
    .find((flag) => typeof flag === 'boolean');
  if (metadataFlag !== undefined) return { container, flag: metadataFlag, from: 'metadata' };
  // A save path that keeps the lines but drops pricingMetadata: the lines the rule touches carry the same stamp.
  const lineFlag = [].concat(container.lineItems || [])
    .map((line) => line?.[key])
    .find((flag) => typeof flag === 'boolean');
  if (lineFlag !== undefined) return { container, flag: lineFlag, from: 'lines' };
  // A sent estimate can hold its prices only in the frozen send snapshot (stamped when the snapshot was built).
  const snapshot = estData?.sendSnapshot && typeof estData.sendSnapshot === 'object' ? estData.sendSnapshot : null;
  if (typeof snapshot?.[key] === 'boolean') return { container, flag: snapshot[key], from: 'snapshot' };
  // Priced in any saved shape: engine lines, the keyed v1 results, the older one-time / recurring containers, the
  // specialty rows (oneTime.specItems, specItems) or the frozen pricing bundle of a sent estimate.
  const bundle = snapshot?.pricingBundle && typeof snapshot.pricingBundle === 'object' ? snapshot.pricingBundle : null;
  // The audit's own priced-line detector; a failing detector never blocks a send, the shape checks below still run.
  let auditedPriced = false;
  try { auditedPriced = require('./estimate-pricing-audit').hasPricedLines(container) === true; } catch { auditedPriced = false; }
  const priced = auditedPriced
    || [].concat(container.lineItems || [], container.specItems || [], container.oneTime?.items || [],
      container.oneTime?.specItems || [], container.recurring?.services || []).some(lineCarriesPrice)
    || Object.values(container.results || {}).some((v) => v && (Array.isArray(v) ? v.length > 0 : true))
    || (!!bundle && [].concat(bundle, bundle.oneTimeBreakdown?.items || [], bundle.services || [], bundle.frequencies || [])
      .some(lineCarriesPrice));
  return { container, flag: priced ? true : undefined, from: 'priced' };
}

function savedLegacyPricingRulesSignal(estData) {
  const { container, flag, from } = readRuleStamp(estData, 'legacyPricingRules');
  if (from === 'metadata') {
    // The services a legacy estimate priced under the CURRENT rules (added after the fixes): they keep them across revisions.
    const current = [container.pricingMetadata, container.routingMetadata]
      .map((m) => m?.currentRulesServices).find((list) => Array.isArray(list));
    return { legacyPricingRules: flag, currentRulesServices: current };
  }
  // No evidence: the key is explicitly undefined so a value left in the stored engineInputs never selects the old
  // rules (the public replay spreads these over the inputs).
  return flag === undefined ? { legacyPricingRules: undefined } : { legacyPricingRules: flag };
}

// Two-story roof points (owner 2026-11-26 "fix this": rodent exclusion roof/high points on a home of two or more stories).
// Its own stamp, because an estimate priced after the seven fixes above and before this rule carries legacyPricingRules false
// yet was sold without the factor: true = no two-story factor. An estimate with priced lines and no stamp predates the rule
// and keeps its price; one with no priced lines pins nothing.
//
// An estimate that kept only its inputs (no priced rows, no stamp, no snapshot bundle) but still asks for an exclusion was saved
// before the rule, and a replay never raises a saved price, so it reads legacy: on a first send, a resend and every replay.
function storedRequestsExclusion(estData) {
  const data = normalizeStored(estData);
  if (!data || typeof data !== 'object') return false;
  const request = data.engineRequest && typeof data.engineRequest === 'object' ? data.engineRequest : null;
  if (request && Array.isArray(request.selectedServices)
    && request.selectedServices.some((key) => String(key || '').toUpperCase() === 'EXCLUSION')) return true;
  const container = require('./estimate-result-container').storedEstimateContainer(data) || null;
  return [data.engineInputs, data.inputs, data.engineInput, container && container.inputs, request && request.inputs]
    .some((carrier) => carrier && typeof carrier === 'object' && carrier.services && typeof carrier.services === 'object'
      && !!(carrier.services.exclusion || carrier.services.rodentExclusion));
}

function savedLegacyTwoStoryRoofSignal(rawEstData) {
  const estData = normalizeStored(rawEstData);
  const { flag } = readRuleStamp(estData, 'legacyTwoStoryRoof');
  if (flag === undefined && storedRequestsExclusion(estData)) return { legacyTwoStoryRoof: true };
  return { legacyTwoStoryRoof: flag };
}

const RODENT_AUDIT_1202_SERVICE_KEYS = new Set(['rodent_exclusion', 'exclusion', 'rodent_inspection', 'rodent_bait_setup']);
function storedRequestsRodentAudit1202(rawEstData) {
  const data = normalizeStored(rawEstData);
  if (!data || typeof data !== 'object') return false;
  if (storedRequestsExclusion(data)) return true;
  const container = require('./estimate-result-container').storedEstimateContainer(data) || null;
  const request = data.engineRequest && typeof data.engineRequest === 'object' ? data.engineRequest : null;
  if (request && Array.isArray(request.selectedServices)
    && request.selectedServices.some((key) => ['RODENT_INSPECTION', 'RODENT_EXCLUSION', 'EXCLUSION', 'RODENT_BAIT', 'COMMERCIAL_RODENT_BAIT', 'RODENT_BAIT_SETUP'].includes(String(key || '').toUpperCase()))) return true;
  const hasInputs = [data.engineInputs, data.inputs, data.engineInput, container && container.inputs, request && request.inputs]
    .some((carrier) => carrier && typeof carrier === 'object' && (
      carrier.svcRodentInspection === true
      || carrier.svcRodentBait === true
      || (carrier.services && typeof carrier.services === 'object' && (!!carrier.services.rodentInspection || !!carrier.services.rodentBait))
    ));
  if (hasInputs) return true;
  return rodentAudit1202RuleRows(container).length > 0;
}

function rodentAudit1202RuleRows(container) {
  if (!container || typeof container !== 'object') return [];
  const rows = [];
  const add = (row) => {
    if (row && typeof row === 'object' && RODENT_AUDIT_1202_SERVICE_KEYS.has(row.service)) {
      rows.push({
        service: row.service,
        flag: typeof row.legacyRodentAudit1202 === 'boolean' ? row.legacyRodentAudit1202 : undefined,
      });
    }
  };
  for (const l of [].concat(container.lineItems || [])) add(l);
  add(container.results?.exclusion);
  const nested = container.results?.oneTime;
  for (const list of [container.oneTime?.items, container.oneTime?.specItems, Array.isArray(nested) ? nested : nested?.items, nested?.specItems]) {
    for (const row of [].concat(list || [])) add(row);
  }
  return rows;
}

function frozenRodentAudit1202CurrentServices(estData) {
  const snapshot = estData?.sendSnapshot && typeof estData.sendSnapshot === 'object' ? estData.sendSnapshot : null;
  const list = snapshot?.rodentAudit1202CurrentServices ?? snapshot?.pricingBundle?.rodentAudit1202CurrentServices;
  return Array.isArray(list) ? list.filter((k) => RODENT_AUDIT_1202_SERVICE_KEYS.has(k)) : [];
}

function savedRodentAudit1202CurrentServices(rawEstData) {
  const estData = normalizeStored(rawEstData);
  const { container } = readRuleStamp(estData, 'legacyRodentAudit1202');
  const listed = [container?.pricingMetadata, container?.routingMetadata, estData?.pricingMetadata]
    .flatMap((holder) => (Array.isArray(holder?.rodentAudit1202CurrentServices) ? holder.rodentAudit1202CurrentServices : []))
    .filter((k) => RODENT_AUDIT_1202_SERVICE_KEYS.has(k));
  return [...new Set([
    ...listed,
    ...rodentAudit1202RuleRows(container).filter((r) => r.flag === false).map((r) => r.service),
    ...frozenRodentAudit1202CurrentServices(estData),
  ])];
}

function savedLegacyRodentAudit1202Signal(rawEstData) {
  const estData = normalizeStored(rawEstData);
  const { container, flag, from } = readRuleStamp(estData, 'legacyRodentAudit1202');
  if (from === 'lines' && rodentAudit1202RuleRows(container).some((r) => r.flag !== false)) {
    return { legacyRodentAudit1202: true };
  }
  if (flag === undefined && storedRequestsRodentAudit1202(estData)) return { legacyRodentAudit1202: true };
  return { legacyRodentAudit1202: flag };
}

function freezeRodentAudit1202Snapshot(estimateData, { forceBoolean = false } = {}) {
  const flag = savedLegacyRodentAudit1202Signal(estimateData).legacyRodentAudit1202;
  const current = savedRodentAudit1202CurrentServices(estimateData);
  const patch = {};
  if (forceBoolean || typeof flag === 'boolean') patch.legacyRodentAudit1202 = flag === true;
  if (current.length) patch.rodentAudit1202CurrentServices = current;
  return patch;
}

function attachRodentAudit1202Snapshot(bundleCarrier, estimateData) {
  const patch = freezeRodentAudit1202Snapshot(estimateData);
  if (!Object.keys(patch).length) return;
  bundleCarrier.sendSnapshot = Object.assign(bundleCarrier.sendSnapshot || {}, patch);
}

// WDO inspection by home size and construction (owner 2026-11-26, $150 to $275, new quotes only). Its own stamp, read by the same
// reader: true = priced before the rule (the $250 flat price), false = priced under it. An estimate with priced lines and no stamp
// predates the rule; one with no priced lines pins nothing. An estimate that kept only its inputs but still asks for a WDO
// inspection was saved before the rule: it reads legacy on a first send, a resend and every replay, so a replay never moves a sold
// price (a fresh draft the engine priced carries its stamp, false).
function storedRequestsWdo(estData) {
  const data = normalizeStored(estData);
  if (!data || typeof data !== 'object') return false;
  const request = data.engineRequest && typeof data.engineRequest === 'object' ? data.engineRequest : null;
  if (request && Array.isArray(request.selectedServices)
    && request.selectedServices.some((key) => ['WDO', 'WDO_INSPECTION'].includes(String(key || '').toUpperCase()))) return true;
  const container = require('./estimate-result-container').storedEstimateContainer(data) || null;
  return [data.engineInputs, data.inputs, data.engineInput, container && container.inputs, request && request.inputs]
    .some((carrier) => carrier && typeof carrier === 'object' && carrier.services && typeof carrier.services === 'object'
      && !!(carrier.services.wdo || carrier.services.wdoInspection));
}

function savedLegacyWdoFlatSignal(rawEstData) {
  const estData = normalizeStored(rawEstData);
  const { flag } = readRuleStamp(estData, 'legacyWdoFlat');
  if (flag === undefined && storedRequestsWdo(estData)) return { legacyWdoFlat: true };
  return { legacyWdoFlat: flag };
}

// Specialty prices for NEW quotes (owner 2026-11-26 evening: bed bug chemical $349 per added room, a mosquito lot above 2 acres
// priced instead of held, the wasp / hornet / yellow jacket second level $275). ONE stamp for the three, read by the same reader:
// true = priced before them (old room curve, the hand-price hold, the $250 level), false = priced under them. An estimate with
// priced lines and no stamp predates the rule; one with no priced lines pins nothing. An estimate that kept only its inputs but
// asks for bed bug, mosquito or a stinging insect was saved before the rule too: it reads legacy on a first send, a resend and every
// replay (a replay never raises a sold price); a fresh draft the engine priced carries its stamp, false.
function storedRequestsSpecialty1126(estData) {
  const data = normalizeStored(estData);
  if (!data || typeof data !== 'object') return false;
  const container = require('./estimate-result-container').storedEstimateContainer(data) || null;
  const request = data.engineRequest && typeof data.engineRequest === 'object' ? data.engineRequest : null;
  // The builder request names its services as tokens (BEDBUG, MOSQUITO, STING), as it names EXCLUSION and PEST.
  if (request && Array.isArray(request.selectedServices)
    && request.selectedServices.some((key) => ['BEDBUG', 'MOSQUITO', 'STING'].includes(String(key || '').toUpperCase()))) return true;
  return [data.engineInputs, data.inputs, data.engineInput, container && container.inputs, request && request.inputs]
    .some((carrier) => carrier && typeof carrier === 'object' && carrier.services && typeof carrier.services === 'object'
      && !!(carrier.services.bedBug || carrier.services.mosquito || carrier.services.stinging));
}

// The services of the three priced under the specialty rule on an estimate that is otherwise old: a revision added them, and the
// engine stamped the line legacySpecialty1126=false (or listed them in pricingMetadata.specialty1126CurrentServices, or the send
// snapshot froze the list when its bundle went). That is the only evidence: the flat currentRulesServices list predates the rule.
const SPECIALTY_1126_SERVICE_KEYS = ['bed_bug', 'mosquito', 'stinging_insect'];
function savedSpecialty1126CurrentServices(rawEstData) {
  const estData = normalizeStored(rawEstData);
  const { container } = readRuleStamp(estData, 'legacySpecialty1126');
  const snapshot = estData?.sendSnapshot && typeof estData.sendSnapshot === 'object' ? estData.sendSnapshot : null;
  const listed = [container.pricingMetadata, container.routingMetadata, snapshot, snapshot?.pricingBundle]
    .flatMap((holder) => (Array.isArray(holder?.specialty1126CurrentServices) ? holder.specialty1126CurrentServices : []));
  const stamped = [].concat(container.lineItems || [])
    .filter((line) => line && line.legacySpecialty1126 === false).map((line) => line.service);
  return [...new Set([...listed, ...stamped])].filter((key) => SPECIALTY_1126_SERVICE_KEYS.includes(key));
}

function savedLegacySpecialty1126Signal(rawEstData) {
  const estData = normalizeStored(rawEstData);
  const { container, flag, from } = readRuleStamp(estData, 'legacySpecialty1126');
  // Only the lines carry the evidence (no metadata, no snapshot stamp): readRuleStamp took the FIRST stamped line, so the order of
  // a mixed estimate decided the answer. For this rule ANY retained specialty line that is legacy (stamped true or unstamped) makes
  // the estimate read legacy; which services are on the new prices comes only from the per-service list below (added by a revision, or
  // a line stamped false), never from the estimate-wide flag.
  if (from === 'lines' && [].concat(container.lineItems || [])
    .some((line) => line && SPECIALTY_1126_SERVICE_KEYS.includes(line.service) && line.legacySpecialty1126 !== false)) {
    return { legacySpecialty1126: true };
  }
  if (flag === undefined && storedRequestsSpecialty1126(estData)) return { legacySpecialty1126: true };
  return { legacySpecialty1126: flag };
}

function storedRequestsPestService(estData, token, inputKey) {
  const data = normalizeStored(estData);
  if (!data || typeof data !== 'object') return false;
  const container = require('./estimate-result-container').storedEstimateContainer(data) || null;
  const request = data.engineRequest && typeof data.engineRequest === 'object' ? data.engineRequest : null;
  if (request && Array.isArray(request.selectedServices)
    && request.selectedServices.some((key) => String(key || '').toUpperCase() === token)) return true;
  return [data.engineInputs, data.inputs, data.engineInput, container && container.inputs, request && request.inputs]
    .some((carrier) => carrier && typeof carrier === 'object' && carrier.services && typeof carrier.services === 'object'
      && !!carrier.services[inputKey]);
}

function storedRequestsOneTimePest(estData) {
  return storedRequestsPestService(estData, 'OT_PEST', 'oneTimePest');
}

function storedRequestsPestPlan(estData) {
  return storedRequestsPestService(estData, 'PEST', 'pest');
}

function oneTimePestRowsOf(src) {
  const nested = src.results?.oneTime;
  return [
    ...(src.oneTime?.items || []),
    ...(src.oneTime?.specItems || []),
    ...(Array.isArray(nested) ? nested : [...(nested?.items || []), ...(nested?.specItems || [])]),
  ].filter((row) => row && row.service === 'one_time_pest');
}

function pestLineStamps(estData, key, services) {
  const bundle = estData?.sendSnapshot?.pricingBundle;
  const src = require('./estimate-result-container').storedEstimateContainer(estData)
    || (bundle && typeof bundle === 'object' ? bundle : estData);
  if (!src || typeof src !== 'object') return [];
  const includePlan = services.includes('pest_control');
  const includeOneTime = services.includes('one_time_pest');
  const rows = [
    ...[].concat(src.lineItems || []).filter((line) => line && services.includes(line.service)),
    ...(includePlan && src.results?.pest ? [src.results.pest] : []),
    ...(includeOneTime ? oneTimePestRowsOf(src) : []),
    ...(services.includes(src.service) ? [src] : []),
  ];
  return rows.map((row) => row?.[key]).filter((flag) => typeof flag === 'boolean');
}

function pestServiceLargeHomeBracketsSignal(rawEstData, serviceKey, snapshotKey, hasRequest) {
  const estData = normalizeStored(rawEstData);
  const lineFlags = pestLineStamps(estData, 'pestLargeHomeBrackets', [serviceKey]);
  if (lineFlags.length > 0) return lineFlags.some((flag) => flag === true);
  if (typeof estData?.sendSnapshot?.[snapshotKey] === 'boolean') return estData.sendSnapshot[snapshotKey];
  if (hasRequest(estData) || storedPestServices(estData).has(serviceKey)) {
    return typeof estData?.sendSnapshot?.pestLargeHomeBrackets === 'boolean'
      ? estData.sendSnapshot.pestLargeHomeBrackets
      : false;
  }
  return null;
}

function pestPlanLargeHomeBracketsSignal(rawEstData) {
  return pestServiceLargeHomeBracketsSignal(rawEstData, 'pest_control', 'pestPlanLargeHomeBrackets', storedRequestsPestPlan);
}

function oneTimePestLargeHomeBracketsSignal(rawEstData) {
  return pestServiceLargeHomeBracketsSignal(rawEstData, 'one_time_pest', 'oneTimePestLargeHomeBrackets', storedRequestsOneTimePest);
}

// Tri-state replay pin for GATE_PEST_LARGE_HOME_BRACKETS (owner 2026-12-02):
// returns boolean when pest/one-time-pest rows exist or snapshotted; null when unrelated so non-pest snapshots are untouched.
function pestLargeHomeBracketsSignal(rawEstData) {
  const estData = normalizeStored(rawEstData);
  const lineFlags = pestLineStamps(estData, 'pestLargeHomeBrackets', ['pest_control', 'one_time_pest']);
  if (lineFlags.length > 0) return lineFlags.some((flag) => flag === true);
  if (typeof estData?.sendSnapshot?.pestLargeHomeBrackets === 'boolean') {
    return estData.sendSnapshot.pestLargeHomeBrackets;
  }
  if (storedRequestsPest(estData) || storedPestServices(estData).size > 0) return false;
  return null;
}

// Tri-state replay pin for GATE_ONE_TIME_PEST_MEMBER_PERK_UNCLAMP (owner 2026-12-02):
// returns boolean when one_time_pest rows exist or snapshotted; null otherwise.
function oneTimePestMemberPerkUnclampSignal(rawEstData) {
  const estData = normalizeStored(rawEstData);
  const lineFlags = pestLineStamps(estData, 'oneTimePestMemberPerkUnclamped', ['one_time_pest']);
  if (lineFlags.length > 0) return lineFlags.some((flag) => flag === true);
  if (typeof estData?.sendSnapshot?.oneTimePestMemberPerkUnclamped === 'boolean') {
    return estData.sendSnapshot.oneTimePestMemberPerkUnclamped;
  }
  if (storedRequestsOneTimePest(estData) || storedPestServices(estData).has('one_time_pest')) return false;
  return null;
}

// One-time pest for NEW quotes (owner 2026-11-26, "only new estimtes": 1.8x, a 10% minimum over the first visit of a plan, no
// home-age step). Its own stamp, read by the same reader: true = priced before the rule (the 2.2 multiple and the plan's age step,
// the existing code path), false = priced under it. An estimate with priced lines and no stamp predates the rule; one with no priced
// lines pins nothing. An estimate that kept only its inputs but asks for pest or one-time pest was saved before the rule too: it
// reads legacy on a first send, a resend and every replay (a fresh draft the engine priced carries its stamp, false).
function storedRequestsPest(estData) {
  const data = normalizeStored(estData);
  if (!data || typeof data !== 'object') return false;
  const container = require('./estimate-result-container').storedEstimateContainer(data) || null;
  const request = data.engineRequest && typeof data.engineRequest === 'object' ? data.engineRequest : null;
  // The builder request names its services as tokens (PEST = the plan, OT_PEST = the one-time visit), as it names EXCLUSION.
  if (request && Array.isArray(request.selectedServices)
    && request.selectedServices.some((key) => ['PEST', 'OT_PEST'].includes(String(key || '').toUpperCase()))) return true;
  return [data.engineInputs, data.inputs, data.engineInput, container && container.inputs, request && request.inputs]
    .some((carrier) => carrier && typeof carrier === 'object' && carrier.services && typeof carrier.services === 'object'
      && !!(carrier.services.pest || carrier.services.oneTimePest));
}

// Pest above the 5,500 sq ft footprint table (owner 2026-11-26: +$8 per visit at quarterly for each 1,000 sq ft above it, no cap),
// new quotes only. Its own stamp, read by the same reader: true = priced before the rule (flat at the last bracket, the existing
// code), false = priced under it. An estimate with priced lines and no stamp predates the rule; one with no priced lines pins
// nothing. An estimate that kept only its inputs but asks for pest or one-time pest was saved before the rule too, on a first
// send, a resend and every replay (a fresh draft the engine priced carries its stamp, false). Plan-wide, no per-service marker:
// a pest service a revision adds to a legacy estimate stays on the old rule, so a replay never raises a sold price.
function savedLegacyPestAboveTableSignal(rawEstData) {
  const estData = normalizeStored(rawEstData);
  const { flag } = readRuleStamp(estData, 'legacyPestAboveTable');
  if (flag === undefined && (storedRequestsPest(estData) || storedPestServices(estData).size > 0)) return { legacyPestAboveTable: true };
  return { legacyPestAboveTable: flag };
}

// Whole-home sizing (owner 2026-11-26 "whole home": the bed bug treatment and the yearly rodent guarantee size on the home's TOTAL
// living area, as flea does), new quotes only. The cockroach treatment went back to the ground-floor footprint (owner 2026-11-27
// "skip the cockroach"; no quote was ever priced on its whole-home basis), so a cockroach request is no evidence here. Its own
// stamp, read by the same reader: true = priced before the rule (the ground-floor footprint, the existing code), false = priced
// under it. An estimate with priced lines and no stamp predates the rule; one with no priced lines pins nothing. An estimate that
// kept only its inputs but asks for one of the two was saved before the rule too, on a first send, a resend and every replay (a
// fresh draft the engine priced carries its stamp, false). Plan-wide, no per-service marker: a service a revision adds to a legacy
// estimate stays on the old rule, so a replay never raises a sold price (the whole home is never smaller than its ground floor).
function storedRequestsWholeHomeSizing(estData) {
  const data = normalizeStored(estData);
  if (!data || typeof data !== 'object') return false;
  const container = require('./estimate-result-container').storedEstimateContainer(data) || null;
  const request = data.engineRequest && typeof data.engineRequest === 'object' ? data.engineRequest : null;
  // The builder request names its services as tokens: BEDBUG and RODENT_GUARANTEE.
  const tokens = request && Array.isArray(request.selectedServices)
    ? request.selectedServices.map((key) => String(key || '').toUpperCase())
    : [];
  if (tokens.some((key) => ['BEDBUG', 'RODENT_GUARANTEE'].includes(key))) return true;
  return [data.engineInputs, data.inputs, data.engineInput, container && container.inputs, request && request.inputs]
    .some((carrier) => carrier && typeof carrier === 'object' && carrier.services && typeof carrier.services === 'object'
      && !!(carrier.services.bedBug || carrier.services.rodentGuarantee));
}

function savedLegacyWholeHomeSizingSignal(rawEstData) {
  const estData = normalizeStored(rawEstData);
  const { flag } = readRuleStamp(estData, 'legacyWholeHomeSizing');
  if (flag === undefined && storedRequestsWholeHomeSizing(estData)) return { legacyWholeHomeSizing: true };
  return { legacyWholeHomeSizing: flag };
}

// One lawn price lane (owner 2026-11-26, new quotes only: a bermuda or zoysia plan reads the St. Augustine rows of the market
// table, and a one-time lawn treatment is 1.8 x the St. Augustine anchor for every grass, +20% for insect or fungus work). Its own
// stamp, read by the same reader: true = priced before the rule (each grass's own rows, the Settings multiple and treatment
// factors, the existing code), false = priced under it. An estimate with priced lines and no stamp predates the rule; one with no
// priced lines pins nothing. An estimate that kept only its inputs but asks for lawn care, a one-time lawn treatment or the lawn
// pest knockdown was saved before the rule too, on a first send, a resend and every replay (a fresh draft the engine priced
// carries its stamp, false). Plan-wide, no per-service marker: a lawn service a revision adds to a legacy estimate stays on the
// old rule, as pest above the table does.
function storedRequestsLawn(estData) {
  const data = normalizeStored(estData);
  if (!data || typeof data !== 'object') return false;
  const container = require('./estimate-result-container').storedEstimateContainer(data) || null;
  const request = data.engineRequest && typeof data.engineRequest === 'object' ? data.engineRequest : null;
  // The builder request names its services as tokens (LAWN = the plan, OT_LAWN = the one-time treatment), as it names PEST.
  if (request && Array.isArray(request.selectedServices)
    && request.selectedServices.some((key) => ['LAWN', 'OT_LAWN'].includes(String(key || '').toUpperCase()))) return true;
  // The office form saves its own flags (svcLawn = the plan, svcOnetimeLawn = the one-time treatment and the lawn pest
  // knockdown), not a services block (pre-push audit P1): an unstamped draft holding them asks for lawn too.
  return [data.engineInputs, data.inputs, data.engineInput, container && container.inputs, request && request.inputs]
    .some((carrier) => carrier && typeof carrier === 'object' && (
      carrier.svcLawn === true || carrier.svcOnetimeLawn === true
      || (carrier.services && typeof carrier.services === 'object'
        && !!(carrier.services.lawn || carrier.services.oneTimeLawn || carrier.services.lawnPestControl))));
}

function savedLegacyLawnOneLaneSignal(rawEstData) {
  const estData = normalizeStored(rawEstData);
  const { flag } = readRuleStamp(estData, 'legacyLawnOneLane');
  if (flag === undefined && storedRequestsLawn(estData)) return { legacyLawnOneLane: true };
  return { legacyLawnOneLane: flag };
}

// Bahia joined the one lawn price (new quotes only, owner 2026-12-30): its own stamp, because a bahia quote made since 2026-11-26
// carries legacyLawnOneLane false yet was priced on the bahia rows. Only the bahia plan reads it.
function savedLegacyBahiaLawnPriceSignal(rawEstData) {
  const estData = normalizeStored(rawEstData);
  const { flag } = readRuleStamp(estData, 'legacyBahiaLawnPrice');
  return { legacyBahiaLawnPrice: flag === undefined && storedRequestsLawn(estData) ? true : flag };
}

// Termite bait excluded from WaveGuard % discounts (new quotes only, owner 2026-11-28): termite_bait still counts toward
// the WaveGuard tier, but receives 0% tier/bundle discount on fresh quotes. Its own stamp, read by the same reader:
// true = priced before the rule (receives WaveGuard tier %), false = priced under it (0% on termite_bait). An estimate
// with priced lines and no stamp predates the rule; one with no priced lines pins nothing. An estimate that kept only its
// inputs but asks for termite bait was saved before the rule too, on a first send, a resend and every replay.
function storedRequestsTermiteBait(estData) {
  const data = normalizeStored(estData);
  if (!data || typeof data !== 'object') return false;
  const container = require('./estimate-result-container').storedEstimateContainer(data) || null;
  const request = data.engineRequest && typeof data.engineRequest === 'object' ? data.engineRequest : null;
  if (request && Array.isArray(request.selectedServices)
    && request.selectedServices.some((key) => ['TERMITE_BAIT', 'TERMITE'].includes(String(key || '').toUpperCase()))) return true;
  return [data.engineInputs, data.inputs, data.engineInput, container && container.inputs, request && request.inputs]
    .some((carrier) => carrier && typeof carrier === 'object' && (
      carrier.svcTermiteBait === true
      || (carrier.services && typeof carrier.services === 'object'
        && !!(carrier.services.termite || carrier.services.termiteBait || carrier.services.termite_bait))));
}

function savedLegacyTermiteBaitPercentDiscountSignal(rawEstData) {
  const estData = normalizeStored(rawEstData);
  const { flag } = readRuleStamp(estData, 'legacyTermiteBaitPercentDiscount');
  if (flag === undefined && storedRequestsTermiteBait(estData)) return { legacyTermiteBaitPercentDiscount: true };
  return { legacyTermiteBaitPercentDiscount: flag };
}

// Lawn $55/application minimum shown honestly (new quotes only, owner 2026-11-28): quotes saved Nov 6-28 (#7709) inflated the
// crossed-out list price so the discounted price landed on the minimum. Its own stamp, same freeze as every rule stamp above:
// a priced estimate with no stamp predates the rule and replays that inflated list byte-identically (readRuleStamp: true);
// a new quote stamps false and keeps its real list.
function savedLegacyLawnMinRaiseListSignal(rawEstData) {
  const { flag } = readRuleStamp(normalizeStored(rawEstData), 'legacyLawnMinRaiseList');
  return { legacyLawnMinRaiseList: flag };
}

// Mosquito flat +10% yard-touching water rule (new quotes only, owner 2026-12-01 "mosquito flat 10"):
// retires graduated mosquitoWaterMult (1.20x-1.75x) and irrigation (+0.08) on new quotes; saved quotes
// priced before 2026-12-01 replay their exact original price through pricingMetadata.legacyMosquitoWaterFlat.
function storedRequestsMosquito(estData) {
  const data = normalizeStored(estData);
  if (!data || typeof data !== 'object') return false;
  const container = require('./estimate-result-container').storedEstimateContainer(data) || null;
  const request = data.engineRequest && typeof data.engineRequest === 'object' ? data.engineRequest : null;
  if (request && Array.isArray(request.selectedServices)
    && request.selectedServices.some((key) => String(key || '').toUpperCase() === 'MOSQUITO')) return true;
  return [data.engineInputs, data.inputs, data.engineInput, container && container.inputs, request && request.inputs]
    .some((carrier) => carrier && typeof carrier === 'object' && (
      carrier.svcMosquito === true
      || (carrier.services && typeof carrier.services === 'object' && !!carrier.services.mosquito)));
}

function savedLegacyMosquitoWaterFlatSignal(rawEstData) {
  const estData = normalizeStored(rawEstData);
  const { container, flag } = readRuleStamp(estData, 'legacyMosquitoWaterFlat');
  const mqLines = [].concat(container.lineItems || [], estData?.engineResult?.lineItems || [])
    .filter((line) => line && line.service === 'mosquito');
  if (mqLines.some((line) => line.legacyMosquitoWaterFlat === false)
    || container.results?.mqMeta?.legacyMosquitoWaterFlat === false) {
    return { legacyMosquitoWaterFlat: false };
  }
  if (flag === undefined && storedRequestsMosquito(estData)) return { legacyMosquitoWaterFlat: true };
  return { legacyMosquitoWaterFlat: flag };
}

const storedMosquitoLine = (container) => [].concat(container.lineItems || []).find((item) => item?.service === 'mosquito') || container.results?.mqMeta;
// A sent quote can hold only its frozen page: its service sections and what each choice includes.
function frozenPageServices(estData, container) {
  if (container.result || container.lineItems || container.recurring || container.results) return [];
  const { services = [], frequencies = [] } = estData?.sendSnapshot?.pricingBundle || {};
  const plans = [].concat(services || []).filter((section) => section?.isRecurring !== false)
    .flatMap((section) => [section, ...[].concat(section?.memberKeys || []).map((key) => ({ key }))]);
  return [].concat(plans, ...[].concat(frequencies || []).map((row) => [].concat(row?.included || [], row?.perServiceTreatments || [])))
    .filter((row) => !/one[-_ ]?time/i.test([row?.key, row?.service, row?.label, row?.name].join(' ')));
}
const storedHasMosquito = (rawEstData) => {
  const { recurringServiceKey } = require('./estimates/recurring-service-key');
  const estData = normalizeStored(rawEstData);
  const { container } = readRuleStamp(estData, 'legacyMosquitoPlanPrices');
  // The oldest saved results hold only the plan's summary row or its price tiers.
  const summary = [].concat(container.recurring?.services || [], container.results?.recurring?.services || [], frozenPageServices(estData, container));
  return summary.some((row) => row && recurringServiceKey(row) === 'mosquito')
    || Boolean(storedMosquitoLine(container) || container.results?.mq) || storedRequestsMosquito(estData);
};

// Mosquito plan prices by lot size (new quotes only, owner 2026-12-25): the mosquito line's own stamp, else the estimate's. A priced or
// input-only mosquito quote with no stamp was made before them and keeps its price.
function savedLegacyMosquitoPlanPricesSignal(rawEstData) {
  const estData = normalizeStored(rawEstData);
  const { container, flag } = readRuleStamp(estData, 'legacyMosquitoPlanPrices');
  const line = storedMosquitoLine(container);
  if (typeof line?.legacyMosquitoPlanPrices === 'boolean') return { legacyMosquitoPlanPrices: line.legacyMosquitoPlanPrices };
  return { legacyMosquitoPlanPrices: flag ?? (storedRequestsMosquito(estData) ? true : undefined) };
}

// Any sign that a saved quote has sealing on it: its rows in every stored shape, the page it was sent with, or what it asked for.
const isSealingName = (row) => /^rodent exclusion/i.test(row?.name || row?.label || '');
function storedHasSealing(estData) {
  const { container } = readRuleStamp(estData, 'legacySealSpotPrice');
  const { storedRodentExclusionRows } = require('./estimate-result-container');
  const page = estData?.sendSnapshot?.pricingBundle?.oneTimeBreakdown?.items || [];
  const lists = [container, container.oneTime, container.results?.oneTime].flatMap((part) => [part?.items, part?.specItems, part?.lineItems]);
  const forms = [estData?.inputs, estData?.engineInputs, estData?.form, container.inputs];
  return [page, ...lists].flat().some(isSealingName) || forms.some((form) => form?.svcExclusion === true)
    || storedRodentExclusionRows(estData).length > 0 || storedRodentExclusionRows({ lineItems: page }).length > 0
    || storedRequestsExclusion(estData);
}

// Spot sealing at $175 a spot (new quotes only, owner 2026-12-25): a priced or input-only sealing quote with no stamp was made
// before it and keeps its price.
const savedLegacySealSpotPriceSignal = (estData) => ({ legacySealSpotPrice: savedSealingStamp(estData, 'legacySealSpotPrice') });

// Bird boxes at $225, $295 and $395 (new quotes only, owner 2027-01-01): the same rule.
const savedLegacyBirdBoxPricesSignal = (estData) => ({ legacyBirdBoxPrices: savedSealingStamp(estData, 'legacyBirdBoxPrices') });

function savedSealingStamp(rawEstData, stamp) {
  const estData = normalizeStored(rawEstData);
  const { flag, from } = readRuleStamp(estData, stamp);
  const line = require('./estimate-result-container').storedRodentExclusionRows(estData).map((row) => row[stamp]).find((value) => typeof value === 'boolean');
  if (from === 'priced' && line !== undefined) return line; // the mapped rows are all that kept the stamp
  return flag ?? (storedHasSealing(estData) ? true : undefined);
}

// Every row of a saved quote that is this one-time visit, in every stored shape and on the page it was sent with.
function storedOneTimeRows(estData, rule) {
  const { container } = readRuleStamp(estData, rule.stamp);
  const nested = container.results?.oneTime;
  const lists = [container, container.oneTime, nested].flatMap((part) => [part?.items, part?.specItems, part?.lineItems]);
  return [...lists, Array.isArray(nested) ? nested : [], estData?.sendSnapshot?.pricingBundle?.oneTimeBreakdown?.items]
    .flat().filter((row) => row && ([row.service, row.serviceKey].includes(rule.service) || rule.name.test(row.name || row.label || '')));
}
function storedHasOneTime(estData, rule) {
  const forms = [estData?.inputs, estData?.engineInputs, estData?.form, estData?.result?.inputs];
  return storedOneTimeRows(estData, rule).length > 0 || forms.some((form) => form?.[rule.form] === true)
    || storedRequestsPestService(estData, rule.token, rule.input);
}

// The $149 one-time minimum (new quotes only, owner 2026-12-28): the visit's own stamp, else the estimate's. A priced or input-only quote
// with no stamp was made before it and keeps $199.
function savedOneTimeMinimumSignals(rawEstData) {
  const estData = normalizeStored(rawEstData);
  return Object.fromEntries(require('./pricing-engine/one-time-minimum').RULES.map((rule) => {
    const own = storedOneTimeRows(estData, rule).map((row) => row[rule.stamp]).find((stamp) => typeof stamp === 'boolean');
    return [rule.stamp, own ?? readRuleStamp(estData, rule.stamp).flag ?? (storedHasOneTime(estData, rule) ? true : undefined)];
  }));
}

// The minimums a revised quote stays on, for the engine's own input; nothing for a visit the quote never had.
function quotedOneTimeMinimums(rawEstData) {
  const estData = normalizeStored(rawEstData);
  const signals = savedOneTimeMinimumSignals(estData);
  return Object.fromEntries(require('./pricing-engine/one-time-minimum').RULES.filter((rule) => storedHasOneTime(estData, rule))
    .map((rule) => [rule.quoted, signals[rule.stamp]]));
}

// The sealing and bird box prices a revised quote stays on, for the engine's own input; empty when the quote had no sealing.
function quotedSealRule(rawEstData) {
  const { legacySealSpotPrice } = savedLegacySealSpotPriceSignal(rawEstData);
  if (legacySealSpotPrice === undefined || !storedHasSealing(normalizeStored(rawEstData))) return {};
  return {
    [require('./pricing-engine/seal-spot-price').QUOTED_ON_OLD_SPOT_PRICE]: legacySealSpotPrice,
    [require('./pricing-engine/bird-box-prices').QUOTED_ON_OLD_BIRD_BOX_PRICES]: savedLegacyBirdBoxPricesSignal(rawEstData).legacyBirdBoxPrices,
  };
}

// A service this change adds was never quoted, so it takes today's price: its saved rule goes before a technician's quote is
// cleaned, which drops the list of what was added.
function dropAddedServiceRules(input) {
  const added = input.addedServiceKeys || [];
  if (added.includes('mosquito')) delete input[require('./pricing-engine/mosquito-plan-prices').QUOTED_ON_OLD_PRICES];
  if (added.includes('rodent_exclusion')) {
    delete input[require('./pricing-engine/seal-spot-price').QUOTED_ON_OLD_SPOT_PRICE];
    delete input[require('./pricing-engine/bird-box-prices').QUOTED_ON_OLD_BIRD_BOX_PRICES];
  }
  if (added.includes('bed_bug')) delete input[require('./pricing-engine/bed-bug-prices').QUOTED_ON_OLD_BED_BUG_PRICES];
  for (const rule of require('./pricing-engine/one-time-minimum').RULES) if (added.includes(rule.service)) delete input[rule.quoted];
  return input;
}

// The price list a revised quote's mosquito plan stays on, for the engine's own input; empty when the quote had no mosquito.
function quotedMosquitoRule(storedEstimateData) {
  if (!storedHasMosquito(storedEstimateData)) return {};
  const { QUOTED_ON_OLD_PRICES } = require('./pricing-engine/mosquito-plan-prices');
  return { [QUOTED_ON_OLD_PRICES]: savedLegacyMosquitoPlanPricesSignal(storedEstimateData).legacyMosquitoPlanPrices ?? true };
}

// Bed bug subcontract 1.25x vendor floor rule (new quotes only, 2026-12-02): saved quotes
// priced before the floor replay their exact original price through pricingMetadata.legacyBedBugSubcontractFloor.
function storedRequestsBedBug(estData) {
  const data = normalizeStored(estData);
  if (!data || typeof data !== 'object') return false;
  const container = require('./estimate-result-container').storedEstimateContainer(data) || null;
  const request = data.engineRequest && typeof data.engineRequest === 'object' ? data.engineRequest : null;
  if (request && Array.isArray(request.selectedServices)
    && request.selectedServices.some((key) => ['BEDBUG', 'BED_BUG'].includes(String(key || '').toUpperCase()))) return true;
  return [data.engineInputs, data.inputs, data.engineInput, container && container.inputs, request && request.inputs]
    .some((carrier) => carrier && typeof carrier === 'object' && (
      carrier.svcBedbug === true
      || carrier.svcBedBug === true
      || (carrier.services && typeof carrier.services === 'object' && !!(carrier.services.bedBug || carrier.services.bed_bug))));
}

const isBedBugRow = (line) => !!line && typeof line === 'object' && (
  line.service === 'bed_bug'
  || /bed[\s_-]?bug/i.test(String(line.label || line.displayName || line.name || ''))
);

function snapshotHasBedBug(estData) {
  const items = estData?.sendSnapshot?.pricingBundle?.oneTimeBreakdown?.items;
  return Array.isArray(items) && items.some(isBedBugRow);
}

// A bed bug rule's stamp on a saved quote: the bed bug line's own, else the estimate's. A bed bug quote with no stamp was made before it.
function savedBedBugStamp(rawEstData, stamp) {
  const estData = normalizeStored(rawEstData);
  const { container, flag, from } = readRuleStamp(estData, stamp);
  const nestedOneTime = container.results?.oneTime;
  // The older saves kept results.oneTime as the list of rows itself.
  const bbLines = [container, container.oneTime, nestedOneTime]
    .flatMap((held) => [held?.lineItems, held?.specItems, held?.items])
    .concat(nestedOneTime)
    .flat()
    .filter(isBedBugRow);
  if (bbLines.some((line) => line[stamp] === false)) return false;
  if (from !== 'priced') return flag;
  return bbLines.length > 0 || storedRequestsBedBug(estData) || snapshotHasBedBug(estData) ? true : undefined;
}

const savedLegacyBedBugSubcontractFloorSignal = (estData) => ({
  legacyBedBugSubcontractFloor: savedBedBugStamp(estData, 'legacyBedBugSubcontractFloor'),
});

// Bed bug prices of 2026-12-28 (new quotes only): a quote that kept only its inputs and asks for bed bug work was made before them too.
function savedLegacyBedBugPricesSignal(rawEstData) {
  const stamp = savedBedBugStamp(rawEstData, 'legacyBedBugPrices1228');
  return { legacyBedBugPrices1228: stamp ?? (storedRequestsBedBug(rawEstData) || snapshotHasBedBug(normalizeStored(rawEstData)) ? true : undefined) };
}

// The bed bug prices a revised quote stays on, for the engine's own input; empty when the quote had no bed bug work.
function quotedBedBugRule(rawEstData) {
  const { legacyBedBugPrices1228 } = savedLegacyBedBugPricesSignal(rawEstData);
  if (legacyBedBugPrices1228 === undefined) return {};
  return { [require('./pricing-engine/bed-bug-prices').QUOTED_ON_OLD_BED_BUG_PRICES]: legacyBedBugPrices1228 };
}

// Existing recurring pest member free Tier-1 Paper Wasp / Mud Dauber (GATE_MEMBER_FREE_TIER1_WASP, 2026-12-02).
const isStingingRow = (l) => !!l && typeof l === 'object' && (
  l.service === 'stinging_insect' || l.service === 'stinging_insect_v2'
  || /stinging[\s_-]?insect|paper\s+wasp|mud\s+dauber|yellow[\s_-]?jacket|hornet|honey\s?bee/i.test(String(l.label || l.displayName || l.name || ''))
);
function storedRequestsStinging(estData) {
  const data = normalizeStored(estData);
  if (!data || typeof data !== 'object') return false;
  const c = require('./estimate-result-container').storedEstimateContainer(data) || null;
  const req = data.engineRequest && typeof data.engineRequest === 'object' ? data.engineRequest : null;
  if (Array.isArray(req?.selectedServices) && req.selectedServices.some((k) => ['STING', 'STINGING', 'WASP'].includes(String(k || '').toUpperCase()))) return true;
  return [data.engineInputs, data.inputs, data.engineInput, c?.inputs, req?.inputs]
    .some((x) => x && typeof x === 'object' && (x.svcSting === true || x.svcWasp === true || !!x.services?.stinging));
}
function stingingRowsInContainer(c) {
  const n = c?.results?.oneTime;
  return [].concat(c?.lineItems || [], c?.specItems || [], c?.oneTime?.items || [], c?.oneTime?.specItems || [],
    Array.isArray(n) ? n : [].concat(n?.items || [], n?.specItems || [])).filter(isStingingRow);
}
function savedMemberFreeTier1WaspSignal(rawEstData) {
  const estData = normalizeStored(rawEstData);
  const { container, flag, from } = readRuleStamp(estData, 'memberFreeTier1Wasp');
  if (from === 'metadata' || from === 'lines' || from === 'snapshot') return { memberFreeTier1Wasp: flag === true };
  const stingLines = stingingRowsInContainer(container);
  const lineStamp = stingLines.map((l) => l.memberFreeTier1Wasp).find((v) => typeof v === 'boolean');
  if (typeof lineStamp === 'boolean') return { memberFreeTier1Wasp: lineStamp };
  if (stingLines.some((l) => l.memberFreeTier1WaspApplied === true)) return { memberFreeTier1Wasp: true };
  const legacyRead = readRuleStamp(estData, 'legacyMemberFreeTier1Wasp');
  if (legacyRead.from !== 'priced') return { legacyMemberFreeTier1Wasp: legacyRead.flag === true };
  const snapItems = estData?.sendSnapshot?.pricingBundle?.oneTimeBreakdown?.items;
  const hasEvidence = stingLines.length > 0 || storedRequestsStinging(estData) || (Array.isArray(snapItems) && snapItems.some(isStingingRow));
  return hasEvidence ? { legacyMemberFreeTier1Wasp: true } : {};
}

// Which pest services a stored estimate priced (or asked for), from EVERY shape the estimate page's choice and breakdown readers read
// (routes/estimate-public.js: oneTimePestChoiceAmountFromResultStats / FromRecurringServices / FromBreakdown, normalizeOneTimeBreakdown,
// recurringServicesWithSupplements). One list of shapes, kept here so the stamp reader and the page cannot drift (a table test names each).
// Returns a Set of 'pest_control' (the plan) and 'one_time_pest' (the visit).
const hasNumber = (row, keys) => !!row && typeof row === 'object' && keys.some((k) => Number(row[k]) > 0);
const PLAN_PRICE_KEYS = ['pa', 'perApp', 'perVisit', 'perTreatment', 'basePrice', 'mo', 'monthly', 'monthlyBase', 'ann', 'annual', 'annualTotal', 'annualAfterDiscount'];
const PEST_NAME = /pest/i;
const NOT_PEST_PLAN = /termite|mosquito|rodent|lawn|shrub|palm|mist|wdo|exclusion|flea|roach|bed ?bug/i;
function storedPestServices(rawEstData) {
  const estData = normalizeStored(rawEstData);
  const out = new Set();
  const container = require('./estimate-result-container').storedEstimateContainer(estData) || {};
  // A bare estimate_data (the priced rows at its top level, neither result nor engineResult) is its own container, as the page's readers take it.
  const sources = [container, estData?.result && typeof estData.result === 'object' ? estData.result : null,
    estData?.engineResult && typeof estData.engineResult === 'object' ? estData.engineResult : null,
    !estData?.result && !estData?.engineResult && estData && typeof estData === 'object' ? estData : null].filter(Boolean);
  for (const src of sources) {
    // The plan: result.pestTiers, results.pestTiers / results.pest, recurring.services pest rows, raw lines.
    if ([].concat(src.pestTiers || []).some((t) => hasNumber(t, PLAN_PRICE_KEYS))) out.add('pest_control');
    if ([].concat(src.results?.pestTiers || []).some((t) => hasNumber(t, PLAN_PRICE_KEYS))) out.add('pest_control');
    if (hasNumber(src.results?.pest, PLAN_PRICE_KEYS)) out.add('pest_control');
    if ([].concat(src.recurring?.services || []).some((r) => PEST_NAME.test(String(r?.name || r?.label || r?.service || ''))
      && !NOT_PEST_PLAN.test(String(r?.name || r?.label || r?.service || '')) && hasNumber(r, PLAN_PRICE_KEYS))) out.add('pest_control');
    if ([].concat(src.lineItems || []).some((l) => l?.service === 'pest_control' && hasNumber(l, [...PLAN_PRICE_KEYS, 'annualAfterDiscount']))) out.add('pest_control');
    // The one-time visit: its line, the mapped one-time rows (items, specItems, nested results.oneTime as a list or with items/specItems).
    const nested = src.results?.oneTime;
    const oneTimeRows = [].concat(src.lineItems || [], src.oneTime?.items || [], src.oneTime?.specItems || [],
      Array.isArray(nested) ? nested : [].concat(nested?.items || [], nested?.specItems || []));
    if (oneTimeRows.some((r) => r?.service === 'one_time_pest' && !r.quoteRequired && hasNumber(r, ['price', 'amount', 'priceAfterDiscount']))) out.add('one_time_pest');
  }
  // The frozen send snapshot's bundle: frequencies rows and the one-time breakdown.
  const bundle = estData?.sendSnapshot?.pricingBundle;
  if (bundle && typeof bundle === 'object') {
    // A frequency row carries every plan in the cart: it counts only when it names the pest plan.
    if ([].concat(bundle.frequencies || []).some((f) => hasNumber(f, ['monthly', 'annual', 'perVisit', 'pa']) && /pest[_ ]control/i.test(JSON.stringify(f)))) out.add('pest_control');
    if ([].concat(bundle.oneTimeBreakdown?.items || []).some((r) => r?.service === 'one_time_pest' && hasNumber(r, ['amount', 'price']))) out.add('one_time_pest');
  }
  return out;
}

function savedLegacyOneTimePestBufferSignal(rawEstData) {
  const estData = normalizeStored(rawEstData);
  const { flag } = readRuleStamp(estData, 'legacyOneTimePestBuffer');
  // No stamp: a priced pest row in ANY shape the page reads, or inputs that request pest, predates the rule.
  if (flag === undefined && (storedRequestsPest(estData) || storedPestServices(estData).size > 0)) return { legacyOneTimePestBuffer: true };
  return { legacyOneTimePestBuffer: flag };
}

// On a legacy estimate, the pest services priced under the NEW rule: those whose saved line carries legacyOneTimePestBuffer=false
// (a revision added them; the engine stamped the line). That is the only evidence for this rule: the flat currentRulesServices
// history predates it, so an older revision's entry never turns the rule on.
function savedOneTimePestCurrentServices(rawEstData) {
  const estData = normalizeStored(rawEstData);
  const { container } = readRuleStamp(estData, 'legacyOneTimePestBuffer');
  return [...new Set([
    ...pestRuleRows(container).filter((r) => r.flag === false).map((r) => r.service),
    ...frozenPestCurrentServices(estData),
  ])];
}

// The per-service rule a send snapshot froze when its rows could no longer say (the bundle's marker, or the snapshot's own copy
// left when the bundle was dropped): services priced under the new rule on an estimate that is otherwise old.
function frozenPestCurrentServices(estData) {
  const snapshot = estData?.sendSnapshot && typeof estData.sendSnapshot === 'object' ? estData.sendSnapshot : null;
  const list = snapshot?.oneTimePestCurrentServices ?? snapshot?.pricingBundle?.oneTimePestCurrentServices;
  return Array.isArray(list) ? list.filter((k) => ['pest_control', 'one_time_pest'].includes(k)) : [];
}

// The per-service stamp wherever a saved shape keeps it: the engine's raw lines, or the mapped result (which drops the lines): the
// plan row (results.pest) and the one-time pest rows (oneTime.items / specItems, results.oneTime as an array or with items).
function pestRuleRows(container) {
  const rows = [];
  const add = (service, row) => { if (row && typeof row === 'object' && typeof row.legacyOneTimePestBuffer === 'boolean') rows.push({ service, flag: row.legacyOneTimePestBuffer }); };
  for (const l of [].concat(container.lineItems || [])) if (l && ['pest_control', 'one_time_pest'].includes(l.service)) add(l.service, l);
  add('pest_control', container.results?.pest);
  const nested = container.results?.oneTime;
  for (const list of [container.oneTime?.items, container.oneTime?.specItems, Array.isArray(nested) ? nested : nested?.items, nested?.specItems]) {
    for (const row of [].concat(list || [])) if (row && row.service === 'one_time_pest') add('one_time_pest', row);
  }
  return rows;
}

// Is the one-time pest rule still the OLD one for this saved estimate (the estimate page's "both choices" amount asks)? The
// estimate-wide stamp says it predates the rule; a pest line carrying its own stamp, or the flat list of services a revision added
// under the current rules, says that service was priced on the new one.
function savedOneTimePestRuleLegacy(rawEstData) {
  const estData = normalizeStored(rawEstData);
  const { container } = readRuleStamp(estData, 'legacyOneTimePestBuffer');
  const flag = savedLegacyOneTimePestBufferSignal(estData).legacyOneTimePestBuffer;
  if (flag !== true) return false;
  // The one-time visit's own stamp decides the page's one-time choice when that line exists; the plan's stamp only for a plan-only offer
  // (a retained legacy plan beside a one-time visit a revision added shows the visit's rule).
  const rows = pestRuleRows(container);
  const row = rows.find((r) => r.service === 'one_time_pest') || rows[0];
  if (row) return row.flag;
  // No row to read (snapshot-only): the per-service marker the snapshot froze. The visit's own entry decides first, then the plan's.
  const frozen = frozenPestCurrentServices(estData);
  return !(frozen.includes('one_time_pest') || frozen.includes('pest_control'));
}

// Every rule stamp a send snapshot's pricing bundle can be the only evidence for, each read from its OWN evidence (a priced,
// unstamped snapshot is evidence for several rules at once). A later branch that adds a "which rules priced this estimate" stamp
// adds its key here.
const FROZEN_RULE_STAMPS = [
  ['legacyPricingRules', (data) => readRuleStamp(data, 'legacyPricingRules').flag],
  ['legacyTwoStoryRoof', (data) => savedLegacyTwoStoryRoofSignal(data).legacyTwoStoryRoof],
  ['legacyRodentAudit1202', (data) => savedLegacyRodentAudit1202Signal(data).legacyRodentAudit1202],
  ['legacyWdoFlat', (data) => savedLegacyWdoFlatSignal(data).legacyWdoFlat],
  ['legacyOneTimePestBuffer', (data) => savedLegacyOneTimePestBufferSignal(data).legacyOneTimePestBuffer],
  ['legacyPestAboveTable', (data) => savedLegacyPestAboveTableSignal(data).legacyPestAboveTable],
  ['legacyWholeHomeSizing', (data) => savedLegacyWholeHomeSizingSignal(data).legacyWholeHomeSizing],
  ['legacyLawnOneLane', (data) => savedLegacyLawnOneLaneSignal(data).legacyLawnOneLane],
  ['legacyBahiaLawnPrice', (data) => savedLegacyBahiaLawnPriceSignal(data).legacyBahiaLawnPrice],
  ['legacySpecialty1126', (data) => savedLegacySpecialty1126Signal(data).legacySpecialty1126],
  ['legacyTermiteBaitPercentDiscount', (data) => savedLegacyTermiteBaitPercentDiscountSignal(data).legacyTermiteBaitPercentDiscount],
  ['legacyLawnMinRaiseList', (data) => savedLegacyLawnMinRaiseListSignal(data).legacyLawnMinRaiseList],
  ['legacyMosquitoWaterFlat', (data) => savedLegacyMosquitoWaterFlatSignal(data).legacyMosquitoWaterFlat],
  ['legacyMosquitoPlanPrices', (data) => savedLegacyMosquitoPlanPricesSignal(data).legacyMosquitoPlanPrices],
  ['legacySealSpotPrice', (data) => savedLegacySealSpotPriceSignal(data).legacySealSpotPrice],
  ['legacyBirdBoxPrices', (data) => savedLegacyBirdBoxPricesSignal(data).legacyBirdBoxPrices],
  ...require('./pricing-engine/one-time-minimum').STAMPS.map((stamp) => [stamp, (data) => savedOneTimeMinimumSignals(data)[stamp]]),
  ['legacyBedBugSubcontractFloor', (data) => savedLegacyBedBugSubcontractFloorSignal(data).legacyBedBugSubcontractFloor],
  ['legacyBedBugPrices1228', (data) => savedLegacyBedBugPricesSignal(data).legacyBedBugPrices1228],
  ['memberFreeTier1Wasp', (data) => savedMemberFreeTier1WaspSignal(data).memberFreeTier1Wasp],
  ['legacyMemberFreeTier1Wasp', (data) => savedMemberFreeTier1WaspSignal(data).legacyMemberFreeTier1Wasp],
  ['preSlabLargeRules', (data) => require('./estimate-tree-shrub-knob-replay').preSlabLargeRulesSignalForReplay(data)],
  ['palmPricingV2', (data) => {
    const s = savedPalmReplaySignals(data);
    return typeof s.palmPricingV2Replay === 'boolean' ? s.palmPricingV2Replay : undefined;
  }],
  ['pestLargeHomeBrackets', (data) => pestLargeHomeBracketsSignal(data)],
  ['pestPlanLargeHomeBrackets', (data) => pestPlanLargeHomeBracketsSignal(data)],
  ['oneTimePestLargeHomeBrackets', (data) => oneTimePestLargeHomeBracketsSignal(data)],
  ['oneTimePestMemberPerkUnclamped', (data) => oneTimePestMemberPerkUnclampSignal(data)],
  ['exclusionPricingV2', (data) => require('./pricing-engine/exclusion-pricing-v2').readExplicitExclusionPricingV2Stamp(data)],
];

// Before a send snapshot's pricing bundle is dropped (a tier change, a relabel), freeze the rule stamps its prices were read
// under onto the snapshot: the bundle is the only evidence of a snapshot-only quote's prices, and without a stamp the reader
// would find nothing priced and replay it on today's rules. Each missing stamp is resolved on its own, before the bundle goes.
// Mutates estData.sendSnapshot (a copy of it); a stamp the snapshot already carries, or one with no evidence, is left alone.
function freezeSnapshotRuleStamps(estData) {
  if (!estData || typeof estData !== 'object' || !estData.sendSnapshot || typeof estData.sendSnapshot !== 'object') return;
  const frozen = {};
  for (const [key, read] of FROZEN_RULE_STAMPS) {
    if (typeof estData.sendSnapshot[key] === 'boolean') continue;
    const flag = read(estData);
    if (typeof flag === 'boolean') frozen[key] = flag;
  }
  // The per-service rules ride the bundle; keep each current-services list on the snapshot when the bundle goes.
  if (estData.sendSnapshot.pricingBundle) {
    for (const [key, reader] of [
      ['specialty1126CurrentServices', savedSpecialty1126CurrentServices],
      ['oneTimePestCurrentServices', savedOneTimePestCurrentServices],
      ['rodentAudit1202CurrentServices', savedRodentAudit1202CurrentServices],
    ]) {
      if (Array.isArray(estData.sendSnapshot[key])) continue;
      const list = reader(estData);
      if (list.length) frozen[key] = list;
    }
  }
  const bundledChoice = estData.sendSnapshot.pricingBundle?.oneTimePestChoice;
  if (bundledChoice && !estData.sendSnapshot.oneTimePestChoice) frozen.oneTimePestChoice = bundledChoice;
  require('./pricing-engine/exclusion-pricing-v2').attachFrozenSameDayDate(estData, frozen);
  // The bedroom-band verdict rides the bundle the same way.
  if (estData.sendSnapshot.pricingBundle?.bandPricedPest === true && estData.sendSnapshot.bandPricedPest !== true) frozen.bandPricedPest = true;
  if (Object.keys(frozen).length) estData.sendSnapshot = { ...estData.sendSnapshot, ...frozen };
}

// Year-1 no-5% annual prepay policy (GATE_NO_YEAR1_PREPAY_DISCOUNT, 2026-11-27):
// returns { year1PrepayNoPercent: true } only when the stored estimate carries
// the stamp (so legacy snapshots remain byte-identical when absent).
function savedYear1PrepayNoPercentSignal(rawEstData) {
  const estData = normalizeStored(rawEstData);
  return require('./estimate-converter').estimateHasNoYear1PrepayPercent(estData)
    ? { year1PrepayNoPercent: true }
    : {};
}

// ── the shared signal set ───────────────────────────────────────

// Every saved floor signal this estimate carries, as engine INPUT-level keys.
// Callers spread the result into the engine input; a key is present only when
// the estimate actually carries that signal.
//
// estimateLawnProgramMinimumSignal stays in estimate-converter and is required
// lazily — that module requires the pricing engine at load, and a top-level
// require here would close a cycle through the two replay callers. Same dodge
// commercial-floor-replay.js uses.
function savedPalmInputOptions(saved) {
  const services = saved?.engineInputs?.services || saved?.inputs?.services;
  return services?.palm || services?.palmInjection || null;
}

function inferSavedPalmAppsPerYear(palm) {
  if (!palm || typeof palm !== 'object') return undefined;
  const direct = Number(palm.appsPerYear ?? palm.visitsPerYear);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const annual = Number(palm.annualBeforeCredits ?? palm.annual ?? palm.ann);
  const perVisit = Number(palm.perVisit);
  if (!(annual > 0 && perVisit > 0)) return undefined;
  const ratio = annual / perVisit;
  if (Math.abs(ratio - 0.5) <= 0.05) return 0.5;
  const rounded = Math.round(ratio);
  return rounded >= 1 && Math.abs(ratio - rounded) <= 0.05 ? rounded : undefined;
}

const LEGACY_REMOVED_PALM_APPS = Object.freeze({ treeAge: 0.5, insecticide: 2, combo: 2 });

function inferRemovedPalmAppsPerYear(saved, palmRemoval) {
  const stamped = Number(palmRemoval?.provenance?.floorSignals?.palmAppsPerYearReplay);
  if (Number.isFinite(stamped) && stamped > 0) return stamped;
  const treatmentType = savedPalmInputOptions(saved)?.treatmentType;
  return LEGACY_REMOVED_PALM_APPS[treatmentType];
}

const LEGACY_COMBO_PRICE_BY_SIZE = Object.freeze({ small: 65, medium: 75, large: 95 });

function matchesLegacyComboSnapshot(palm) {
  if (!palm) return false;
  if (palm.treatmentType === 'combo') return true;
  if (/nutrition\s*\+\s*insecticide/i.test(String(palm.treatmentLabel || palm.detail || ''))) return true;
  if (palm.treatmentType || palm.treatmentLabel) return false;
  const size = String(palm.palmSize || '').toLowerCase();
  return size in LEGACY_COMBO_PRICE_BY_SIZE && Number(palm.pricePerPalm) === LEGACY_COMBO_PRICE_BY_SIZE[size];
}

function isSavedLegacyComboPalm(saved, palm, removedSignals) {
  if (removedSignals.palmLegacyComboReplay === true) return true;
  if (matchesLegacyComboSnapshot(palm)) return true;
  const inputPalm = savedPalmInputOptions(saved);
  return Boolean(inputPalm && inputPalm.treatmentType === 'combo');
}

function findSavedPalmArtifacts(estData) {
  const saved = estData || {};
  const result = saved.result || saved;
  const palmRows = [result.lineItems, saved.engineResult?.lineItems].filter(Array.isArray).flat();
  const palm = result.results?.injection
    || palmRows.find((line) => line?.service === 'palm_injection')
    || [].concat(result.quoteRequiredItems || []).find((item) => item?.service === 'palm_injection');
  const events = Array.isArray(saved.serviceOptOut?.events) ? saved.serviceOptOut.events : [];
  const palmRemoval = events.filter((event) => event?.serviceKey === 'palm_injection' && event.included === false).pop();
  return { saved, palm, palmRemoval };
}

function readSavedPalmPricingV2(saved, palm, removedSignals) {
  const candidates = [
    palm?.palmPricingV2,
    removedSignals.palmPricingV2Replay,
    saved.pricingMetadata?.palmPricingV2,
    saved.result?.pricingMetadata?.palmPricingV2,
    saved.engineResult?.pricingMetadata?.palmPricingV2,
    saved.sendSnapshot?.palmPricingV2,
  ];
  const explicit = candidates.find((v) => typeof v === 'boolean');
  return explicit ?? false;
}

function isSavedLegacyNutritionPalm(saved, palm, removedSignals, savedV2) {
  if (savedV2) return false;
  const label = String(palm?.treatmentLabel || '');
  return palm?.treatmentType === 'nutrition'
    || (/nutrition/i.test(label) && !/insecticide/i.test(label))
    || savedPalmInputOptions(saved)?.treatmentType === 'nutrition'
    || removedSignals.palmLegacyNutritionReplay === true;
}

function findSavedPalmLabTestLine(saved) {
  const result = (saved && saved.result) || saved || {};
  const lists = [
    result.lineItems,
    saved && saved.engineResult ? saved.engineResult.lineItems : null,
    result.oneTime ? result.oneTime.items : null,
  ];
  return lists.filter(Array.isArray).flat().find((item) => item && item.service === 'palm_lethal_bronzing_lab_test') || {};
}

function readExplicitNonNegativeFee(...candidates) {
  for (const value of candidates) {
    if (value === undefined || value === null || value === '') continue;
    const n = Number(value);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return null;
}

function findSavedPalmLabTestArtifact(saved, palm) {
  const p = palm || {};
  const l = findSavedPalmLabTestLine(saved);
  const rawMode = p.labTestMode || l.labTestMode;
  const mode = rawMode === 'pool' || rawMode === 'individual' ? rawMode : undefined;
  const fee = readExplicitNonNegativeFee(p.labTestFee, l.price, l.priceAfterDiscount);
  if (fee === null || (!mode && fee === 0)) return null;
  const rawCount = Number(p.palmCount || p.palms || l.palmCount);
  return {
    fee,
    mode,
    palmCount: Number.isInteger(rawCount) && rawCount > 0 ? rawCount : undefined,
  };
}

function readSavedPalmLabTestReplay(saved, palm, removedSignals) {
  const labArtifact = findSavedPalmLabTestArtifact(saved, palm);
  const fee = labArtifact ? labArtifact.fee : readExplicitNonNegativeFee(removedSignals.palmLabTestFeeReplay);
  if (fee === null) {
    return { palmLabTestFeeReplay: undefined, palmLabTestModeReplay: undefined, palmLabTestPalmCountReplay: undefined };
  }
  const rawMode = labArtifact ? labArtifact.mode : removedSignals.palmLabTestModeReplay;
  const mode = rawMode === 'pool' || rawMode === 'individual' ? rawMode : undefined;
  if (!mode && fee === 0) {
    return { palmLabTestFeeReplay: undefined, palmLabTestModeReplay: undefined, palmLabTestPalmCountReplay: undefined };
  }
  const rawCount = labArtifact ? labArtifact.palmCount : Number(removedSignals.palmLabTestPalmCountReplay);
  const palmCount = Number.isInteger(rawCount) && rawCount > 0 ? rawCount : undefined;
  return {
    palmLabTestFeeReplay: fee,
    palmLabTestModeReplay: mode,
    palmLabTestPalmCountReplay: palmCount,
  };
}

const EMPTY_PALM_REPLAY_SIGNALS = Object.freeze({
  palmAnnualRounding: undefined,
  palmMinPerVisitReplay: undefined,
  palmAppsPerYearReplay: undefined,
  palmLegacyComboReplay: undefined,
  palmLegacyComboPricePerPalmReplay: undefined,
  palmPricingV2Replay: undefined,
  palmLegacyNutritionReplay: undefined,
  palmLabTestFeeReplay: undefined,
  palmLabTestModeReplay: undefined,
  palmLabTestPalmCountReplay: undefined,
});

function savedPalmReplaySignals(estData) {
  // Precision, per-visit minimum, quote-time frequency, and retired combo rate are replay state:
  // prefer the mapped snapshot, falling back to the server-recorded opt-out removal event. Always
  // overwrite any input-claimed values, even when there is no saved palm evidence.
  const { saved, palm, palmRemoval } = findSavedPalmArtifacts(estData);
  if (!palm && !palmRemoval) return { ...EMPTY_PALM_REPLAY_SIGNALS };
  const removedSignals = palmRemoval?.provenance?.floorSignals || {};
  const palmMode = palm ? palm.annualRounding : removedSignals.palmAnnualRounding;
  const savedMinimum = Number(palm ? palm.minPerVisit : removedSignals.palmMinPerVisitReplay);
  const savedApps = palm ? inferSavedPalmAppsPerYear(palm) : inferRemovedPalmAppsPerYear(saved, palmRemoval);
  const legacyCombo = isSavedLegacyComboPalm(saved, palm, removedSignals);
  const savedComboRate = Number(palm ? palm.pricePerPalm : removedSignals.palmLegacyComboPricePerPalmReplay);
  const savedV2 = readSavedPalmPricingV2(saved, palm, removedSignals);
  const legacyNutrition = isSavedLegacyNutritionPalm(saved, palm, removedSignals, savedV2);
  const labReplay = readSavedPalmLabTestReplay(saved, palm, removedSignals);
  return {
    palmAnnualRounding: palmMode === 'cents' ? 'cents' : 'whole',
    palmMinPerVisitReplay: savedMinimum > 0 ? savedMinimum : undefined,
    palmAppsPerYearReplay: savedApps > 0 ? savedApps : undefined,
    palmLegacyComboReplay: legacyCombo ? true : undefined,
    palmLegacyComboPricePerPalmReplay: legacyCombo && savedComboRate > 0 ? savedComboRate : undefined,
    palmPricingV2Replay: savedV2,
    palmLegacyNutritionReplay: legacyNutrition ? true : undefined,
    ...labReplay,
  };
}

function savedFloorReplaySignals(estData, opts) {
  const saved = estData || {};
  const signals = savedPalmReplaySignals(estData);
  const lawnArm = estimateLawnFloorArmed(estData);
  if (typeof lawnArm === 'boolean') signals.useLawnCostFloor = lawnArm;
  Object.assign(signals, savedLawnCostPlusSignal(estData));
  const minSignal = require('./estimate-converter').estimateLawnProgramMinimumSignal(estData);
  if (minSignal != null) signals.lawnProgramMinimumMonthly = minSignal;
  Object.assign(signals, savedLawnMinimumAfterDiscountSignal(estData));
  Object.assign(signals, savedLegacyPricingRulesSignal(estData));
  Object.assign(signals, savedLegacyTwoStoryRoofSignal(estData));
  Object.assign(signals, savedLegacyRodentAudit1202Signal(estData));
  const currentRodentAudit = savedRodentAudit1202CurrentServices(estData);
  if (currentRodentAudit.length) signals.rodentAudit1202CurrentServices = currentRodentAudit;
  Object.assign(signals, savedLegacyWdoFlatSignal(estData));
  Object.assign(signals, savedLegacyOneTimePestBufferSignal(estData));
  Object.assign(signals, savedLegacyPestAboveTableSignal(estData));
  Object.assign(signals, savedLegacyWholeHomeSizingSignal(estData));
  Object.assign(signals, savedLegacyLawnOneLaneSignal(estData), savedLegacyBahiaLawnPriceSignal(estData));
  Object.assign(signals, savedLegacySpecialty1126Signal(estData));
  Object.assign(signals, savedLegacyTermiteBaitPercentDiscountSignal(estData));
  Object.assign(signals, savedLegacyLawnMinRaiseListSignal(estData));
  Object.assign(signals, savedLegacyMosquitoWaterFlatSignal(estData), savedLegacyMosquitoPlanPricesSignal(estData), savedLegacySealSpotPriceSignal(estData), savedLegacyBirdBoxPricesSignal(estData));
  Object.assign(signals, savedOneTimeMinimumSignals(estData));
  // The same rules in the form that survives a technician's quote, whose named rules the engine drops.
  Object.assign(signals, quotedMosquitoRule(estData), quotedSealRule(estData), quotedOneTimeMinimums(estData), quotedBedBugRule(estData));
  Object.assign(signals, savedLegacyBedBugSubcontractFloorSignal(estData), savedLegacyBedBugPricesSignal(estData));
  Object.assign(signals, savedMemberFreeTier1WaspSignal(estData));
  const currentSpecialty = savedSpecialty1126CurrentServices(estData);
  if (currentSpecialty.length) signals.specialty1126CurrentServices = currentSpecialty;
  // Only when a saved line carries the evidence; a posted copy in the stored inputs is stripped by the identity fields.
  // A removal prunes the plan's rows (and the line stamp with them); its server-recorded event kept the per-service stamp the
  // opt-out captured (provenance.floorSignals), so a restore prices the plan under the rule it was added on.
  const removedPest = (Array.isArray(saved.serviceOptOut?.events) ? saved.serviceOptOut.events : [])
    .filter((event) => event?.included === false)
    .flatMap((event) => [].concat(event?.provenance?.floorSignals?.oneTimePestCurrentServices || []));
  const currentPest = [...new Set([...savedOneTimePestCurrentServices(estData), ...removedPest])];
  if (currentPest.length) signals.oneTimePestCurrentServices = currentPest;
  const pest = estimatePestFloorSignal(estData);
  if (typeof pest.armed === 'boolean') signals.pestProgramFloorArmed = pest.armed;
  if (pest.perVisit != null) signals.pestProgramFloorPerVisit = pest.perVisit;
  const pestLargeBrackets = pestLargeHomeBracketsSignal(estData);
  signals.pestLargeHomeBracketsReplay = typeof pestLargeBrackets === 'boolean' ? pestLargeBrackets : undefined;
  const pestPlanLargeBrackets = pestPlanLargeHomeBracketsSignal(estData);
  signals.pestPlanLargeHomeBracketsReplay = typeof pestPlanLargeBrackets === 'boolean' ? pestPlanLargeBrackets : undefined;
  const oneTimeLargeBrackets = oneTimePestLargeHomeBracketsSignal(estData);
  signals.oneTimePestLargeHomeBracketsReplay = typeof oneTimeLargeBrackets === 'boolean' ? oneTimeLargeBrackets : undefined;
  const memberPerkUnclamp = oneTimePestMemberPerkUnclampSignal(estData);
  signals.oneTimePestMemberPerkUnclampedReplay = typeof memberPerkUnclamp === 'boolean' ? memberPerkUnclamp : undefined;
  Object.assign(signals, savedYear1PrepayNoPercentSignal(estData), require('./pricing-engine/exclusion-pricing-v2').savedExclusionPricingV2ReplayObject(estData, opts));
  return signals;
}

function pickBooleanRuleStamps(source, keys) {
  const out = {};
  if (!source || typeof source !== 'object') return out;
  for (const key of keys) {
    if (typeof source[key] === 'boolean') out[key] = source[key];
  }
  return out;
}

module.exports = {
  pickBooleanRuleStamps,
  storedRequestsTermiteBait,
  rawEngineInputs,
  estimateLawnFloorArmed,
  savedLawnCostPlusSignal,
  lawnRowsShowFloorEnforcement,
  estimatePestFloorSignal,
  savedLawnMinimumAfterDiscountSignal,
  savedLegacyPricingRulesSignal,
  savedLegacyTwoStoryRoofSignal,
  savedLegacyRodentAudit1202Signal,
  savedRodentAudit1202CurrentServices,
  freezeRodentAudit1202Snapshot,
  attachRodentAudit1202Snapshot,
  savedLegacyWdoFlatSignal,
  savedLegacyOneTimePestBufferSignal,
  savedLegacyPestAboveTableSignal,
  savedLegacyWholeHomeSizingSignal,
  savedLegacyLawnOneLaneSignal,
  savedLegacyBahiaLawnPriceSignal,
  savedLegacySpecialty1126Signal,
  savedLegacyTermiteBaitPercentDiscountSignal,
  savedLegacyLawnMinRaiseListSignal,
  savedLegacyMosquitoWaterFlatSignal,
  savedLegacyMosquitoPlanPricesSignal,
  savedLegacySealSpotPriceSignal,
  savedLegacyBirdBoxPricesSignal,
  savedOneTimeMinimumSignals,
  quotedOneTimeMinimums,
  storedHasMosquito,
  quotedMosquitoRule,
  dropAddedServiceRules,
  quotedSealRule,
  savedLegacyBedBugSubcontractFloorSignal,
  savedLegacyBedBugPricesSignal,
  quotedBedBugRule,
  savedMemberFreeTier1WaspSignal,
  savedSpecialty1126CurrentServices,
  savedOneTimePestRuleLegacy,
  savedOneTimePestCurrentServices,
  savedYear1PrepayNoPercentSignal,
  pestLargeHomeBracketsSignal,
  pestPlanLargeHomeBracketsSignal,
  oneTimePestLargeHomeBracketsSignal,
  oneTimePestMemberPerkUnclampSignal,
  storedRequestsPest,
  storedRequestsOneTimePest,
  storedPestServices,
  freezeSnapshotRuleStamps,
  savedPalmReplaySignals,
  savedFloorReplaySignals,
};
