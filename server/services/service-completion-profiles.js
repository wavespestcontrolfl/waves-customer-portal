const { counterpartServiceName } = require('../config/service-name-aliases');
const db = require('../models/db');
const { savepointRead } = require('../utils/savepoint-read');
const logger = require('./logger');
const { isTypedFindingsType } = require('./service-report/activity-indicators');

// Project types that must NEVER route through the generic typed
// service-report (Specialty V1) completion flow, no matter what
// service_completion_profiles says. WDO completion is load-bearing legal
// machinery — licensee e-signature gate, signed FDACS-13645 PDF generation,
// archived filings, the combined report+invoice send — none of which V1
// completion performs. Profile rows are data: one bad WHERE clause in a
// future cutover migration could silently flip the mode and bypass every
// FDACS gate, so the exclusion is enforced in code at profile resolution
// (serializeProfile coerces the mode back) and at creation gating
// (appointmentManagedProjectTypes filters it out).
const V1_EXCLUDED_PROJECT_TYPES = new Set(['wdo_inspection']);
// Compliance project types stay in Projects (FDACS/signature/PDF gates) —
// never servable as companion sections either, or a bad profile row could
// route compliance work through a routine /complete. Superset of the
// V1 exclusions: pre-treat certificates never had a service_report profile
// to coerce, but the companion JSON path must still refuse them.
const COMPANION_EXCLUDED_TYPES = new Set([...V1_EXCLUDED_PROJECT_TYPES, 'pre_treatment_termite_certificate']);
// Types that stay CREATABLE as standalone documentation projects even though
// their routine appointment completions have fully cut over to the typed
// service-report flow. UNLIKE V1_EXCLUDED_PROJECT_TYPES this carries no
// completion-safety semantics: serializeProfile does NOT coerce these
// profiles — the exemption only keeps the Projects creation path (picker +
// create gate) open for inspection/documentation-heavy one-off jobs.
// EMPTY since 2026-07-13: the owner retired the flea + rodent_trapping
// ad-hoc lanes (directive superseding 2026-07-04) — with the termite family
// cut over (#2708), every fully-typed family now completes through the
// appointment flow only. The mechanism stays for a future exemption.
const PROJECT_CREATION_KEPT_TYPES = new Set([]);
// Retired-typed pointers (untype migrations, e.g. bed_bug in
// 20260731400000): clearing the profile pointer changes the completion
// FORM, it does not resurrect the retired Projects creation path. Without
// this code-enforced set, the pointer going NULL would drop the type from
// appointmentManagedProjectTypes and /admin/projects would re-expose the
// retired project form as a second, conflicting completion lane
// (codex P1 r1 on the bed-bug untype).
const UNTYPED_RETIRED_PROJECT_TYPES = new Set(['bed_bug']);
// Compliance project types — plus retired standalone one_time_pest_treatment
// (owner ruling 2026-12-20: remove standalone "New report" on /admin/projects;
// all reports start from a booked appointment) — create ONLY from their
// scheduled visit. Owner ruling 2026-07-13 locked WDO + pre-treat first;
// one_time_pest_treatment stayed unblocked only because two legacy placeholder
// keys (general_appointment, waveguard_initial_setup) still resolve
// project_required. Creation-side only — completion stays on the project flow,
// and existing rows remain readable/editable/sendable.
const PROJECT_CREATION_LINKED_ONLY_TYPES = new Set([
  'wdo_inspection',
  'pre_treatment_termite_certificate',
  'one_time_pest_treatment',
]);

const DEFAULT_SERVICE_REPORT_PROFILE = {
  serviceKey: null,
  serviceName: null,
  category: null,
  billingType: null,
  completionMode: 'service_report',
  projectType: null,
  createsServiceRecord: true,
  portalVisibility: 'customer_portal',
  portalAttachPolicy: 'active_portal_customer',
  followupPolicy: 'none',
  defaultFollowupDays: null,
  active: true,
  notes: 'Fallback profile: standard service-report completion.',
  projectBacked: false,
  specialProject: false,
  requiresProject: false,
  findingsType: null,
  deliveryMode: 'auto_send',
  companions: [],
};

const COMPANION_DELIVERY_MODES = new Set(['auto_send', 'internal_only']);

/**
 * Parse a profile row's companion_types JSONB into [{type, delivery}],
 * FAIL-SAFE (combined-service-completions.md): the column is admin-mutable
 * data and every bad entry must degrade toward "less customer exposure",
 * never toward an unvalidated section or an accidental customer send.
 *  - non-array / unparseable / garbage → []
 *  - entries whose type isn't a registered typed findings type → dropped
 *    (an unknown type has no schema, no validation, no snapshot builder)
 *  - entries duplicating the profile's own findingsType → dropped (the
 *    primary already owns that section)
 *  - duplicate companion types → first entry wins, later duplicates dropped.
 *    Two entries for one type would put two schemas for the same section on
 *    the completion form; the client submits both and /complete 409s every
 *    attempt (companion_duplicate_type), stranding the tech until the DB row
 *    is hand-fixed. A 'disabled' entry claims its type too, so a stale
 *    duplicate can't resurrect a section the admin turned off.
 *  - delivery 'disabled' → dropped (section fully off)
 *  - missing/invalid delivery → coerced to 'internal_only' (never
 *    accidentally customer-facing)
 */
