/**
 * Step-1 backfills (plan v2 §3.4, §4). Both are pure functions of the database
 * they are handed (knex or trx) and re-runnable to a fixed point:
 *
 *  backfillLegacyAttempts(q) — copy every `seo_signup_attempts` row that has no
 *    twin in `seo_link_attempts` (keyed by legacy_attempt_id, partial UNIQUE).
 *    Runs in the migration, once at boot, and at the start of every signup-runner
 *    run(): a legacy row written by an OLD pod during the rolling deploy (after
 *    the migration, before the new writer is live) is picked up by the next
 *    catch-up, never lost. There is no dual-write.
 *
 *  backfillLegacyBoard(q) — every `seo_link_prospects` row gets a registry
 *    domain (grouped by canonical host; first-touch source = the earliest legacy
 *    row's mapped source), its own historical touch (identity `prospect:<id>`,
 *    seen_at = the row's created_at, never now()), and an acquisition path
 *    mapped from its lane; then domain_id / path_id are linked. A linked row
 *    whose recomputed path_key no longer matches its path (link_type / target_url
 *    edited on the board) is RELINKED to the matching active path.
 *
 * Neither inserts a board row, sends anything, or spends anything.
 */

const {
  mapLegacySource, acquisitionPathFromLegacyRow, attemptFromLegacyRow, ensureDomain, touchKey,
} = require('./link-registry');
const { canonicalProspectDomain } = require('./prospect-domain-lock');

const ATTEMPT_BATCH = 500;

async function backfillLegacyAttempts(q, { log = null } = {}) {
  if (!(await q.schema.hasTable('seo_signup_attempts'))) return { copied: 0, scanned: 0 };
  let copied = 0;
  let scanned = 0;
  for (;;) {
    // Legacy rows with no twin yet. LEFT JOIN on the partial-unique key; the
    // insert below ignores conflicts so a concurrent catch-up is harmless.
    const rows = await q('seo_signup_attempts as a')
      .leftJoin('seo_link_attempts as la', 'la.legacy_attempt_id', 'a.id')
      .leftJoin('seo_link_prospects as p', 'p.id', 'a.prospect_id')
      .whereNull('la.id')
      .orderBy('a.created_at', 'asc').orderBy('a.id', 'asc')
      .limit(ATTEMPT_BATCH)
      .select('a.*', 'p.path_id as prospect_path_id');
    if (!rows.length) break;
    scanned += rows.length;
    const payload = rows.map((a) => attemptFromLegacyRow(a, { pathId: a.prospect_path_id }));
    const inserted = await q('seo_link_attempts').insert(payload)
      .onConflict(q.raw('(legacy_attempt_id) WHERE legacy_attempt_id IS NOT NULL')).ignore()
      .returning(['id']);
    copied += inserted ? inserted.length : 0;
    if (rows.length < ATTEMPT_BATCH) break;
  }
  if (log && (copied || scanned)) log(`[link-registry] legacy attempts catch-up: scanned=${scanned} copied=${copied}`);
  return { copied, scanned };
}

async function findActivePath(q, domainId, key) {
  return q('seo_link_acquisition_paths').where({ domain_id: domainId, path_key: key }).whereNull('superseded_by').first('id');
}

// Every site and touch already in the registry, in two reads. The catch-up runs after each release and every 6 hours over
// the whole board: saving each known site and touch again took about 15,000 statements a run to change nothing.
async function registeredTouches(q) {
  const ids = new Map();
  const done = new Set();
  for (const d of await q('seo_link_domains').select('id', 'domain', 'discovery_priority')) {
    ids.set(d.domain, { id: d.id, ownerSeed: d.discovery_priority === 'owner_seed' });
  }
  for (const s of await q('seo_link_domain_sources').select('domain_id', 'touch_key')) done.add(`${s.domain_id} ${s.touch_key}`);
  return ({ domain, source, sourceDetail, sourceRef }) => {
    const known = ids.get(domain);
    if (!known || (source === 'owner_seed' && !known.ownerSeed)) return null;
    return done.has(`${known.id} ${touchKey(source, sourceRef, sourceDetail)}`) ? { id: known.id, created: false, touched: false } : null;
  };
}

