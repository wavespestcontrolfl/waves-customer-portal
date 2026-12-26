/**
 * Technician capabilities — the per-category "may this tech take this kind of
 * work" ledger auto-dispatch reads (Field Team Program, Phase 0 item 4).
 *
 * Storage: technician_capabilities (tech × service_category, unique). The
 * editor speaks in three STATES, which map onto the two columns auto-dispatch
 * already understands:
 *
 *   qualified        → capability_level 'qualified',       active true   (score 1.0)
 *   review_required  → capability_level 'review_required', active true   (score 0.65)
 *   off              → active false                                      (hard drop)
 *
 * A category with no row reads as 'unset' (auto-dispatch scores it 0.5 and
 * never drops it). New hires are seeded at review_required on every category
 * — owner ruling 2026-09-05: every hire may treat every service, and a
 * category becomes Qualified only when someone marks it so. verified_by /
 * verified_at record who made that call.
 *
 * Two CLEARANCES sit beside the categories (owner 2026-12-25): 'wdo' and
 * 'arborjet' (service-category.js clearanceFor). They are 'qualified' or 'off',
 * nothing between, and a new hire starts at 'qualified' (owner 2026-12-26). A visit that needs one is
 * checked for its category AND its clearance (capabilitiesForServices).
 */
const {
  CAPABILITY_CATEGORIES, CLEARANCE_CATEGORIES, clearanceFor, lineForCatalogRow, classifyServiceCategory,
} = require('./auto-dispatch/service-category');
const featureGates = require('../config/feature-gates');
const logger = require('./logger');

// GATE_TECH_JOB_TYPE_CHECKS, looked up on the module at call time: this file is
// loaded under many partial feature-gates mocks, and a missing reader must read as off.
const jobTypeChecksLive = () => typeof featureGates.techJobTypeChecksLive === 'function' && featureGates.techJobTypeChecksLive();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CAPABILITY_LEVELS = ['qualified', 'review_required'];
const CAPABILITY_STATES = ['qualified', 'review_required', 'off'];
const NEW_HIRE_LEVEL = 'review_required';
// Every service_category the editor lists and a new hire is seeded with.
const EDITOR_CATEGORIES = [...CAPABILITY_CATEGORIES, ...CLEARANCE_CATEGORIES];
const STATES_BY_CATEGORY = Object.fromEntries([
  ...CAPABILITY_CATEGORIES.map((category) => [category, CAPABILITY_STATES]),
  ...CLEARANCE_CATEGORIES.map((category) => [category, ['qualified', 'off']]),
]);
const MAX_NOTES_LENGTH = 500;
const PEST_ONLY_OFF_CATEGORIES = Object.freeze(['lawn', 'exclusion']);
const PEST_TITLE_RE = /\bpest\b/i;
const OWNER_LINE_TITLE_RE = /\b(lawn|turf|tree|shrub|exclusion|sealing)\b/i;

/**
 * Default capability categories to seed `off` for a new hire based on job title.
 * Owner 2026-11-22 service-line split: a pest-only technician starts with lawn/T&S
 * and rodent exclusion switched off so auto-dispatch never assigns owner-only lines.
 * Blank or multi-line titles keep every category active (review_required).
 */
function defaultOffCategoriesForJobTitle(jobTitle) {
  const title = typeof jobTitle === 'string' ? jobTitle.trim() : '';
  if (!title) return [];
  if (PEST_TITLE_RE.test(title) && !OWNER_LINE_TITLE_RE.test(title)) {
    return [...PEST_ONLY_OFF_CATEGORIES];
  }
  return [];
}

const CATEGORY_LABELS = {
  general: 'General pest',
  mosquito: 'Mosquito',
  lawn: 'Lawn, tree & shrub',
  rodent: 'Rodent trapping & bait',
  exclusion: 'Rodent exclusion & inspection',
  termite: 'Termite',
  wdo: 'WDO inspection',
  arborjet: 'Arborjet injection',
};

function stateOf(row) {
  if (!row) return 'unset';
  if (row.active === false) return 'off';
  return row.capability_level === 'qualified' ? 'qualified' : 'review_required';
}