function parseCompanionTypes(raw, ownFindingsType = null) {
  let entries = raw;
  if (typeof entries === 'string') {
    try { entries = JSON.parse(entries); } catch { return []; }
  }
  if (!Array.isArray(entries)) return [];
  const companions = [];
  const seenTypes = new Set();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const type = typeof entry.type === 'string' ? entry.type.trim() : '';
    if (!type || !isTypedFindingsType(type)) continue;
    if (COMPANION_EXCLUDED_TYPES.has(type)) continue;
    if (ownFindingsType && type === ownFindingsType) continue;
    if (seenTypes.has(type)) continue;
    seenTypes.add(type);
    if (entry.delivery === 'disabled') continue;
    companions.push({
      type,
      delivery: COMPANION_DELIVERY_MODES.has(entry.delivery) ? entry.delivery : 'internal_only',
    });
  }
  return companions;
}

function serializeProfile(row = null) {
  // Fresh companions array per call — the constant's [] must never become a
  // shared mutable reference across resolved profiles.
  if (!row) return { ...DEFAULT_SERVICE_REPORT_PROFILE, companions: [] };
  if (row.completion_mode === 'service_report' && V1_EXCLUDED_PROJECT_TYPES.has(row.project_type)) {
    logger.warn(
      `[completion-profiles] profile ${row.service_key || row.id} claims service_report completion for excluded project type "${row.project_type}" — coercing to special_project (compliance-gated flow)`,
    );
    // The row has been flagged bad — don't half-trust it. Keep only its
    // identity (service key/name/category/billing), the project-flow pointer,
    // and active state; every BEHAVIOR field resets FAIL-CLOSED. Portal
    // policy uses the excluded types' real special-project posture (the
    // seeded wdo_inspection profile is token_only + recurring_customer —
    // "keep out of routine service-report surfaces"), NOT the registry's
    // customer_portal defaults, which would be BROADER sharing than the
    // legitimate profile this guard is protecting.
    return {
      serviceKey: row.service_key || null,
      serviceName: row.service_name_snapshot || null,
      category: row.category || null,
      billingType: row.billing_type || null,
      completionMode: 'special_project',
      projectType: row.project_type,
      findingsType: null,
      createsServiceRecord: true,
      portalVisibility: 'token_only',
      portalAttachPolicy: 'recurring_customer',
      followupPolicy: 'none',
      defaultFollowupDays: null,
      active: row.active !== false,
      notes: row.notes || null,
      projectBacked: true,
      specialProject: true,
      requiresProject: true,
      deliveryMode: 'auto_send',
      // Fail-closed branch: a flagged-bad row gets NO companion sections —
      // they're behavior, and every behavior field here resets fail-closed.
      companions: [],
    };
  }
  const completionMode = row.completion_mode || 'service_report';
  const projectBacked = completionMode === 'project_required' || completionMode === 'special_project';
  const findingsType = completionMode === 'service_report' ? (row.project_type || null) : null;
  return {
    serviceKey: row.service_key || null,
    serviceName: row.service_name_snapshot || null,
    category: row.category || null,
    billingType: row.billing_type || null,
    completionMode,
    // projectType is the PROJECT-flow pointer — null for service_report
    // profiles so stale `if (profile.projectType)` client logic can never
    // route a typed completion back into the Projects flow. The same column
    // value is exposed as findingsType when the mode is service_report:
    // that's the typed-findings schema pointer for specialty completions.
    projectType: projectBacked ? (row.project_type || null) : null,
    findingsType,
    createsServiceRecord: row.creates_service_record !== false,
    portalVisibility: row.portal_visibility || 'customer_portal',
    portalAttachPolicy: row.portal_attach_policy || 'active_portal_customer',
    followupPolicy: row.followup_policy || 'none',
    defaultFollowupDays: row.default_followup_days == null ? null : Number(row.default_followup_days),
    active: row.active !== false,
    notes: row.notes || null,
    projectBacked,
    specialProject: completionMode === 'special_project',
    requiresProject: projectBacked,
    deliveryMode: row.delivery_mode || 'auto_send',
    // Companion typed sections (combined-service-completions.md) — typed
    // findings sections that ride this service's primary completion flow,
    // each with its own frozen-at-completion delivery posture.
    companions: parseCompanionTypes(row.companion_types, findingsType),
  };
}

async function tableAvailable(knex, { strict = false } = {}) {
  // try/catch, not just .catch(): if knex.schema itself is unavailable the
  // property access throws before a promise exists, and the rejection would
  // escape appointmentManagedProjectTypes' fail-open contract (500ing every
  // project create instead of degrading to "no types managed").
  // strict: persisted-state callers (the pre-visit brief hashes the
  // companion list) must SEE a transient failure — swallowed-to-false it
  // reads as "no companions" and overwrites cached guidance.
  try {
    return await savepointRead(knex, (k) => k.schema.hasTable('service_completion_profiles'));
  } catch (err) {
    if (strict) throw err;
    return false;
  }
}

