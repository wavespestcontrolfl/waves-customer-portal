/**
 * Link Prospect Verifier (Backlink Manager M1)
 *
 * Keeps the seo_link_prospects board honest: confirms whether each prospect's link
 * is actually live, and whether it's dofollow — NEVER trusting a worker self-report.
 *
 * Two sources, cheapest first:
 *   1. Reconcile against seo_backlinks (DataForSEO-derived, refreshed by the weekly
 *      BacklinkMonitor scan) — free, already has is_dofollow + anchor_text.
 *   2. Crawl fallback — fetch the live_url and parse the <a> tag for FRESH links not
 *      yet in DataForSEO's index.
 *
 * Transitions: placed → live (found), live/indexed → lost (vanished).
 *
 * On every placed → live transition we push the linking page to Omega Indexer
 * (force-index third-party pages) — but ONLY when the link is dofollow, since a
 * nofollow page passes ~no equity and isn't worth the indexing credit. Deduped
 * via quality_signals.omega_submitted so each URL is submitted at most once.
 *
 * Pending placements (slow-moderation directories submitted with pending=true and
 * no known live_url yet) are tracked by a domain-level reconcile: once DataForSEO
 * sees ANY active link from the directory domain to our target page, we discover
 * the real URL, flip to live, and index it.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { etDateString, addETDays } = require('../../utils/datetime-et');
const { isEnabled } = require('../../config/feature-gates');
const omega = require('./omega-indexer');
const { canonicalProspectDomain, TARGET_DOMAIN_CANONICAL_SQL } = require('./prospect-domain-lock');
const { classifyPageBody } = require('./page-body-classifier');

const OUR_DOMAIN = 'wavespestcontrol.com';
const OUR_HOMEPAGE = `https://${OUR_DOMAIN}`;

// THE single source of truth for "what URL should this prospect's backlink point at":
// a row the SIGNUP RUNNER created (flagged quality_signals.cited_homepage — it submits the
// homepage as the listing website) → the homepage; everything else → its money-page
// target_page. Scoped by the flag, NOT link_type, so a MANUAL/strategy directory/citation
// row (same link_types) with a real money-page target still verifies against that page.
// Used by the DataForSEO reconcile, the crawl fallback, AND the Omega dofollow
// confirmation so every path agrees.
function expectedTargetUrl(prospect) {
  const q = parseQuality(prospect && prospect.quality_signals);
  return q.cited_homepage ? OUR_HOMEPAGE : (prospect && prospect.target_page);
}
// SQL twin of normalizeComparableUrl() for any URL column: scheme/www/trailing
// slash dropped, lower-cased. Shared with backlink-monitor's link identity.
function comparableUrlSql(column) {
  return `regexp_replace(regexp_replace(regexp_replace(regexp_replace(lower(${column}), '^https://', ''), '^http://', ''), '^www\\.', ''), '/+$', '')`;
}
const SOURCE_URL_COMPARABLE_SQL = comparableUrlSql('source_url');

// Case-PRESERVING canonical link URL for backlink identity (backlink-monitor):
// scheme + www dropped, HOST lower-cased, path/query kept as-is (paths are
// case-sensitive: /Post and /post are different pages), trailing slashes
// dropped. `canonicalLinkUrlSql` is its SQL twin (no bare '?' — knex slot).
function canonicalLinkUrl(u) {
  const s = String(u || '').trim().replace(/&amp;/gi, '&').replace(/^https?:\/\//i, '').replace(/^\/\//, '').replace(/^www\./i, '');
  const slash = s.indexOf('/');
  const host = (slash === -1 ? s : s.slice(0, slash)).toLowerCase();
  const path = slash === -1 ? '' : s.slice(slash);
  return host + path.replace(/\/+$/, '');
}
function canonicalLinkUrlSql(column) {
  const trimmed = `btrim(COALESCE(${column}, ''), E' \\t\\n\\r\\f\\v')`;
  const decoded = `regexp_replace(${trimmed}, '&amp;', '&', 'gi')`;
  const stripped = `regexp_replace(regexp_replace(regexp_replace(${decoded}, '^(https|http)://', '', 'i'), '^//', ''), '^www\\.', '', 'i')`;
  const host = `split_part(${stripped}, '/', 1)`;
  return `(lower(${host}) || regexp_replace(substr(${stripped}, length(${host}) + 1), '/+$', ''))`;
}

// URL identity for Omega dedupe: drop fragment (#...), trim whitespace, then
// apply canonicalLinkUrl (scheme/www/trailing-slash agnostic, lowercase host,
// case-preserving path). SQL twin has no bare '?' (knex binding placeholder).
function omegaUrlKey(u) {
  const raw = String(u || '').trim().split('#')[0];
  return canonicalLinkUrl(raw);
}
function omegaUrlKeySql(column) {
  return canonicalLinkUrlSql(`split_part(COALESCE(${column}, ''), '#', 1)`);
}

function stripUrl(u) {
  // Also decodes &amp; (hrefs in HTML) and accepts protocol-relative //host/path.
  return String(u || '').trim().replace(/&amp;/gi, '&').replace(/^https?:\/\//, '').replace(/^\/\//, '').replace(/^www\./, '').replace(/\/+$/, '');
}

function normalizeComparableUrl(u) {
  return stripUrl(u).toLowerCase();
}

// Bare registrable host for domain-level matching: drop scheme/www/path/port.
function comparableDomain(d) {
  return stripUrl(d).toLowerCase().replace(/[/:].*$/, '');
}

// quality_signals can arrive as an object (pg jsonb) or a JSON string. Always
// hand back a plain object we can safely mutate.
function parseQuality(q) {
  if (!q) return {};
  if (typeof q === 'object') return { ...q };
  try { return JSON.parse(q) || {}; } catch { return {}; }
}

function matchesTargetUrl(candidate, expected) {
  if (!candidate || !expected) return false;
  if (candidate === expected) return true;
  if (!candidate.startsWith(expected)) return false;
  const rest = candidate.slice(expected.length);
  // Root/domain-only target (no path, e.g. "wavespestcontrol.com"): accept only
  // the homepage itself — an optional trailing slash followed by an optional
  // query/fragment — never a child path. (stripUrl only trims trailing slashes,
  // so a homepage hit can arrive as ".com/?utm=" or ".com/#form".)
  if (!expected.includes('/')) return /^\/?(?:[?#].*)?$/.test(rest);
  // Path target: the next char must be a real URL boundary.
  const next = rest.charAt(0);
  return next === '/' || next === '?' || next === '#';
}

function backlinkTargetsProspect(link, prospect) {
  // Citations link to the homepage; reconcile signup-lane rows against the homepage so an
  // approved homepage listing matches (else it never matches target_page → stays pending).
  const expected = normalizeComparableUrl(expectedTargetUrl(prospect));
  if (!expected) return false;
  const candidates = [
    link.target_url,
    link.url_to,
    link.destination_url,
    link.link_url,
    link.target_page,
    link.url,
  ].map(normalizeComparableUrl).filter(Boolean);
  return candidates.some((candidate) => matchesTargetUrl(candidate, expected));
}

// seo_backlinks.first_seen is the calendar date (ET) a link was FIRST discovered.
// Normalize whatever pg hands back — a JS Date for a `date`/`timestamp` column, or a
// 'YYYY-MM-DD…' string for a text column — to a bare 'YYYY-MM-DD' for a lexical compare.
// (A `date` column arrives as a Date at UTC midnight, so toISOString().slice(0,10)
// returns the stored calendar date with no timezone shift — do NOT re-apply ET here.)
function comparableFirstSeen(row) {
  const v = row && row.first_seen;
  if (!v) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
}

// Inclusive lower bound (ET calendar date) for a backlink that could only be OUR
// just-approved placement: the day AFTER submission. seo_backlinks.first_seen is DATE-only
// (no time component), and the weekly backlink scan and the citation runner are BOTH
// scheduled Sunday 03:30 ET — so a directory→homepage link that pre-existed our citation
// but was (re)discovered the SAME ET day we submit shares our submission date and can't be
// told apart by date alone. Treat same-day as ambiguous → require first_seen STRICTLY after
// the submission day. A slow-moderation citation is never discovered the same day anyway,
// so the day-after floor loses nothing real while closing the same-day false-promotion.
// (backlink-monitor writes first_seen as an ET date and we derive the floor via etDateString
// too, so both sides are ET calendar dates — no UTC/ET skew.)
function placementFloorEt(submittedAt) {
  const t = Date.parse(submittedAt || '');
  if (Number.isNaN(t)) return null;
  return etDateString(addETDays(new Date(t), 1));
}

// True if this backlink was first seen on/after the placement floor. No floor (no usable
// submitted_at) → don't tighten (preserve legacy behavior). Unknown first_seen → exclude:
// we can't prove the link post-dates our submission, so it must not promote a pending row.
function firstSeenOnOrAfter(row, floorDate) {
  if (!floorDate) return true;
  const fs = comparableFirstSeen(row);
  return fs ? fs >= floorDate : false;
}

// Find an ACTIVE inbound link in seo_backlinks that corresponds to this prospect's
// live_url. Active-only: a 'disavowed' or 'lost' row must not promote a prospect to
// live (loss is then detected by the crawl/wasLive fallback in verifyOne, which is
// more authoritative than a possibly-stale scan row).
// Only SCAN-TRACKED rows are evidence a link is live today: a GSC-export row
// is historical (it stays active forever and is excluded from loss detection
// for the same reason), so it must never promote a prospect — least of all a
// lost_recovery row whose loss was just crawl-verified.
const scanTrackedOnly = (qb) => qb.whereNull('discovery_source').orWhere('discovery_source', 'dataforseo');

async function reconcileFromProfile(prospect) {
  const liveStripped = normalizeComparableUrl(prospect.live_url);
  const rows = await db('seo_backlinks')
    .where({ status: 'active' })
    .where(scanTrackedOnly)
    .whereRaw(`${SOURCE_URL_COMPARABLE_SQL} = ?`, [liveStripped.toLowerCase()])
    .orderBy('last_checked', 'desc')
    .limit(10);
  return rows.find((row) => backlinkTargetsProspect(row, prospect)) || null;
}

// Domain-level reconcile: for a placement where we don't (yet) know the exact
// live_url — a pending slow-moderation submission — find ANY active backlink from
// the directory's domain that targets our page. Discovers the real source_url on
// approval so the row can flip to live.
async function reconcileByDomain(prospect) {
  const dom = comparableDomain(prospect.target_domain);
  if (!dom) return null;
  const q = parseQuality(prospect.quality_signals);
  // AMBIGUITY GUARD for homepage-cited rows: they all target the bare homepage, so a
  // single directory→homepage backlink can't be attributed to a specific per-location
  // listing. If MORE THAN ONE pending homepage-cited row exists for this directory
  // (multi-location placements — Venice, Parrish, …), the domain reconcile is ambiguous:
  // matching the one homepage backlink to all of them would mark every location row live
  // off one link and duplicate-Omega the same source_url. Bail → they await a known
  // live_url (profile reconcile / crawl) or manual reconciliation.
  if (q.cited_homepage) {
    // Count ALL active homepage-cited placements for this directory — pending AND
    // already live/indexed (NOT just pending): once one location row is live for the
    // directory, a later pending sibling must STILL be treated as ambiguous (else it'd
    // reconcile against the existing homepage backlink and mark a 2nd location live +
    // duplicate-Omega the same source_url). >1 (i.e. this row has a sibling) → bail.
    const siblings = await db('seo_link_prospects')
      .whereIn('status', ['placed', 'live', 'indexed'])
      // https{0,1} not https? — a literal ? inside a knex whereRaw is parsed as a positional binding.
      .whereRaw("lower(regexp_replace(regexp_replace(target_domain, '^https{0,1}://', ''), '^www\\.', '')) = ?", [dom])
      .whereRaw("COALESCE(quality_signals->>'cited_homepage','') = 'true'")
      .count('* as c').first();
    if (Number(siblings && siblings.c) > 1) return null;
  }
  const rows = await db('seo_backlinks')
    // Active only — never promote/index from a 'disavowed' (or 'lost') link.
    .where({ status: 'active' })
    .where(scanTrackedOnly)
    .whereRaw("lower(regexp_replace(source_domain, '^www\\.', '')) = ?", [dom])
    .orderBy('last_checked', 'desc')
    .limit(25);
  // TEMPORAL GUARD for homepage-cited placements: these target only the bare homepage,
  // so ANY pre-existing directory→homepage backlink (a prior free listing, an unrelated
  // link DataForSEO already indexed) satisfies backlinkTargetsProspect and would falsely
  // promote this still-pending, unapproved submission to live with that OLD source_url.
  // Only count links FIRST SEEN strictly AFTER our submission day (submitted_at, set on
  // pending placements) as evidence OUR listing went live — same-day is ambiguous given a
  // date-only first_seen. Scoped to homepage-cited rows WITH a submission timestamp, so
  // money-page rows and the moved-profile/fresh-URL reconciles are unchanged.
  if (q.cited_homepage && q.submitted_at) {
    const floor = placementFloorEt(q.submitted_at);
    return rows.find((row) => firstSeenOnOrAfter(row, floor) && backlinkTargetsProspect(row, prospect)) || null;
  }
  return rows.find((row) => backlinkTargetsProspect(row, prospect)) || null;
}

// A publisher can post a link without a worker report. Match one placement, never all locations on a host.
function outreachTargetMatches(link, placement) {
  if (canonicalProspectDomain(link.source_domain) !== canonicalProspectDomain(placement.target_domain)) return false;
  try {
    const expected = new URL(expectedTargetUrl(placement), OUR_HOMEPAGE);
    const actual = new URL(link.target_url);
    return canonicalLinkUrl(`${expected.origin}${expected.pathname}`) === canonicalLinkUrl(`${actual.origin}${actual.pathname}`);
  } catch { return false; }
}

function outreachMatch(link, placements) {
  let source;
  try { source = new URL(link.source_url); } catch { return { placement: null, ambiguous: [] }; }
  if (!['http:', 'https:'].includes(source.protocol) || source.username || source.password || canonicalProspectDomain(source.hostname) !== canonicalProspectDomain(link.source_domain)) return { placement: null, ambiguous: [] };
  const matches = placements.filter((p) => outreachTargetMatches(link, p));
  const exact = matches.filter((p) => canonicalLinkUrl(p.live_url || p.target_url) === canonicalLinkUrl(link.source_url));
  if (exact.length === 1) {
    const p = exact[0];
    const prior = p.live_url && (p.backlink_id || parseQuality(p.quality_signals).lost_recovery);
    const floor = placementFloorEt(p.outreach_sent_at);
    return { placement: prior || (floor && firstSeenOnOrAfter(link, floor)) ? p : null, ambiguous: [] };
  }
  if (matches.length !== 1) return { placement: null, ambiguous: matches.filter((p) => { const floor = placementFloorEt(p.outreach_sent_at); return floor && firstSeenOnOrAfter(link, floor); }) };
  const p = matches[0];
  // A different known profile cannot be replaced by a generic domain match.
  if (p.live_url && !parseQuality(p.quality_signals).lost_recovery) return { placement: null, ambiguous: [] };
  const floor = placementFloorEt(p.outreach_sent_at);
  return { placement: floor && firstSeenOnOrAfter(link, floor) ? p : null, ambiguous: [] };
}

const outreachAwaitingPlacement = (p) => p.outreach_status === 'sent' && p.outreach_sent_at
  && (['contacted', 'negotiating'].includes(p.status)
    || (p.status === 'awaiting_owner' && ['contacted', 'negotiating'].includes(p.parked_from_status)));

async function reconcileOutreach({ now = new Date(), ownerMatch = null } = {}) {
  if (!isEnabled('linkAuthority') && !ownerMatch) return { matched: 0, ambiguous: 0 };
  const { lockProspectDomain } = require('./prospect-domain-lock');
  let pendingQuery = db('seo_link_prospects').where((q) => q.where((b) => b.where({ outreach_status: 'sent' })
    .whereIn('status', ['contacted', 'negotiating', 'awaiting_owner'])).orWhereRaw("quality_signals->>'outreach_match_ambiguous' IS NOT NULL")).whereNotNull('domain_id');
  if (ownerMatch) pendingQuery = pendingQuery.where({ id: ownerMatch.prospectId });
  const pending = await pendingQuery;
  const domains = [...new Set(pending.filter((p) => outreachAwaitingPlacement(p) || parseQuality(p.quality_signals).outreach_match_ambiguous).map((p) => canonicalProspectDomain(p.target_domain)))].sort();
  const counts = { matched: 0, ambiguous: 0 };
  for (const domain of domains) {
    const result = await db.transaction(async (trx) => {
      await lockProspectDomain(trx, domain);
      if (ownerMatch) {
        const selected = pending.find((p) => p.id === ownerMatch.prospectId);
        const currentDomain = await trx('seo_link_domains').where({ id: selected.domain_id }).forUpdate().first();
        if (!require('./link-authority-selection').BRIDGE_STATES.includes(currentDomain?.agent_state)) return { matched: 0, ambiguous: 0 };
      }
      const rows = await trx('seo_link_prospects')
        .whereRaw(`${TARGET_DOMAIN_CANONICAL_SQL} = ?`, [domain])
        .forUpdate();
      const placements = rows.filter((p) => !['rejected', 'lost'].includes(p.status));
      const links = (await trx('seo_backlinks').where({ status: 'active' }).where(scanTrackedOnly)
        .whereRaw(`${TARGET_DOMAIN_CANONICAL_SQL.replaceAll('target_domain', 'source_domain')} = ?`, [domain]).orderBy('id'))
        .map((link) => ({ link, exact: placements.some((p) => outreachTargetMatches(link, p) && canonicalLinkUrl(p.live_url || p.target_url) === canonicalLinkUrl(link.source_url)) }))
        .sort((a, b) => Number(b.link.id === ownerMatch?.backlinkId) - Number(a.link.id === ownerMatch?.backlinkId) || Number(b.exact) - Number(a.exact)).map(({ link }) => link);
      const ownership = new Map((await trx('seo_link_placement_backlinks')
        .whereIn('backlink_id', links.map((link) => link.id)))
        .map((mapping) => [mapping.backlink_id, mapping.prospect_id]));
      // A queued choice is valid only while the same active evidence still has ambiguous identity.
      for (const p of rows) {
        const quality = parseQuality(p.quality_signals);
        if (!quality.outreach_match_ambiguous) continue;
        const link = links.find((b) => b.id === quality.outreach_match_ambiguous);
        const eligible = link && outreachAwaitingPlacement(p) && !ownership.has(link.id) && !placements.some((other) => other.backlink_id === link.id)
          && outreachMatch(link, placements).ambiguous.some((candidate) => candidate.id === p.id);
        if (eligible) continue;
        delete quality.outreach_match_ambiguous;
        await trx('seo_link_prospects').where({ id: p.id }).update({ quality_signals: quality, updated_at: now });
        p.quality_signals = quality;
      }
      let matched = 0, ambiguous = 0;
      let ownerAssigned = false;
      for (const link of links) {
        if (ownerMatch && link.id !== ownerMatch.backlinkId && (!ownerAssigned || !isEnabled('linkAuthority'))) continue;
        const ownerId = ownership.get(link.id);
        // Existing ownership also identifies a recovery among same-target siblings.
        const candidates = ownerId ? placements.filter((p) => p.id === ownerId) : placements;
        const match = outreachMatch(link, candidates);
        const explicitChoice = ownerMatch?.backlinkId === link.id;
        if (explicitChoice) {
          const chosen = candidates.find((p) => p.id === ownerMatch.prospectId && outreachTargetMatches(link, p));
          if (!chosen || !outreachAwaitingPlacement(chosen)) continue;
          if (match.placement?.id !== chosen.id && !match.ambiguous.some((p) => p.id === chosen.id)) continue;
          match.placement = chosen; match.ambiguous = [];
        }
        if (placements.some((p) => p.backlink_id === link.id && p.id !== match.placement?.id)) continue;
        const targets = match.ambiguous.filter(outreachAwaitingPlacement);
        ambiguous += targets.length;
        for (const p of targets) {
          const quality = parseQuality(p.quality_signals);
          if (quality.outreach_match_ambiguous === link.id) continue;
          quality.outreach_match_ambiguous = link.id;
          await trx('seo_link_prospects').where({ id: p.id }).update({ quality_signals: quality, updated_at: now });
          p.quality_signals = quality;
        }
        const p = match.placement;
        if (!p || !outreachAwaitingPlacement(p) || p.claimed_at || ['sending', 'send_error'].includes(p.follow_up_status)) continue;
        // The unique backlink key is the final concurrency guard, including writers
        // that do not take this publisher lock. Never update a prospect after losing it.
        await trx('seo_link_placement_backlinks').insert({ prospect_id: p.id, backlink_id: link.id, created_at: now })
          .onConflict('backlink_id').ignore();
        const mapping = await trx('seo_link_placement_backlinks').where({ backlink_id: link.id }).forUpdate().first();
        if (mapping.prospect_id !== p.id) continue;
        ownership.set(link.id, p.id);
        const quality = parseQuality(p.quality_signals);
        delete quality.outreach_match_ambiguous;
        const patch = { status: 'placed', live_url: link.source_url, backlink_id: link.id, parked_from_status: null, quality_signals: quality, updated_at: now };
        if (p.live_url !== link.source_url) patch.indexing_status = 'not_checked';
        await trx('seo_link_prospects').where({ id: p.id }).update(patch);
        // The link supersedes an unsent follow-up, not an outstanding payment or execution obligation.
        const followups = await trx('seo_link_placement_authorities').where({ prospect_id: p.id, dimension: 'communication', instance_kind: 'followup' }).whereNull('ended_at').whereNull('satisfied_at');
        const approvals = followups.map((r) => r.approval_id).filter(Boolean);
        if (approvals.length) await trx('seo_link_approvals').whereIn('id', approvals).whereNull('invalidated_at')
          .update({ invalidated_at: now, invalidated_reason: 'superseded_by_placement', updated_at: now });
        if (followups.length) await trx('seo_link_placement_authorities').whereIn('id', followups.map((r) => r.id))
          .update({ ended_at: now, end_outcome: 'superseded', updated_at: now });
        if (['none', 'due', 'drafted'].includes(p.follow_up_status)) await trx('seo_link_prospects').where({ id: p.id })
          .update({ follow_up_status: 'skipped', follow_up_skipped_reason: 'superseded_by_placement' });
        if (explicitChoice) await require('../audit-log').recordAuditEvent({ actor_type: 'technician', actor_id: ownerMatch.actorId || null, action: 'backlink.placement.match', resource_type: 'seo_link_prospect', resource_id: p.id, metadata: { backlink_id: link.id }, critical: true, trx });
        if (explicitChoice) ownerAssigned = true;
        Object.assign(p, patch);
        for (const sibling of placements) {
          const signals = parseQuality(sibling.quality_signals);
          if (signals.outreach_match_ambiguous !== link.id) continue;
          delete signals.outreach_match_ambiguous;
          await trx('seo_link_prospects').where({ id: sibling.id }).update({ quality_signals: signals, updated_at: now });
          sibling.quality_signals = signals;
        }
        matched++;
      }
      return { matched, ambiguous };
    });
    counts.matched += result.matched; counts.ambiguous += result.ambiguous;
  }
  return counts;
}

// After how many failed Omega attempts we stop retrying a single URL.
const OMEGA_MAX_ATTEMPTS = 5;
// A stale in-flight claim (run crashed mid-submit) frees up after this long.
const OMEGA_INFLIGHT_TTL_MS = 10 * 60 * 1000;

// Atomically claim a canonical URL across ALL seo_link_prospects rows before
// any crawl or paid Omega call. Serializes concurrent workers and sibling rows
// sharing the same live_url (multi-target directories like PestsUp / Birdeye)
// via a short transaction-scoped advisory lock released before network I/O.
async function claimOmegaUrl(prospect, liveUrl, urlKey, now) {
  const inflightCutoff = new Date(now.getTime() - OMEGA_INFLIGHT_TTL_MS).toISOString();
  const submittedKeySql = omegaUrlKeySql("quality_signals->>'omega_submitted_url'");
  const liveKeySql = omegaUrlKeySql('live_url');
  const inflightKeySql = omegaUrlKeySql("COALESCE(NULLIF(quality_signals->>'omega_inflight_url', ''), live_url)");

  return db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['omega_index', urlKey]);

    // 1. Any row (this row or a sibling) already submitted this canonical URL?
    const alreadySubmitted = await trx('seo_link_prospects')
      .whereRaw("NULLIF(btrim(quality_signals->>'omega_submitted_url'), '') IS NOT NULL")
      .whereRaw(`${submittedKeySql} = ?`, [urlKey])
      .first('id');
    if (alreadySubmitted) {
      // Backfill this row's receipt when a sibling owns it so later runs
      // short-circuit in memory without another DB round-trip.
      if (alreadySubmitted.id !== prospect.id) {
        await trx('seo_link_prospects')
          .where({ id: prospect.id })
          .whereRaw(`COALESCE(${submittedKeySql}, '') <> ?`, [urlKey])
          .update({
            quality_signals: db.raw(
              "jsonb_set(COALESCE(quality_signals, '{}'::jsonb), '{omega_submitted_url}', to_jsonb(?::text), true) - 'omega_attempts' - 'omega_attempt_url' - 'omega_error' - 'omega_inflight' - 'omega_inflight_url'",
              [liveUrl],
            ),
            updated_at: now,
          });
      }
      return false;
    }

    // 2. Any active sibling row for this canonical URL is already indexed?
    const alreadyIndexed = await trx('seo_link_prospects')
      .whereNotNull('live_url')
      .whereIn('status', ['live', 'indexed'])
      .where((b) => b.where('status', 'indexed').orWhere('indexing_status', 'indexed'))
      .whereRaw(`${liveKeySql} = ?`, [urlKey])
      .first('id');
    if (alreadyIndexed) return false;

    // 3. Any row already holds an unexpired in-flight claim for this canonical URL?
    const inflightOther = await trx('seo_link_prospects')
      .whereRaw("NULLIF(quality_signals->>'omega_inflight', '') IS NOT NULL")
      .whereRaw("COALESCE(NULLIF(quality_signals->>'omega_inflight', '')::timestamptz, to_timestamp(0)) >= ?", [inflightCutoff])
      .whereRaw(`${inflightKeySql} = ?`, [urlKey])
      .first('id');
    if (inflightOther) return false;

    // 4. Atomically claim this row (stamp both timestamp and claimed URL).
    const count = await trx('seo_link_prospects')
      .where({ id: prospect.id })
      .whereRaw(`COALESCE(${submittedKeySql}, '') <> ?`, [urlKey])
      .whereRaw("COALESCE(NULLIF(quality_signals->>'omega_inflight', '')::timestamptz, to_timestamp(0)) < ?", [inflightCutoff])
      .update({
        quality_signals: db.raw(
          "jsonb_set(jsonb_set(COALESCE(quality_signals, '{}'::jsonb), '{omega_inflight}', to_jsonb(?::text), true), '{omega_inflight_url}', to_jsonb(?::text), true)",
          [now.toISOString(), liveUrl],
        ),
        updated_at: now,
      });
    return !!count;
  });
}

function priorOmegaAttemptsFor(prospect, urlKey) {
  if (prospect.status === 'indexed' || prospect.indexing_status === 'indexed') return null;
  const quality = parseQuality(prospect.quality_signals);
  // Dedupe is canonical-URL-scoped: if the backlink moved to a new URL
  // (discovered by the domain reconcile), the new URL has a different urlKey
  // and is still submitted even though the OLD one already was.
  if (quality.omega_submitted_url && omegaUrlKey(quality.omega_submitted_url) === urlKey) return null;
  // Failed-attempt budget is likewise per canonical URL — a moved URL starts fresh.
  const attempts = quality.omega_attempt_url && omegaUrlKey(quality.omega_attempt_url) === urlKey
    ? (quality.omega_attempts || 0)
    : 0;
  return attempts >= OMEGA_MAX_ATTEMPTS ? null : attempts;
}

async function recordOmegaOutcome(prospect, liveUrl, urlKey, priorAttempts, res, releaseClaim) {
  // All result writes touch ONLY the omega_* keys on the CURRENT column value
  // (never a pre-call snapshot), so a concurrent writer — e.g. the indexer
  // setting quality_signals.target_indexed during the 12s Omega call — isn't
  // clobbered.

  // skipped = no key / no url (non-prod): release the claim, burn no attempt.
  if (res && res.skipped) {
    await releaseClaim();
    return false;
  }

  if (res && res.ok === true) {
    const submittedKeySql = omegaUrlKeySql("quality_signals->>'omega_submitted_url'");
    const liveKeySql = omegaUrlKeySql('live_url');
    // Record the exact URL we indexed; clear the per-URL attempt/error/in-flight keys.
    await db('seo_link_prospects').where({ id: prospect.id }).update({
      quality_signals: db.raw(
        "jsonb_set(COALESCE(quality_signals, '{}'::jsonb), '{omega_submitted_url}', to_jsonb(?::text), true) - 'omega_attempts' - 'omega_attempt_url' - 'omega_error' - 'omega_inflight' - 'omega_inflight_url'",
        [liveUrl],
      ),
      updated_at: new Date(),
    });
    // Mirror the accepted receipt onto active sibling rows sharing this canonical
    // live_url so later verifier runs short-circuit in memory without another lock.
    await db('seo_link_prospects')
      .whereNot({ id: prospect.id })
      .whereIn('status', ['placed', 'live', 'indexed'])
      .whereNotNull('live_url')
      .whereRaw(`${liveKeySql} = ?`, [urlKey])
      .whereRaw(`COALESCE(${submittedKeySql}, '') <> ?`, [urlKey])
      .update({
        quality_signals: db.raw(
          "jsonb_set(COALESCE(quality_signals, '{}'::jsonb), '{omega_submitted_url}', to_jsonb(live_url::text), true) - 'omega_attempts' - 'omega_attempt_url' - 'omega_error' - 'omega_inflight' - 'omega_inflight_url'",
        ),
        updated_at: new Date(),
      });
    return true;
  }

  const attempts = priorAttempts + 1; // safe: we hold the claim
  const errStr = (res && res.error) || `status ${res && res.status}`;
  await db('seo_link_prospects').where({ id: prospect.id }).update({
    quality_signals: db.raw(
      "jsonb_set(jsonb_set(jsonb_set(COALESCE(quality_signals, '{}'::jsonb), '{omega_attempts}', to_jsonb(?::int), true), '{omega_attempt_url}', to_jsonb(?::text), true), '{omega_error}', to_jsonb(?::text), true) - 'omega_inflight' - 'omega_inflight_url'",
      [attempts, liveUrl, errStr],
    ),
    updated_at: new Date(),
  });
  return false;
}

// Force-index a confirmed-live page via Omega Indexer. No-ops for nofollow (no
// equity to index) and for already-indexed pages (nothing to gain). Dedups
// across ALL seo_link_prospects rows by canonical URL (omegaUrlKey) so sibling
// rows sharing one live_url never spend duplicate Omega credits.
async function pushForIndexing(prospect, liveUrl, isDofollow, now, { dofollowConfirmed = false, crawlFn = crawlForLink } = {}) {
  // Paid call — gated with the other SEO API spend so disabling SEO Intelligence
  // (GATE_SEO_INTELLIGENCE) halts Omega submissions, same as DataForSEO.
  if (!isEnabled('seoIntelligence')) return false;
  const urlKey = omegaUrlKey(liveUrl);
  if (!urlKey || isDofollow === false) return false;
  const priorAttempts = priorOmegaAttemptsFor(prospect, urlKey);
  if (priorAttempts === null) return false;

  const claimed = await claimOmegaUrl(prospect, liveUrl, urlKey, now);
  if (!claimed) return false; // already submitted, already indexed, or in-flight on this or a sibling row

  const claimStamp = now.toISOString();
  const releaseClaim = (extraPatch = {}) => db('seo_link_prospects')
    .where({ id: prospect.id })
    .whereRaw("quality_signals->>'omega_inflight' = ?", [claimStamp])
    .update({
      quality_signals: db.raw("quality_signals - 'omega_inflight' - 'omega_inflight_url'"),
      updated_at: new Date(),
      ...extraPatch,
    });

  let res;
  try {
    // Authoritatively confirm the link is present AND dofollow before spending an
    // Omega credit. DataForSEO's is_dofollow is unreliable (defaults true), so we
    // trust it only when a crawl already parsed the rel attribute (dofollowConfirmed).
    if (!dofollowConfirmed) {
      const c = await crawlFn(liveUrl, expectedTargetUrl(prospect));
      if (!c.found || c.isDofollow === false) {
        // Not dofollow (or not reachable right now): release the claim, don't spend.
        // If the crawl AUTHORITATIVELY found nofollow, persist that correction —
        // DataForSEO's default-true is_dofollow may have been written by markLive.
        await releaseClaim(c.found && c.isDofollow === false ? { is_dofollow: false } : {});
        return false;
      }
    }

    res = await omega.submit(prospect.target_domain, [liveUrl]);
  } catch (err) {
    await releaseClaim().catch(() => {});
    throw err;
  }

  return recordOmegaOutcome(prospect, liveUrl, urlKey, priorAttempts, res, releaseClaim);
}

// Exact-page match: same normalized path, optional trailing slash / query /
// fragment — never a descendant path. Inbound loss verification uses this so a
// surviving link to /service/article can't stand in for the lost link to /service.
function matchesExactTargetUrl(candidate, expected) {
  if (!candidate || !expected) return false;
  const strip = (u) => String(u).split('#')[0].split('?')[0].replace(/\/+$/, '');
  return strip(candidate) === strip(expected);
}

// Pure: find the first <a> in html pointing at the intended Waves target page.
// opts.exact → matchesExactTargetUrl instead of the prefix/boundary match.
function findLinkInHtml(html, targetPage, { exact = false } = {}) {
  const expectedTarget = normalizeComparableUrl(targetPage);
  if (!expectedTarget || typeof html !== 'string') return { found: false };
  // href may be double-quoted, single-quoted or unquoted; absolute, protocol-
  // relative (//host/…) or entity-encoded. Any <a> whose href mentions our
  // host is a candidate; the target match decides.
  const anchorRe = /<a\b([^>]*?)\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))([^>]*)>([\s\S]*?)<\/a>/gi;
  const matches = exact ? matchesExactTargetUrl : matchesTargetUrl;
  let m;
  while ((m = anchorRe.exec(html)) !== null) {
    const rawHref = m[2] ?? m[3] ?? m[4] ?? '';
    if (!/wavespestcontrol\.com/i.test(rawHref)) continue;
    const href = normalizeComparableUrl(rawHref);
    if (!matches(href, expectedTarget)) continue;
    const attrs = `${m[1]} ${m[5]}`;
    const relMatch = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
    const rel = relMatch ? String(relMatch[1] ?? relMatch[2] ?? relMatch[3] ?? '').toLowerCase() : '';
    const isDofollow = !/\bnofollow\b|\bugc\b|\bsponsored\b/.test(rel);
    const anchorText = m[6].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 300);
    return { found: true, isDofollow, anchorText: anchorText || null };
  }
  return { found: false };
}

// Best-effort crawl: does liveUrl contain an <a> to wavespestcontrol.com, and is it
// dofollow? Goes through contact-finder's SSRF-pinned fetcher (private-IP lookup
// guard + per-hop redirect revalidation): live_url / source_url values come from
// operators, Hermes and DataForSEO — never trust them with a plain fetch.
// Returns { found, isDofollow?, anchorText?, status, blocked, truncated, error } so
// callers can tell a page that is gone (4xx) from a page that dropped the link
// (2xx, complete body, not found); a truncated body never proves absence.
async function crawlForLink(liveUrl, targetPage, { fetchPageFn, exact = false } = {}) {
  const expectedTarget = normalizeComparableUrl(targetPage);
  if (!expectedTarget) return { found: false, status: 0, blocked: false, truncated: false, error: 'no_target' };
  const fetchPage = fetchPageFn || require('./contact-finder').fetchPage;
  const page = await fetchPage(liveUrl, { timeoutMs: 12000 });
  if (!page || !page.html || !String(page.html).trim()) {
    // No body at all. A 2xx with nothing in it (204, blank 200) proves nothing
    // about the link — report it unverifiable, never "not found on the page".
    const status = page ? page.status : 0;
    const empty2xx = !!page && status >= 200 && status < 300 && !page.blocked;
    return {
      found: false, status, blocked: !!(page && page.blocked), truncated: !!(page && page.truncated),
      ...(empty2xx ? { unverifiable: 'empty' } : {}),
      error: page ? page.error : 'fetch_failed',
    };
  }
  const kind = classifyPageBody(page.html, page.contentType);
  if (kind !== 'html') {
    // Unparseable or interstitial response: report it as such, never as "not found on the page".
    return { found: false, status: page.status, blocked: false, truncated: !!page.truncated, unverifiable: kind, error: null };
  }
  return { ...findLinkInHtml(page.html, targetPage, { exact }), status: page.status, blocked: false, truncated: !!page.truncated, error: null };
}

// Apply a live transition + fire indexing for a confirmed link. `discoveredUrl`
// is set only by the domain reconcile, which learns the real URL on approval.
// `dofollowConfirmed` is true only when a crawl parsed the rel attribute — the
// DataForSEO reconcile paths leave it false so pushForIndexing crawl-confirms
// before spending an Omega credit.
async function markLive(prospect, { isDofollow, anchorText, backlinkId, discoveredUrl, dofollowConfirmed = false }, now) {
  const liveUrl = discoveredUrl || prospect.live_url;
  const urlChanged = !!discoveredUrl && discoveredUrl !== prospect.live_url;
  const patch = {
    is_dofollow: isDofollow,
    anchor_text: anchorText || prospect.anchor_text,
    last_live_check: now,
    updated_at: now,
  };
  if (backlinkId) patch.backlink_id = backlinkId;
  if (discoveredUrl) patch.live_url = discoveredUrl;
  // A moved/replacement URL has its OWN (unknown) index state. A row that was
  // 'indexed' at the OLD url must re-enter the index flow for the new page — never
  // inherit the old verdict (which also kept pushForIndexing's already-indexed
  // guard from submitting the new URL).
  if (urlChanged) {
    patch.status = 'live';
    patch.indexing_status = 'not_checked';
  } else if (!['live', 'indexed'].includes(prospect.status)) {
    patch.status = 'live';
  }
  if (!prospect.first_live_at) patch.first_live_at = now;
  if (!prospect.placement_date) patch.placement_date = etDateString();
  // Clear the pending marker IN PLACE (jsonb delete on the live column) — never a
  // snapshot write — so a concurrent run's omega_* dedupe keys aren't erased.
  if (parseQuality(prospect.quality_signals).pending) {
    patch.quality_signals = db.raw("quality_signals - 'pending'");
  }
  // An un-pitched 'prospect' (e.g. a lost-link recovery row enrolled here via
  // live_url) is promoted with the SAME unsent-state guard as
  // resolveRecoveredLink: only none/drafted + never sent. A parked draft is
  // withdrawn; a row whose send is in flight ('sending') or already sent is left
  // to the send finalizer / operator reconciliation — a 0-row update here means
  // exactly that, and the row is not touched.
  // Promotion releases a Hermes lease into a NON-claimable state (live), so
  // the placement follows a superseded / changed acquisition path in the SAME
  // transaction (registry.settleRetiredPlacements) — claim-time settlement
  // never gets another chance on a live row.
  const n = await db.transaction(async (trx) => {
    let q = trx('seo_link_prospects').where({ id: prospect.id });
    if (prospect.status === 'prospect') {
      q = q.where({ status: 'prospect' })
        .whereRaw("COALESCE(outreach_status, 'none') IN ('none', 'drafted')")
        .whereNull('outreach_sent_at');
      Object.assign(patch, { claimed_at: null, claimed_by: null, outreach_status: 'none', outreach_send_token: null });
    }
    const updated = await q.update(patch);
    if (updated && prospect.status === 'prospect') await require('./link-registry').settleRetiredPlacements(trx, { prospectIds: [prospect.id], now });
    return updated;
  });
  if (!n) {
    logger.info(`[link-verifier] ${prospect.id} (${prospect.target_domain}) link is live but the row is mid-send — left for reconciliation`);
    return 'pending';
  }
  // Hand pushForIndexing the POST-patch view so its already-indexed guard and URL
  // dedupe see the reset state, not the stale snapshot. (omega_* still read from
  // its own atomic claim against the live column.)
  const updated = {
    ...prospect,
    live_url: liveUrl,
    status: patch.status || prospect.status,
    indexing_status: patch.indexing_status !== undefined ? patch.indexing_status : prospect.indexing_status,
  };
  await pushForIndexing(updated, liveUrl, isDofollow, now, { dofollowConfirmed });
  return 'live';
}

// Same rule as backlink-monitor's verifyLoss: only a page that is gone (404/410)
// or that rendered a COMPLETE HTML body without our link (2xx, not truncated,
// not a challenge/non-HTML/empty body) proves the link is absent. 403/429/5xx,
// redirect budget, truncation past the body cap, DNS/TLS/timeouts and
// SSRF-blocked hosts prove nothing.
function crawlProvesAbsence(crawl) {
  if (!crawl || crawl.found) return false;
  const status = Number(crawl.status) || 0;
  if (status === 404 || status === 410) return true;
  return status >= 200 && status < 300 && !crawl.truncated && !crawl.blocked && !crawl.unverifiable && !crawl.error;
}

async function verifyOne(prospect) {
  const now = new Date();
  const wasLive = ['live', 'indexed'].includes(prospect.status);
  // A live/indexed row is demoted only on definitive evidence. With no live_url
  // there is no page to crawl, so the domain reconcile alone decides (as before).
  let crawlDefinitive = !prospect.live_url;

  // 1 & 2 need a known live_url. Pending placements (null live_url) skip straight
  // to the domain reconcile below.
  if (prospect.live_url) {
    // 1. Profile reconcile (free, ACTIVE backlinks only). DataForSEO dofollow is
    // advisory here — pushForIndexing crawl-confirms before any paid submit.
    const link = await reconcileFromProfile(prospect);
    if (link) {
      return markLive(prospect, {
        isDofollow: link.is_dofollow, anchorText: link.anchor_text, backlinkId: link.id,
      }, now);
    }

    // 2. Crawl fallback — fresh links, or a moved/false-lost page. The crawl parses
    // the real rel attribute, so its dofollow verdict is authoritative.
    let crawl;
    try { crawl = await crawlForLink(prospect.live_url, expectedTargetUrl(prospect)); }
    catch (err) { crawl = { found: false, status: 0, error: err.message }; }
    if (crawl.found) {
      return markLive(prospect, {
        isDofollow: crawl.isDofollow, anchorText: crawl.anchorText, dofollowConfirmed: true,
      }, now);
    }
    crawlDefinitive = crawlProvesAbsence(crawl);
  }

  // 3. Domain reconcile — covers pending placements with no known live_url, a
  // moved/renamed profile on the same domain, and fresh links DataForSEO has now
  // indexed under a URL we didn't predict (ACTIVE only).
  const byDom = await reconcileByDomain(prospect);
  if (byDom) {
    return markLive(prospect, {
      isDofollow: byDom.is_dofollow, anchorText: byDom.anchor_text,
      backlinkId: byDom.id, discoveredUrl: byDom.source_url,
    }, now);
  }

  // Not found active anywhere. Regression if it used to be live AND the crawl
  // was definitive; an unverifiable crawl (blocked, truncated, non-HTML, error)
  // keeps the row as it was — a temporary DataForSEO absence plus a crawl that
  // could not read the page is not a loss.
  if (wasLive && crawlDefinitive) {
    await db('seo_link_prospects').where({ id: prospect.id }).update({
      status: 'lost', last_live_check: now, updated_at: now,
    });
    return 'lost';
  }
  await db('seo_link_prospects').where({ id: prospect.id }).update({ last_live_check: now, updated_at: now });
  return wasLive ? 'unverified' : 'pending';
}

async function run({ limit = 200 } = {}) {
  // Scan anything with a known live_url (to confirm/recheck/detect loss) PLUS any
  // 'placed' row even without one — those are pending submissions awaiting the
  // domain reconcile. Unworked 'prospect' rows and 'rejected' are excluded.
  const prospects = await db('seo_link_prospects')
    .where((b) => b.whereNotNull('live_url').orWhere('status', 'placed'))
    .whereNotIn('status', ['rejected'])
    .orderByRaw('last_live_check NULLS FIRST')
    .limit(limit);

  let live = 0, lost = 0, pending = 0, unverified = 0;
  for (const p of prospects) {
    try {
      const r = await verifyOne(p);
      if (r === 'live') live++;
      else if (r === 'lost') lost++;
      else if (r === 'unverified') unverified++;
      else pending++;
    } catch (err) {
      logger.error(`[link-verifier] ${p.id} (${p.target_domain}) failed: ${err.message}`);
    }
  }
  logger.info(`[link-verifier] checked ${prospects.length}: ${live} live, ${lost} lost, ${pending} pending, ${unverified} unverified`);
  return { checked: prospects.length, live, lost, pending, unverified };
}

module.exports = { run, verifyOne, crawlForLink, findLinkInHtml, matchesExactTargetUrl, classifyPageBody, crawlProvesAbsence, reconcileByDomain, reconcileOutreach, outreachMatch, pushForIndexing, markLive };
module.exports._test = {
  backlinkTargetsProspect, matchesTargetUrl, normalizeComparableUrl, SOURCE_URL_COMPARABLE_SQL, comparableUrlSql, canonicalLinkUrl, canonicalLinkUrlSql,
  omegaUrlKey, omegaUrlKeySql,
  comparableDomain, parseQuality, expectedTargetUrl,
  comparableFirstSeen, placementFloorEt, firstSeenOnOrAfter,
};