/**
 * Validate a PUT body's `capabilities` array. Returns { error } or { entries }
 * where entries are normalized { service_category, state, notes, expected_updated_at }:
 *   - notes: undefined when omitted (the stored note is preserved); null when
 *     the caller sends null or '' (an explicit clear); else the trimmed text.
 *   - expected_updated_at: undefined when omitted (no concurrency check); null
 *     = "I saw no row"; an ISO timestamp = the row's updated_at the caller
 *     edited from. A mismatch at write time is a stale save (409).
 */
function normalizeCapabilityEntries(input) {
  if (!Array.isArray(input) || !input.length) {
    return { error: 'capabilities must be a non-empty array' };
  }
  const seen = new Set();
  const entries = [];
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') return { error: 'Each capability must be an object' };
    const category = raw.service_category;
    if (!EDITOR_CATEGORIES.includes(category)) {
      return { error: `service_category must be one of ${EDITOR_CATEGORIES.join(', ')}` };
    }
    if (seen.has(category)) return { error: `service_category '${category}' appears more than once` };
    seen.add(category);
    if (!STATES_BY_CATEGORY[category].includes(raw.state)) {
      return { error: `state must be one of ${STATES_BY_CATEGORY[category].join(', ')}` };
    }
    let notes;
    if (raw.notes === null) {
      notes = null;
    } else if (raw.notes !== undefined) {
      if (typeof raw.notes !== 'string') return { error: 'notes must be a string' };
      notes = raw.notes.trim() || null;
      if (notes && notes.length > MAX_NOTES_LENGTH) {
        return { error: `notes must be ${MAX_NOTES_LENGTH} characters or fewer` };
      }
    }
    let expectedUpdatedAt;
    if (raw.expected_updated_at === null) {
      expectedUpdatedAt = null;
    } else if (raw.expected_updated_at !== undefined) {
      const ts = new Date(raw.expected_updated_at);
      if (typeof raw.expected_updated_at !== 'string' || Number.isNaN(ts.getTime())) {
        return { error: 'expected_updated_at must be an ISO timestamp or null' };
      }
      expectedUpdatedAt = ts.toISOString();
    }
    entries.push({ service_category: category, state: raw.state, notes, expected_updated_at: expectedUpdatedAt });
  }
  return { entries };
}

function staleError(category) {
  return Object.assign(
    new Error(`The ${CATEGORY_LABELS[category] || category} capability changed since you opened it — reload and try again`),
    { statusCode: 409, code: 'CAPABILITY_STALE', service_category: category, isOperational: true },
  );
}

/** Every category for one tech, missing rows reported as state 'unset'. */
async function listCapabilities(conn, technicianId) {
  const rows = await conn('technician_capabilities as tc')
    .leftJoin('technicians as v', 'tc.verified_by', 'v.id')
    .where('tc.technician_id', technicianId)
    .select(
      'tc.service_category', 'tc.capability_level', 'tc.active', 'tc.source', 'tc.notes',
      'tc.verified_by', 'tc.verified_at', 'tc.updated_at', 'v.name as verified_by_name',
    );
  const byCategory = new Map(rows.map((r) => [r.service_category, r]));
  return EDITOR_CATEGORIES.map((category) => {
    const row = byCategory.get(category) || null;
    return {
      service_category: category,
      clearance: CLEARANCE_CATEGORIES.includes(category),
      label: CATEGORY_LABELS[category],
      state: stateOf(row),
      notes: row ? row.notes : null,
      source: row ? row.source : null,
      verified_by: row ? row.verified_by : null,
      verified_by_name: row ? row.verified_by_name : null,
      verified_at: row ? row.verified_at : null,
      updated_at: row ? row.updated_at : null,
    };
  });
}

/**
 * Per-tech counts for the roster: { qualified, review_required, off, unset }.
 * One query for every tech; techs with no rows are all 'unset'.
 */
async function summarizeCapabilities(conn, technicianIds) {
  const ids = (technicianIds || []).filter(Boolean);
  const empty = () => ({ qualified: 0, review_required: 0, off: 0, unset: CAPABILITY_CATEGORIES.length });
  const summaries = new Map(ids.map((id) => [id, empty()]));
  if (!ids.length) return summaries;
  const rows = await conn('technician_capabilities')
    .whereIn('technician_id', ids)
    .whereIn('service_category', CAPABILITY_CATEGORIES)
    .select('technician_id', 'service_category', 'capability_level', 'active');
  for (const r of rows) {
    const s = summaries.get(r.technician_id);
    if (!s) continue;
    s[stateOf(r)] += 1;
    s.unset -= 1;
  }
  return summaries;
}