function serviceNameCandidates(serviceType) {
  const raw = String(serviceType || '').trim();
  if (!raw) return [];

  const candidates = [raw];
  const suffixless = raw.replace(/\s+service$/i, '').trim();
  if (suffixless && suffixless.toLowerCase() !== raw.toLowerCase()) {
    candidates.push(suffixless);
  }
  // Visit-count program suffix: the German roach cleanout pricer labels
  // its line "German Roach Cleanout — 2 Visit Program" (the count is the
  // severity tier's visit total), so the catalog name it belongs to is
  // the part before the dash. Same normalization class as the trailing
  // " Service" strip above — narrow by design: it requires the literal
  // "N Visit Program" tail.
  const programless = raw.replace(/\s*[—–-]\s*\d+\s*visit\s*program\s*$/i, '').trim();
  if (programless && !candidates.some((c) => c.toLowerCase() === programless.toLowerCase())) {
    candidates.push(programless);
  }
  // Cadence-qualified labels ("Recurring Termite Foam Service (Quarterly)"
  // from priceRecurringFoam): when the base BEFORE the parenthetical is a
  // full "… Service" designator, the parenthetical is a cadence qualifier,
  // not identity — add the bare base as a candidate so it flows through the
  // whole pipeline (including the rename aliases below). Deliberately NOT
  // applied to non-Service bases: "German Roach Initial (3-Visit)"'s
  // qualifier IS identity (codex pre-push P1).
  const cadenceless = raw.replace(/\s*\([^()]*\)\s*$/, '').trim();
  if (/\bservice$/i.test(cadenceless)
    && !candidates.some((c) => c.toLowerCase() === cadenceless.toLowerCase())) {
    candidates.push(cadenceless);
  }

  const expanded = [];
  const seen = new Set();
  for (const candidate of candidates) {
    const key = candidate.toLowerCase();
    if (!seen.has(key)) {
      expanded.push(candidate);
      seen.add(key);
    }
    // Derived candidates go BACK through the strip too (codex #3484 r10
    // P1): "German Roach Cleanout Service — 2 Visit Program" derives
    // "German Roach Cleanout Service", whose stripped form is the rollback
    // catalog name — computing the strip on the raw label alone missed it.
    const candSuffixless = candidate.replace(/\s+service$/i, '').trim();
    if (candSuffixless && !seen.has(candSuffixless.toLowerCase())) {
      expanded.push(candSuffixless);
      seen.add(candSuffixless.toLowerCase());
    }
    // Mirror of the trailing-" Service" strip above, in the other direction:
    // the 2026-08-25 catalog renames suffixed every service name with
    // " Service", while engine lines and older booking labels still carry
    // the bare form ("Cockroach Treatment", "Bora-Care Wood Treatment").
    // Without the append candidate those labels stop resolving the renamed
    // rows — the strip alone only bridges label→catalog when the LABEL is
    // the longer form. Migration 20260808080000 already treats
    // `${name} Service` as a live alias in its rollback reference check.
    // The bare legacy spot-treatment label "Termite Foam" must NOT gain
    // the generic append — "Termite Foam Service" is the renamed DRILL row,
    // a different service/billing lane; it gets its own spot alias below
    // (codex #3485 r12 P1).
    const isLegacySpotFoam = /^termite\s+foam$/i.test(candidate);
    if (!/\bservice$/i.test(candidate) && !isLegacySpotFoam) {
      const suffixed = `${candidate} Service`;
      const suffixedKey = suffixed.toLowerCase();
      if (!seen.has(suffixedKey)) {
        expanded.push(suffixed);
        seen.add(suffixedKey);
      }
      // Names with a trailing qualifier keep it AFTER the designator —
      // "German Roach Initial (3-Visit)" was renamed to "German Roach
      // Initial Service (3-Visit)", the same shape migration 20260507000002
      // used (' Service' inserted before a trailing parenthetical), so the
      // bridge must produce that form too, not just the plain-append one.
      const parenMatch = /^(.*\S)\s+(\([^()]*\))$/.exec(candidate);
      if (parenMatch && !/\bservice$/i.test(parenMatch[1])) {
        const inserted = `${parenMatch[1]} Service ${parenMatch[2]}`;
        const insertedKey = inserted.toLowerCase();
        if (!seen.has(insertedKey)) {
          expanded.push(inserted);
          seen.add(insertedKey);
        }
      }
    }
    // Reverse of the paren-insert, for the migration's documented rollback:
    // after down() the catalog says "X (Y)" again while deployed code still
    // labels visits "X Service (Y)" — the trailing-" Service" strip can't
    // reach a mid-name designator (codex #3484 P1).
    const parenServiceMatch = /^(.*\S)\s+Service\s+(\([^()]*\))$/i.exec(candidate);
    if (parenServiceMatch) {
      const stripped = `${parenServiceMatch[1]} ${parenServiceMatch[2]}`;
      const strippedKey = stripped.toLowerCase();
      if (!seen.has(strippedKey)) {
        expanded.push(stripped);
        seen.add(strippedKey);
      }
    }
    // 2026-08-29 cadence-convention renames relocate the cadence word, so
    // neither the suffix nor the parenthetical bridges above can derive
    // them — the centralized alias map supplies the counterpart in both
    // directions (deployed state and the migration's documented down()).
    const counterpart = counterpartServiceName(candidate);
    if (counterpart && !seen.has(counterpart.toLowerCase())) {
      expanded.push(counterpart);
      seen.add(counterpart.toLowerCase());
    }
    if (/^pest\s+and\s+rodent\s+control$/i.test(candidate)) {
      const alias = 'Pest & Rodent Control';
      const aliasKey = alias.toLowerCase();
      if (!seen.has(aliasKey)) {
        expanded.push(alias);
        seen.add(aliasKey);
      }
    }
    // The 2026-08-25 foam renames are NOT suffix-only, so the append
    // candidate above can't bridge them. Reserved foam rows carry no
    // service_id by design (20260808070000), and a hold labeled with the
    // old form can commit after the rename migration relabels open visits
    // — these aliases keep every legacy foam label resolving forever.
    // BOTH directions: forward (legacy label → renamed catalog row) for the
    // deployed state, and reverse (renamed label → legacy catalog row) for
    // the migration's documented down() — deployed code keeps emitting the
    // new labels while the catalog is restored to the old names, and
    // reserved foam rows carry no service_id (codex #3484 P1).
    let foamAlias = null;
    if (/^recurring\s+foam\s+treatment(\s*\(.*\))?$/i.test(candidate)) {
      foamAlias = 'Recurring Termite Foam Service';
    } else if (/^drill[\s-]*(?:and[\s-]*)?foam\s+termite(\s+treatment)?$/i.test(candidate)) {
      foamAlias = 'Termite Foam Service';
    } else if (/^recurring\s+termite\s+foam\s+service$/i.test(candidate)) {
      foamAlias = 'Recurring Foam Treatment';
    } else if (/^termite\s+foam\s+service$/i.test(candidate)) {
      // Only the RENAMED drill label reverses to the old drill row — the
      // bare "Termite Foam" is the distinct spot-treatment engine label
      // (termite_foam → termite_spot_treatment) and must never land on the
      // drill lane (codex #3485 r12 P1).
      foamAlias = 'Drill-and-Foam Termite';
    } else if (isLegacySpotFoam) {
      foamAlias = 'Termite Spot Treatment Service';
    }
    if (foamAlias && !seen.has(foamAlias.toLowerCase())) {
      expanded.push(foamAlias);
      seen.add(foamAlias.toLowerCase());
    }
  }
  return expanded;
}