// path_key of every currently linked path, one query — a board edit
// (link_type / target_url) must relink, not keep a stale path forever.
// …but ONLY while the linked path is still a legacy-shaped placeholder
// (this backfill's own rows: no investigation evidence, never stamped,
// never superseded). Anything the registry wrote — an investigator path
// (its `investigation` evidence is present even while a terms/URL check
// is still inconclusive and the stamp is null), a baseline import, or a
// retired predecessor (its repoint moves the placement at claim time) —
// is registry-owned: target_url is no longer the identity, and a relink
// here would resurrect the old key as a new active row and re-execute
// through its obsolete URL.
async function linkedPaths(q, rows) {
  const linkedIds = [...new Set(rows.map((r) => r.path_id).filter(Boolean))];
  const pathKeys = new Map();
  const registryOwned = new Set();
  if (!linkedIds.length) return { pathKeys, registryOwned };
  for (const p of await q('seo_link_acquisition_paths').whereIn('id', linkedIds).select('id', 'path_key', 'superseded_by', 'last_investigated_at', 'investigation')) {
    pathKeys.set(p.id, p.path_key);
    if (p.superseded_by || p.last_investigated_at || p.investigation != null) registryOwned.add(p.id);
  }
  return { pathKeys, registryOwned };
}

// The site's active path for this row's lane, made when it has none yet.
async function ensureActivePath(q, host, domainId, path) {
  const existing = await findActivePath(q, domainId, path.path_key);
  if (existing) return { id: existing.id, created: false };
  // Concurrent catch-ups (boot, runner, CLI) hold different locks: insert
  // against the partial unique index and reselect the winner on conflict.
  const ins = await q('seo_link_acquisition_paths').insert({ ...path, domain_id: domainId })
    .onConflict(q.raw('(domain_id, path_key) WHERE superseded_by IS NULL')).ignore()
    .returning(['id']);
  if (ins && ins.length) return { id: ins[0].id, created: true };
  const winner = await findActivePath(q, domainId, path.path_key);
  if (!winner) throw new Error(`link-registry: lost race creating path ${path.path_key} for ${host}`);
  return { id: winner.id, created: false };
}

// Links one board row to its site and path. Linked and unchanged → nothing to do; an unknown key (path row not
// loaded) is trusted as-is (the FK is SET NULL, so a dangling id cannot exist).
async function linkBoardRow(q, host, r, domainId, { pathKeys, registryOwned }, out) {
  const path = acquisitionPathFromLegacyRow(r);
  const linkedKey = r.path_id ? pathKeys.get(r.path_id) : undefined;
  const relink = linkedKey !== undefined && linkedKey !== path.path_key && !registryOwned.has(r.path_id);
  if (r.domain_id && r.path_id && !relink) return;

  const active = await ensureActivePath(q, host, domainId, path);
  if (active.created) out.paths += 1;
  const patch = {};
  if (!r.domain_id) patch.domain_id = domainId;
  if (!r.path_id || relink) patch.path_id = active.id;
  await q('seo_link_prospects').where({ id: r.id }).update({ ...patch, updated_at: q.fn ? q.fn.now() : new Date() });
  if (relink) out.relinked += 1; else out.linked += 1;
}

// rows arrive ordered by created_at, id, so the first row of a site is its deterministic first touch
function groupByHost(rows) {
  const groups = new Map();
  for (const r of rows) {
    const key = canonicalProspectDomain(r.target_domain);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  return groups;
}

// One touch PER board row: the prospect id makes the touch identity distinct
// even when several rows share a source with no source_ref.
function touchOf(host, r) {
  const m = mapLegacySource(r.source);
  return { domain: host, source: m.source, sourceDetail: `${m.source_detail} prospect:${r.id}`, sourceRef: r.source_ref || null, seenAt: r.created_at || null };
}

async function backfillLegacyBoard(q, { log = null } = {}) {
  const rows = await q('seo_link_prospects')
    .orderBy('created_at', 'asc').orderBy('id', 'asc')
    .select('id', 'target_domain', 'target_url', 'link_type', 'source', 'source_ref', 'created_at',
      'domain_id', 'path_id', 'requires_account', 'requires_email_verification', 'requires_payment',
      'detected_price_usd', 'offered_link_rel');

  const paths = await linkedPaths(q, rows);
  const registered = await registeredTouches(q);
  const ensureTouch = async (touch) => registered(touch) || ensureDomain(q, touch);

  const groups = groupByHost(rows);
  const out = { domains: 0, domainsCreated: 0, touches: 0, paths: 0, linked: 0, relinked: 0, skippedNoHost: rows.length - [...groups.values()].reduce((n, g) => n + g.length, 0) };
  for (const [host, group] of groups) {
    const [first] = group;
    const dom = await ensureTouch({ ...touchOf(host, first), createdAt: first.created_at || null });
    out.domains += 1;
    if (dom.created) out.domainsCreated += 1;
    if (dom.touched) out.touches += 1;
    for (const r of group) {
      if (r !== first && (await ensureTouch(touchOf(host, r))).touched) out.touches += 1;
      await linkBoardRow(q, host, r, dom.id, paths, out);
    }
  }
  if (log) log(`[link-registry] legacy board backfill: ${JSON.stringify(out)}`);
  return out;
}

module.exports = { backfillLegacyAttempts, backfillLegacyBoard, ATTEMPT_BATCH };