/**
 * Seed every category for a newly created technician at the new-hire
 * level. Runs on the creator's transaction; existing rows are left alone.
 * Categories in `offCategories` (or derived from `jobTitle` for pest-only hires)
 * are seeded with `active: false` (`off`) so auto-dispatch skips them until
 * explicitly enabled. Both clearances start `qualified`, shown as Cleared.
 */
async function seedNewHireCapabilities(conn, technicianId, { offCategories = null, jobTitle = null } = {}) {
  const resolvedOff = Array.isArray(offCategories) ? offCategories : defaultOffCategoriesForJobTitle(jobTitle);
  const offSet = new Set(resolvedOff);
  const rows = EDITOR_CATEGORIES.map((category) => ({
    technician_id: technicianId,
    service_category: category,
    capability_level: CLEARANCE_CATEGORIES.includes(category) ? 'qualified' : NEW_HIRE_LEVEL,
    source: 'system_default',
    active: !offSet.has(category),
    notes: null,
    updated_at: conn.fn.now(),
  }));
  await conn('technician_capabilities')
    .insert(rows)
    .onConflict(['technician_id', 'service_category'])
    .ignore();
}

/**
 * Upsert the given entries for one tech, stamping who verified them. `off`
 * keeps the row's level (so turning a category back on restores it) and only
 * flips `active`; a brand-new `off` row lands at the new-hire level. An
 * omitted note is preserved; an entry carrying expected_updated_at is checked
 * against the current row first and refused as CAPABILITY_STALE on a mismatch
 * (the caller holds the technician row FOR UPDATE, so the check and the write
 * are one serialized unit).
 */
async function writeCapabilities(conn, technicianId, entries, actorId) {
  const now = conn.fn.now();
  for (const entry of entries) {
    if (entry.expected_updated_at !== undefined) {
      const current = await conn('technician_capabilities')
        .where({ technician_id: technicianId, service_category: entry.service_category })
        .first('updated_at');
      const currentTs = current && current.updated_at ? new Date(current.updated_at).toISOString() : null;
      if (currentTs !== entry.expected_updated_at) throw staleError(entry.service_category);
    }
    const row = {
      technician_id: technicianId,
      service_category: entry.service_category,
      source: 'admin',
      active: entry.state !== 'off',
      verified_by: actorId || null,
      verified_at: now,
      updated_at: now,
    };
    const mergeColumns = ['source', 'active', 'verified_by', 'verified_at', 'updated_at'];
    if (entry.notes !== undefined) {
      row.notes = entry.notes;
      mergeColumns.push('notes');
    } else {
      row.notes = null; // only used when the row is new
    }
    if (entry.state !== 'off') {
      row.capability_level = entry.state;
      mergeColumns.push('capability_level');
    } else {
      row.capability_level = NEW_HIRE_LEVEL;
    }
    await conn('technician_capabilities')
      .insert(row)
      .onConflict(['technician_id', 'service_category'])
      .merge(mergeColumns);
  }
}


const typeOf = (row) => (typeof row === 'string'
  ? row
  : (row?.service_type || row?.serviceType || row?.service_name || row?.serviceName || row?.name || ''));
const keyOf = (row) => String(row?.service_key || row?.serviceKey || row?.service_key_snapshot || '').trim() || null;

/**
 * The technician_capabilities categories each row needs, in order: [category], or
 * [category, clearance] for WDO and Arborjet work (service-category.js clearanceFor).
 * A row carries `service_type` (the visit name) and, where the caller has them,
 * `service_id` and `service_key` (or `service_key_snapshot`).
 *   GATE_TECH_JOB_TYPE_CHECKS off: the NAME only (classifyServiceCategory), and the
 *   clearance by key or name.
 *   On: the service library first (service_id, else the service key, to the
 *   catalog row, read by the rule the service-line map uses: lineForCatalogRow), so
 *   "Palm Tree Nutritional Treatment" and "Top Dress" read lawn and the exclusion
 *   services read exclusion; the name only when the catalog row names no category.
 *   An unreadable catalog falls to the name.
 */