// Reload the identity evidence a caller's projection omitted (codex #3334 r4
// P1). Callers build their own `scheduled_services` projections all over the
// codebase (pest-recap, one-time-exclusion, trace-eligibility, the dispatch
// list views…), so making the safe path DEPEND on fields they may not have
// selected silently downgrades them to label-only matching — the recap path can
// even freeze a null key permanently. Migrating the three call sites named in
// review would fix those three and leave the next one broken; reloading here
// fixes every caller, present and future.
//
// `undefined` means NOT SELECTED. `null` means selected-and-empty, which is
// real evidence of absence and must NOT trigger a reload.
//
// Called ONLY on the slow path — after service_id and exact-name matching have
// both missed — so the hot path (dispatch list views resolving many visits)
// pays nothing.
async function reloadIdentityEvidence(scheduledService, knex, { strict = false } = {}) {
  const needsSnapshot = scheduledService.service_key_snapshot === undefined;
  const needsRecurring = scheduledService.is_recurring === undefined;
  if (!scheduledService.id || (!needsSnapshot && !needsRecurring)) {
    return { row: scheduledService, reloadFailed: false };
  }
  try {
    const reloaded = await savepointRead(knex, (k) => k('scheduled_services')
      .where({ id: scheduledService.id })
      .first('service_key_snapshot', 'is_recurring', 'recurring_pattern'));
    return { row: reloaded ? { ...scheduledService, ...reloaded } : scheduledService, reloadFailed: false };
  } catch (err) {
    // strict callers (pre-visit brief) hash the resolved companions —
    // a swallowed identity failure would resolve the DEFAULT profile
    // and persist an outage-shaped empty companion list.
    if (strict) throw err;
    return { row: scheduledService, reloadFailed: true };
  }
}

const SERVICE_IDENTITY_COLUMNS = ['service_key', 'name', 'category', 'billing_type'];

function trimText(value) {
  return String(value || '').trim();
}

async function lookupServiceById(serviceId, knex) {
  if (!serviceId) return null;
  const byId = await knex('services')
    .where({ id: serviceId })
    .first(...SERVICE_IDENTITY_COLUMNS);
  return byId || null;
}

async function lookupServiceBySnapshotKey(snapshotKey, knex) {
  if (!snapshotKey) return null;
  const bySnapshot = await knex('services')
    .where({ service_key: snapshotKey })
    .first(...SERVICE_IDENTITY_COLUMNS);
  return bySnapshot || null;
}

async function lookupServiceByExactName(serviceType, knex) {
  for (const candidate of serviceNameCandidates(serviceType)) {
    const exact = await knex('services')
      .whereRaw('lower(name) = lower(?)', [candidate])
      .first(...SERVICE_IDENTITY_COLUMNS);
    if (exact) return exact;
  }
  return null;
}

async function reloadAndLookupSnapshot(scheduledService, priorSnapshotKey, knex, { strict = false } = {}) {
  // SLOW PATH ONLY. service_id and the exact name have both missed, so this is
  // the ambiguous-abbreviation population — the one that loses its identity
  // without evidence. Reload what the caller's projection left out, then retry
  // the snapshot with it. Costs one query, and only for rows that would
  // otherwise fail closed.
  const { row, reloadFailed } = await reloadIdentityEvidence(scheduledService, knex, { strict });
  const reloadedSnapshotKey = trimText(row.service_key_snapshot);
  if (reloadedSnapshotKey && reloadedSnapshotKey !== priorSnapshotKey) {
    const bySnapshot = await lookupServiceBySnapshotKey(reloadedSnapshotKey, knex);
    if (bySnapshot) return { row, service: bySnapshot, reloadFailed };
  }
  return { row, service: null, reloadFailed };
}

async function fetchShortNameMatches(serviceType, knex, { strict = false } = {}) {
  // try/catch rather than `.catch()` ON THE BUILDER: a rejected query and a
  // builder that never returns a thenable are different failures, and only the
  // first has a `.catch`. Guarding with Array.isArray keeps a non-array result
  // on the fail-closed side instead of reading `.length` off whatever came back.
  try {
    // NO LIMIT (codex #3334 r3 P1): an unordered limit cannot prove it fetched
    // the whole collision set, so narrowing could leave exactly one row and
    // return it while another matching identity sat outside the window —
    // resolving an identity that was never actually unique. The predicate is an
    // equality match on one column of a ~100-row catalog, so the full set is
    // both cheap and the only correct basis for a uniqueness decision.
    const matches = await savepointRead(knex, (k) => k('services')
      .whereRaw('lower(short_name) = lower(?)', [serviceType])
      .select(...SERVICE_IDENTITY_COLUMNS));
    return Array.isArray(matches) ? { ok: true, matches } : { ok: false, matches: [] };
  } catch (err) {
    // strict callers must see the outage (see reloadIdentityEvidence) —
    // non-strict callers return ok:false so legacy fallbacks never run on DB errors.
    if (strict) throw err;
    return { ok: false, matches: [] };
  }
}

async function lookupServiceByShortName(serviceType, row, knex, { strict = false, reloadFailed = false } = {}) {
  // short_name is a DISPLAY abbreviation with no uniqueness constraint, and the
  // live catalog really does share it across services that behave differently:
  // "Lawn Care" is carried by FIVE active rows (lawn_care_quarterly / _recurring
  // / _6week / _monthly — all recurring — plus lawn_care_one_time), and
  // "Mosquito" by two (mosquito_monthly recurring + mosquito_one_time).
  //
  // An unordered `.first()` therefore picked NONDETERMINISTICALLY among them.
  // It happens to return a recurring row today only because of physical heap
  // order — which an ordinary admin edit in the Service Library rewrites. If
  // lawn_care_one_time ever surfaced first, every visit labelled "Lawn Care"
  // would resolve billing_type 'one_time' ⇒ typedOneTimeBilling TRUE ⇒
  // shouldAutoInvoiceCompletion mints a completion invoice for a RECURRING lawn
  // customer whose plan already covers the visit (and swaps the visit onto the
  // typed one_time_lawn_treatment form and token_only portal visibility).
  //
  // So an ambiguous abbreviation resolves NOTHING. The caller falls back to the
  // generic service-report profile, which is what an unmatched label already
  // does — never a coin flip between a recurring and a one-time identity, where
  // one side bills the customer. Same fail-closed rule the accept-path catalog
  // lookup uses for duplicate engine keys (#3328 r3).
  const lookup = await fetchShortNameMatches(serviceType, knex, { strict });
  if (!lookup.ok) return null;
  let shortNameMatches = lookup.matches;
  // One-directional narrowing (codex #3334 r2 P1). `is_recurring === true` is a
  // POSITIVE assertion the recurring seeder always writes (222/222 lawn visits
  // with a recurring_parent_id carry it), so it safely eliminates the one_time
  // candidate — which is the row that would auto-invoice a plan-covered
  // customer. The FALSE direction is deliberately NOT trusted: the column is
  // nullable with DEFAULT false, so `false` is indistinguishable from "never
  // set", and treating it as evidence of a one-time visit would re-open exactly
  // the auto-invoice hazard this change exists to close. Narrowing only ever
  // REMOVES candidates, so it can never invent an identity.
  if (shortNameMatches.length > 1 && row.is_recurring === true) {
    const recurringOnly = shortNameMatches.filter((r) => r.billing_type === 'recurring');
    if (recurringOnly.length) shortNameMatches = recurringOnly;
  }
  if (shortNameMatches.length === 1) {
    const accept = await shouldAcceptUniqueShortNameMatch(
      shortNameMatches[0], serviceType, row, knex, { strict, reloadFailed },
    );
    return accept ? shortNameMatches[0] : null;
  }
  if (shortNameMatches.length > 1) {
    logger.warn(`[completion-profiles] short name "${serviceType}" is shared by multiple catalog services — refusing to guess an identity (give the rows distinct short names)`);
    return null;
  }
  return resolveLegacyRecurringShortName(serviceType, row, knex, { strict });
}