async function capabilitiesForServices(conn, rows) {
  const catalogRows = await catalogRowsFor(conn, rows);
  return rows.map((row, i) => {
    const catalog = catalogRows[i];
    const clearance = clearanceFor({ catalog, serviceKey: keyOf(row), serviceType: typeOf(row) });
    return [lineForCatalogRow(catalog) || classifyServiceCategory(typeOf(row)), ...(clearance ? [clearance] : [])];
  });
}

/** The service-library row of each row, or null: gate off, no id or key, not found, unreadable. */
async function catalogRowsFor(conn, rows) {
  const none = rows.map(() => null);
  if (!jobTypeChecksLive()) return none;
  const idOf = (row) => {
    const id = row?.service_id || row?.serviceId;
    return typeof id === 'string' && UUID_RE.test(id) ? id : null;
  };
  const ids = [...new Set(rows.map(idOf).filter(Boolean))];
  const keys = [...new Set(rows.map(keyOf).filter(Boolean))];
  if (!ids.length && !keys.length) return none;
  let catalog;
  try {
    // On a transaction the read rides a savepoint, so a failed read can never
    // abort the caller's transaction.
    const read = (c) => c('services')
      .where((q) => {
        if (ids.length) q.whereIn('id', ids);
        if (keys.length) q.orWhereIn('service_key', keys);
      })
      .select('id', 'service_key', 'category', 'name');
    catalog = conn.isTransaction && typeof conn.transaction === 'function'
      ? await conn.transaction((sp) => read(sp))
      : await read(conn);
  } catch (err) {
    logger.warn(`[technician-capabilities] catalog category lookup failed: ${err.message}`);
    return none;
  }
  const byId = new Map(catalog.map((c) => [c.id, c]));
  const byKey = new Map(catalog.map((c) => [c.service_key, c]));
  return rows.map((row) => byId.get(idOf(row)) || byKey.get(keyOf(row)) || null);
}

async function assertCapabilitiesActive(trx, technicianId, rows, refuse) {
  if (!technicianId) return;
  const needed = await capabilitiesForServices(trx, rows);
  const categories = [...new Set(needed.flat())];
  if (!categories.length) return;
  // Serialize with the Team tab's editor, which writes capabilities under
  // FOR UPDATE on the technician row: a share lock here holds until this move
  // commits, so an Off cannot land between the read below and the commit (the
  // same technician-row lock assertAssignableTechnician takes).
  await trx('technicians').where({ id: technicianId }).forShare().first('id');
  const caps = await inactiveForCategories(trx, [technicianId], categories);
  const deactivated = new Set(caps.map((c) => c.service_category));
  const hitIndex = needed.findIndex((list) => list.some((category) => deactivated.has(category)));
  if (hitIndex >= 0) {
    const hit = needed[hitIndex].find((category) => deactivated.has(category));
    throw refuse(rows[hitIndex].id, `cannot be assigned to a technician deactivated for ${hit}`);
  }
}


// The offer filter and transactional save fence read the same category rules.
async function inactiveCapabilitiesForServices(conn, technicianIds, rows) {
  const categories = [...new Set((await capabilitiesForServices(conn, rows)).flat())];
  return inactiveForCategories(conn, technicianIds, categories);
}

async function inactiveForCategories(conn, technicianIds, categories) {
  const capabilities = await conn('technician_capabilities')
    .whereIn('technician_id', technicianIds).whereIn('service_category', categories)
    .select('technician_id', 'service_category', 'active');
  return capabilities.filter((row) => row.active === false);
}

module.exports = {
  assertCapabilitiesActive,
  capabilitiesForServices,
  inactiveCapabilitiesForServices,
  CAPABILITY_CATEGORIES,
  EDITOR_CATEGORIES,
  CAPABILITY_LEVELS,
  CAPABILITY_STATES,
  CATEGORY_LABELS,
  NEW_HIRE_LEVEL,
  MAX_NOTES_LENGTH,
  PEST_ONLY_OFF_CATEGORIES,
  defaultOffCategoriesForJobTitle,
  stateOf,
  normalizeCapabilityEntries,
  listCapabilities,
  summarizeCapabilities,
  seedNewHireCapabilities,
  writeCapabilities,
};