async function lookupServiceForScheduledService(scheduledService = {}, knex = db, { strict = false } = {}) {
  if (!scheduledService) return null;
  const byId = await lookupServiceById(scheduledService.service_id, knex);
  if (byId) return byId;

  // DURABLE ROW EVIDENCE, ahead of any label matching (codex #3334 r2 P1).
  // `service_key_snapshot` names the exact catalog key the row was stamped
  // with, so it settles the identity outright — including the legitimate
  // `lawn_care_one_time` / `mosquito_one_time` visits whose LABEL is the
  // ambiguous abbreviation and which would otherwise fail closed below and
  // lose their one-time invoice and typed form. Present on ~38% of visits.
  const snapshotKey = trimText(scheduledService.service_key_snapshot);
  const bySnapshot = await lookupServiceBySnapshotKey(snapshotKey, knex);
  if (bySnapshot) return bySnapshot;

  const serviceType = trimText(scheduledService.service_type || scheduledService.serviceType);
  if (!serviceType) return null;

  const exact = await lookupServiceByExactName(serviceType, knex);
  if (exact) return exact;

  const { row, service: byReloaded, reloadFailed } = await reloadAndLookupSnapshot(
    scheduledService, snapshotKey, knex, { strict },
  );
  if (byReloaded) return byReloaded;

  return lookupServiceByShortName(serviceType, row, knex, { strict, reloadFailed });
}

// Legacy shared aliases must NEVER resolve to one_time billing via short_name
// alone (even when is_recurring is false/null, since false is the column default).
// Disambiguated one-time aliases refuse one_time only when is_recurring === true
// (unrelated compliance aliases like "WDO Inspect" keep existing resolution).
const LEGACY_RECURRING_SHORT_NAMES = {
  mosquito: 'mosquito_monthly',
};
const LEGACY_AMBIGUOUS_SHORT_NAMES = new Set(['lawn care', 'mosquito']);
const DISAMBIGUATED_ONE_TIME_SHORT_NAMES = new Set(['lawn one-time', 'mosquito one-time']);
const MONTHLY_MOSQUITO_PATTERNS = new Set(['', 'monthly', 'monthly_nth_weekday']);
const DISAMBIGUATED_RECURRING_PATTERNS = {
  mosquito_monthly: { labels: new Set(['mosquito', 'mosquito monthly']), patterns: MONTHLY_MOSQUITO_PATTERNS },
  lawn_care_monthly: { labels: new Set(['lawn monthly']), patterns: new Set(['', 'monthly', 'monthly_nth_weekday']) },
  lawn_care_6week: { labels: new Set(['lawn 6-wk']), patterns: new Set(['', 'every_6_weeks', 'custom']) },
  lawn_care_recurring: { labels: new Set(['lawn bi-monthly']), patterns: new Set(['', 'bimonthly', 'bi_monthly', 'every_2_months']) },
  lawn_care_quarterly: { labels: new Set(['lawn quarterly']), patterns: new Set(['', 'quarterly']) },
};

async function readRecurringPattern(row, knex, { strict = false } = {}) {
  if (row.recurring_pattern !== undefined) return { ok: true, pattern: row.recurring_pattern };
  if (!row.id) return { ok: true, pattern: null };
  try {
    const found = await savepointRead(knex, (k) => k('scheduled_services')
      .where({ id: row.id })
      .first('recurring_pattern'));
    return { ok: true, pattern: found ? found.recurring_pattern : null };
  } catch (err) {
    if (strict) throw err;
    return { ok: false, pattern: null };
  }
}

async function matchesAllowedRecurringPattern(row, allowedPatterns, knex, { strict = false } = {}) {
  const loaded = await readRecurringPattern(row, knex, { strict });
  if (!loaded.ok) return false;
  return allowedPatterns.has(trimText(loaded.pattern).toLowerCase());
}

async function shouldAcceptUniqueShortNameMatch(
  match, serviceType, row, knex, { strict = false, reloadFailed = false } = {},
) {
  const normalizedLabel = trimText(serviceType).toLowerCase();
  if (match.billing_type === 'one_time' && LEGACY_AMBIGUOUS_SHORT_NAMES.has(normalizedLabel)) {
    logger.warn(`[completion-profiles] refusing one_time short_name match on legacy shared alias "${serviceType}" without durable identity evidence`);
    return false;
  }
  if (match.billing_type === 'one_time' && DISAMBIGUATED_ONE_TIME_SHORT_NAMES.has(normalizedLabel)) {
    const recurrenceUnverified = reloadFailed || (row.is_recurring === undefined && Boolean(row.id));
    if (row.is_recurring === true || recurrenceUnverified) {
      logger.warn(`[completion-profiles] refusing one_time short name "${serviceType}" without verified non-recurring evidence`);
      return false;
    }
  }
  const cadenceRule = DISAMBIGUATED_RECURRING_PATTERNS[match.service_key];
  if (cadenceRule && cadenceRule.labels.has(normalizedLabel)) {
    return matchesAllowedRecurringPattern(row, cadenceRule.patterns, knex, { strict });
  }
  return true;
}

async function resolveLegacyRecurringShortName(serviceType, row, knex, { strict = false } = {}) {
  if (row?.is_recurring !== true) return null;
  const legacyKey = LEGACY_RECURRING_SHORT_NAMES[trimText(serviceType).toLowerCase()];
  if (!legacyKey) return null;
  if (!(await matchesAllowedRecurringPattern(row, MONTHLY_MOSQUITO_PATTERNS, knex, { strict }))) return null;
  try {
    const found = await savepointRead(knex, (k) => k('services')
      .where({ service_key: legacyKey })
      .first(...SERVICE_IDENTITY_COLUMNS));
    return found && found.billing_type === 'recurring' ? found : null;
  } catch (err) {
    if (strict) throw err;
    return null;
  }
}

async function profileByServiceKey(serviceKey, knex = db, { strict = false } = {}) {
  if (!serviceKey || !(await tableAvailable(knex, { strict }))) return null;
  return knex('service_completion_profiles')
    .where({ service_key: serviceKey, active: true })
    .first();
}

async function resolveCompletionProfileForScheduledService(scheduledService = {}, knex = db, { strict = false } = {}) {
  const service = await lookupServiceForScheduledService(scheduledService, knex, { strict });
  const profile = service?.service_key
    ? await profileByServiceKey(service.service_key, knex, { strict })
    : null;
  return profileOrDefault(profile, service, scheduledService);
}

/**
 * `resolveOne` (resolveCompletionProfileForScheduledService) for a whole list, in two lookups: `rows` => (row) => Promise<profile>.
 * A row with no service_id, or whose service is not in the catalog, goes to `resolveOne`, and so does every row if the
 * list could not be read.
 */
async function completionProfileReader(rows, resolveOne, knex = db) {
  const ids = [...new Set(rows.map((row) => row.service_id).filter(Boolean))];
  const ofList = (...columns) => knex('services').whereIn('id', ids).select(columns);
  let read = [[], []];
  try {
    if (ids.length) {
      read = await Promise.all([
        ofList('id', ...SERVICE_IDENTITY_COLUMNS),
        knex('service_completion_profiles').whereIn('service_key', ofList('service_key')).where({ active: true }),
      ]);
    }
  } catch { /* each visit by itself */ }
  const serviceById = new Map(read[0].map((service) => [String(service.id), service]));
  const profileByKey = new Map(read[1].map((profile) => [profile.service_key, profile]));
  return async (row) => {
    const service = serviceById.get(String(row.service_id));
    return service ? profileOrDefault(profileByKey.get(service.service_key), service, row) : resolveOne(row);
  };
}

function profileOrDefault(profile, service, scheduledService) {
  if (profile) return serializeProfile(profile);

  return {
    ...DEFAULT_SERVICE_REPORT_PROFILE,
    // Marks the fallback so strict readers can tell "no profile row" from a
    // real untyped profile (closeout-status follow-up derivation).
    synthesized: true,
    companions: [],
    serviceKey: service?.service_key || null,
    serviceName: service?.name || scheduledService.service_type || scheduledService.serviceType || null,
    category: service?.category || null,
    billingType: service?.billing_type || null,
  };
}

async function resolveCompletionProfileForServiceId(serviceId, knex = db) {
  // MUST carry the identity evidence the resolver reads (codex #3334 r3 P1):
  // an explicit projection that omits service_key_snapshot / is_recurring
  // silently downgrades every caller of this wrapper back to label-only
  // matching, so a service_id-null row with an ambiguous label loses the typed
  // completion + billing identity this change exists to preserve.
  const scheduledService = await knex('scheduled_services')
    .where({ id: serviceId })
    .first('id', 'service_id', 'service_type', 'service_key_snapshot', 'is_recurring');
  if (!scheduledService) return null;
  return resolveCompletionProfileForScheduledService(scheduledService, knex);
}

/**
 * Project types that are "appointment-managed": at least one ACTIVE profile
 * routes them through the typed service-report completion flow
 * (completion_mode='service_report' with a project_type pointer) AND no
 * active project_required profile still points at the type — i.e. the type
 * has FULLY cut over. While any key of the type remains project_required
 * (Phase 1's excluded keys, the Phase-1b single-key shadow), ad hoc /
 * unlinked project creation must stay available for those keys; LINKED
 * creation is independently guarded by the linked service's own profile in
 * POST /admin/projects, which is where the dual-entry risk actually lives.
 * Keyed to live cutover state — NOT registry metadata.
 */
async function appointmentManagedProjectTypes(knex = db) {
  if (!(await tableAvailable(knex))) return new Set();
  try {
    const stillBacked = await knex('service_completion_profiles')
      .whereIn('completion_mode', ['project_required', 'special_project'])
      .where({ active: true })
      .whereNotNull('project_type')
      .distinct(['project_type', 'completion_mode']);
    // Original partially-cutover semantics stay keyed to project_required
    // (rows without a completion_mode in test doubles default there too).
    const backed = new Set(stillBacked
      .filter((row) => (row.completion_mode || 'project_required') === 'project_required')
      .map((row) => row.project_type)
      .filter(Boolean));
    // The RETIREMENT override is wider: ANY active project-backed mode
    // (project_required OR special_project — serializeProfile treats both
    // as project-backed) outranks the code retirement (codex P2 r11).
    const retirementOverridden = new Set(stillBacked.map((row) => row.project_type).filter(Boolean));
    const rows = await knex('service_completion_profiles')
      .where({ completion_mode: 'service_report', active: true })
      .whereNotNull('project_type')
      .distinct('project_type');
    return new Set([
      ...rows
        .map((row) => row.project_type)
        .filter(Boolean)
        // Partially-cutover types (some keys still project_required) stay
        // creatable — see docblock.
        .filter((type) => !backed.has(type))
        // Code-enforced V1 exclusions (see V1_EXCLUDED_PROJECT_TYPES) — a
        // flipped profile row must not retire the Projects creation path for
        // a type whose completion the V1 flow cannot legally perform.
        .filter((type) => !V1_EXCLUDED_PROJECT_TYPES.has(type))
        // Owner-kept documentation types (see PROJECT_CREATION_KEPT_TYPES) —
        // creatable as standalone projects; completion routing untouched.
        .filter((type) => !PROJECT_CREATION_KEPT_TYPES.has(type)),
      // Untyped-retired types stay appointment-managed by code — their
      // pointer is NULL so the query above can no longer see them. But an
      // ACTIVE project-backed profile (project_required OR special_project)
      // outranks the retirement (the migration loud-skips drifted rows, and
      // the surviving profile still requires the Projects lane — codex P2
      // r7 + r11).
      ...[...UNTYPED_RETIRED_PROJECT_TYPES].filter((type) => !retirementOverridden.has(type)),
    ]);
  } catch {
    return new Set();
  }
}

/**
 * Decide the customer-facing delivery posture for a completion, BEFORE the
 * service report token is minted.
 *
 *  - Typed specialty completions (findingsType set) keep their existing
 *    behavior: the profile's delivery_mode (auto_send | internal_only |
 *    disabled) drives delivery, with a global kill env.
 *  - Non-typed completions normally auto_send the routine Service Report.
 *    EXCEPT internal-only consultations (completion_mode 'internal_only',
 *    e.g. the Waves Assessment): an advisory walkthrough, not a treatment —
 *    there is no customer-facing report. We force delivery to 'disabled'
 *    (so no public report token is minted) and suppress customer comms (no
 *    completion SMS/email, no review request). The service_records audit row
 *    is still written by the completion path.
 *
 * Pure function (env read at the call site) so the gate is unit-testable.
 */
function resolveCompletionDeliveryPosture({
  typedFindingsType = null,
  completionMode = null,
  profileDeliveryMode = null,
  specialtyDeliveryDisabled = false,
  profileCategory = null,
} = {}) {
  const isInternalOnly = !typedFindingsType && completionMode === 'internal_only';
  let typedDeliveryMode;
  if (typedFindingsType) {
    typedDeliveryMode = specialtyDeliveryDisabled ? 'disabled' : (profileDeliveryMode || 'auto_send');
  } else {
    // Untyped lanes default to auto_send, but ops kill switches SURVIVE an
    // untype (bed_bug, 20260731400000): an explicitly suppressing profile
    // delivery_mode, and the specialty-wide env kill for specialty-category
    // profiles, must not be bypassed by clearing the typed pointer —
    // otherwise the next completion mints a public report and sends
    // customer comms against an active switch (codex P1 r3).
    // internal_only is preserved as its OWN posture, not collapsed to
    // disabled: internal_only still mints the staff-reviewable shadow
    // report token while suppressing customer delivery; disabled mints
    // nothing (codex P2 r5).
    const profileMode = String(profileDeliveryMode || '');
    const suppressedBySpecialtyKill = specialtyDeliveryDisabled && String(profileCategory || '') === 'specialty';
    if (isInternalOnly || suppressedBySpecialtyKill || profileMode === 'disabled') {
      typedDeliveryMode = 'disabled';
    } else if (profileMode === 'internal_only') {
      typedDeliveryMode = 'internal_only';
    } else {
      typedDeliveryMode = 'auto_send';
    }
  }
  // Equivalent to the previous expression for every typed input and every
  // pre-existing untyped input (untyped mode was auto_send unless
  // isInternalOnly); the suppressing untyped modes above now suppress too.
  const suppressCustomerComms = isInternalOnly || typedDeliveryMode !== 'auto_send';
  return { typedDeliveryMode, suppressCustomerComms, isInternalOnly };
}

module.exports = {
  resolveCompletionProfileForScheduledService,
  completionProfileReader,
  // Rename-bridge candidate expansion (append/strip " Service", paren
  // insert/strip, foam legacy aliases) — the ONE place label→catalog
  // bridging lives; call-booking resolution reuses it (codex #3484 P1).
  serviceNameCandidates,
  resolveCompletionProfileForServiceId,
  serializeProfile,
  resolveCompletionDeliveryPosture,
  appointmentManagedProjectTypes,
  DEFAULT_SERVICE_REPORT_PROFILE,
  V1_EXCLUDED_PROJECT_TYPES,
  PROJECT_CREATION_KEPT_TYPES,
  PROJECT_CREATION_LINKED_ONLY_TYPES,
};
