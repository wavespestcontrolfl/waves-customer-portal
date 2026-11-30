const db = require('../../models/db');
const logger = require('../logger');
const dataforseo = require('./dataforseo');
const { etDateString, addETDays } = require('../../utils/datetime-et');

const TOXIC_DOMAINS = /casino|poker|pharma|pills|crypto|bitcoin|adult|xxx|gambling|cheap-/i;
const SPAM_TLDS = /\.xyz$|\.top$|\.buzz$|\.click$|\.site$|\.online$|\.website$|\.space$|\.shop$|\.store$/i;

// Loss verification knobs. A link must be absent from MISS_THRESHOLD consecutive
// complete scans AND fail an HTTP re-verify before it is marked lost; a source
// page that returns no HTTP status at all gets UNREACHABLE_THRESHOLD misses.
const MISS_THRESHOLD = 2;
const UNREACHABLE_THRESHOLD = 4;
const VERIFY_CAP = 300;
const VERIFY_CONCURRENCY = 5;
// Link types that never earn a bell or a recovery prospect when they drop.
const NON_EDITORIAL_TYPES = new Set(['directory', 'citation', 'social', 'comment', 'forum']);
// Waves-owned properties — losing a self-link is not a loss to chase. Seeded from
// the canonical marketing fleet (hub + spokes); BACKLINK_OWNED_DOMAINS extends it
// with comma-separated bare hosts (e.g. a newsletter host).
const { SPOKE_SITE_KEYS } = require('../content-astro/spoke-sites');
const OWNED_DOMAINS = new Set([
  ...SPOKE_SITE_KEYS,
  ...String(process.env.BACKLINK_OWNED_DOMAINS || '').split(','),
].map(d => String(d || '').trim().toLowerCase().replace(/^www\./, '')).filter(Boolean));

function comparableDomain(d) {
  return String(d || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^(www|mail)\./, '').replace(/[/:].*$/, '');
}

async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) { const cur = idx++; out[cur] = await fn(items[cur], cur); }
  });
  await Promise.all(workers);
  return out;
}

class BacklinkMonitor {
  /**
   * Weekly inbound scan.
   *
   * Loss is a VERIFIED state, not "DataForSEO didn't list it this week":
   *   1. a link absent from a complete scan gets miss_count += 1;
   *   2. at MISS_THRESHOLD consecutive misses the source page is fetched and
   *      parsed (same crawler the outbound verifier uses);
   *   3. only a crawl that finds no dofollow/nofollow link at all flips the row
   *      to lost, stamped with lost_at + lost_reason (page_gone|link_removed|
   *      unreachable). A crawl that still finds the link resets the miss
   *      counter (DataForSEO index churn — the Aug 2026 audit found ~half of
   *      all "lost" rows were still live).
   *
   * rel changes (dofollow → nofollow/sponsored and back) are recorded as
   * seo_backlink_events, never as a loss: the fetch is no longer dofollow-only,
   * so a flipped link keeps its row instead of vanishing from the scan.
   */
  async scan(opts = {}) {
    // Single-flight: the weekly cron, the admin Scan button and the strategist's
    // scan_backlinks tool can overlap; two concurrent scans would each count a
    // miss, verify and alert on the same rows. Postgres advisory lock via the
    // shared cron-lock helper — a skipped caller gets { skipped, reason }.
    const exclusive = opts.exclusive || require('../../utils/cron-lock').runExclusive;
    return exclusive('backlink-scan', () => this.scanExclusive(opts), { recordHealth: false });
  }

  async scanExclusive({ crawlFn, recoveryFn, alertFn, snapshot = false, now = new Date(), pageSize = 1000 } = {}) {
    logger.info('Backlink scan starting...');
    const PAGE = pageSize;
    // Page until DataForSEO's total_count is reached. The cap is a runaway
    // guard only (50k links ≈ 50× the current profile); hitting it is logged and
    // leaves scanComplete=false so loss detection is skipped, never guessed.
    const MAX_PAGES = 50;
    const links = [];
    let totalCount = 0;
    let pagesOk = true;

    let gotResult = false;
    let searchAfterToken = null;

    for (let page = 0; page < MAX_PAGES; page++) {
      // search_after_token paging: DataForSEO caps plain offsets at 20,000, so a
      // token chain is the only way past ~21 pages.
      const data = await dataforseo.getBacklinks('wavespestcontrol.com', PAGE, searchAfterToken ? { dofollowOnly: false, searchAfterToken } : { dofollowOnly: false });
      const result = data?.tasks?.[0]?.result?.[0];
      // A missing/invalid result (API error, null) is NOT the same as a valid
      // empty page: the former aborts, the latter is a complete scan.
      if (!Array.isArray(result?.items)) { pagesOk = false; break; }
      gotResult = true;
      links.push(...result.items);
      totalCount = Number(result.total_count) || links.length;
      if (result.items.length < PAGE || links.length >= totalCount) break;
      searchAfterToken = result.search_after_token || null;
      if (!searchAfterToken) { pagesOk = false; logger.warn(`Backlink scan: no search_after_token at ${links.length}/${totalCount} — cannot page further, loss detection skipped`); break; }
      if (page === MAX_PAGES - 1) { pagesOk = false; logger.warn(`Backlink scan: page cap ${MAX_PAGES} reached at ${links.length}/${totalCount} — loss detection will be skipped`); }
    }

    if (!gotResult) {
      logger.warn('No backlink data returned');
      return { scanned: 0, scanComplete: false };
    }
    const scanComplete = pagesOk && links.length >= totalCount;
    const today = etDateString(now);

    // Link identity is CANONICAL, not the raw spelling: DataForSEO re-reports the
    // same link as http→https, ±www, ±trailing slash, ±tracking query on our
    // page. Keyed raw, every respelling inserted a second row while the old one
    // survived its crawl through the redirect — both active forever, inflating
    // totals, snapshots and velocity. Source = canonical link URL (scheme/www/
    // slash dropped, host lower-cased, path case KEPT — /Post ≠ /post); target =
    // the same minus query/fragment (our page, utm irrelevant).
    const { canonicalLinkUrl } = require('./link-prospect-verifier')._test;
    const canonicalTarget = (u) => canonicalLinkUrl(String(u || '').split('#')[0].split('?')[0]);
    const linkKey = (source, target) => `${canonicalLinkUrl(source)}::${canonicalTarget(target)}`;
    // Query/fragment stripped FIRST, then the canonical normalization (which
    // ends with the trailing-slash strip) — the same order as canonicalTarget(),
    // so '/page/?utm=x' is '/page' on both sides.
    // `\?` = a literal question mark to knex.raw (a bare `?` is a binding slot).

    // ONE load of the table (≈ a couple thousand rows), keyed canonically in
    // memory: the per-item lookup below resolves against this map. Two
    // regex-normalized comparisons over seo_backlinks per DataForSEO item (no
    // functional index) is O(items × rows) — a 50k-link profile could not
    // finish the weekly scan. The map is kept current as the loop inserts /
    // moves rows, so a spelling reported twice in one feed resolves to the
    // same row.
    const allRows = await db('seo_backlinks')
      .select('id', 'source_url', 'target_url', 'source_domain', 'domain_rating', 'anchor_text', 'miss_count', 'is_dofollow', 'severity', 'link_type', 'status', 'lost_reason', 'last_checked', 'discovery_source');
    const rowsByKey = new Map();
    const indexRow = (l) => {
      const k = linkKey(l.source_url, l.target_url);
      if (!rowsByKey.has(k)) rowsByKey.set(k, []);
      rowsByKey.get(k).push(l);
    };
    // A 'merged' twin is never a lookup target: its spelling resolves to the
    // survivor under the same canonical key, so a later report of the retired
    // spelling can not flip the twin back to active and retire the survivor.
    for (const l of allRows) if (l.status !== 'merged') indexRow(l);
    // Canonical lookup; an exact-spelling row wins over a respelled twin so a
    // legacy duplicate pair is never collapsed onto the wrong row; otherwise the
    // most recently checked row (the same order the SQL lookup used).
    const findExisting = (link) => {
      const group = rowsByKey.get(linkKey(link.url_from, link.url_to));
      if (!group || !group.length) return null;
      const exact = group.find(r => r.source_url === link.url_from && r.target_url === link.url_to);
      if (exact) return exact;
      return group.slice().sort((a, b) => String(b.last_checked || '').localeCompare(String(a.last_checked || '')))[0];
    };

    // Active link map with canonical keys BEFORE processing (a key may hold
    // several rows — legacy respelled duplicates — all seen together). Scan-
    // tracked rows only: a GSC-export row is excluded from loss detection.
    const activeLinks = allRows.filter(l => (l.status || 'active') === 'active' && (l.discovery_source == null || l.discovery_source === 'dataforseo'));
    const activeMap = new Map();
    for (const l of activeLinks) {
      const k = linkKey(l.source_url, l.target_url);
      if (!activeMap.has(k)) activeMap.set(k, []);
      activeMap.get(k).push(l);
    }
    const seenKeys = new Set();

    let newCritical = 0, scanned = 0, relChanges = 0, recovered = 0, unresolvedRecoveries = 0, respelled = 0, merged = 0;

    for (const link of links) {
      const toxicity = this.scoreToxicity(link);
      seenKeys.add(linkKey(link.url_from, link.url_to));
      const isDofollow = link.dofollow !== false;

      const existing = findExisting(link);
      const record = {
        source_url: link.url_from, source_domain: link.domain_from, target_url: link.url_to,
        anchor_text: link.anchor, domain_rating: link.domain_from_rank,
        toxicity_score: toxicity.score, toxicity_reasons: JSON.stringify(toxicity.reasons),
        severity: toxicity.severity, last_checked: today, last_seen: today,
        is_dofollow: isDofollow, miss_count: 0,
        discovery_source: 'dataforseo',
      };

      if (existing) {
        const newStatus = existing.status === 'disavowed' ? 'disavowed' : 'active';
        const patch = { ...record, status: newStatus, updated_at: now };
        const events = [];
        const wasLost = existing.status === 'lost';
        if (wasLost) {
          patch.lost_at = null; patch.lost_reason = null; patch.recovery_queued_at = null;
          events.push(['recovered', { previous_lost_reason: existing.lost_reason || null }]);
        }
        const relChanged = existing.is_dofollow != null && existing.is_dofollow !== isDofollow;
        if (relChanged) {
          events.push(['rel_changed', { from: existing.is_dofollow ? 'dofollow' : 'nofollow', to: isDofollow ? 'dofollow' : 'nofollow', source: 'dataforseo' }]);
        }
        // Same link, new spelling: the row MOVES to the reported spelling (the
        // patch carries source_url/target_url) and the ledger records it.
        if (existing.source_url !== link.url_from || existing.target_url !== link.url_to) {
          respelled++;
          events.push(['respelled', { from: { source_url: existing.source_url, target_url: existing.target_url }, to: { source_url: link.url_from, target_url: link.url_to } }]);
        }
        // Legacy twins: the pre-canonical scanner inserted one ACTIVE row per
        // spelling, and the canonical grouping above exempts the whole group
        // from missing-link handling while only the survivor is updated. Every
        // other active row under this identity is retired as 'merged' (ledgered
        // with the survivor's id) in the SAME transaction as the survivor's
        // update — never left active to inflate totals, snapshots, velocity.
        // Twins come from the FULL canonical group (rowsByKey), not the
        // scan-tracked activeMap: a GSC-import row spelled differently is just
        // as much a duplicate of this identity and would otherwise stay active.
        const key = linkKey(link.url_from, link.url_to);
        const twins = (rowsByKey.get(key) || []).filter(r => r.id !== existing.id && r.status === 'active');
        if (twins.length) activeMap.set(key, (activeMap.get(key) || []).filter(r => r.id === existing.id));
        const retireTwins = async (q) => {
          for (const t of twins) {
            await q('seo_backlinks').where('id', t.id).update({ status: 'merged', miss_count: 0, updated_at: now });
            await this.recordEvent(t.id, 'merged', { into: existing.id, source_url: t.source_url, target_url: t.target_url }, q);
            merged++;
          }
        };
        // The in-memory row follows the write (spelling, status, rel) so a second
        // report of the same identity in this feed resolves to the moved row.
        const syncRow = () => Object.assign(existing, { source_url: link.url_from, target_url: link.url_to, status: newStatus, is_dofollow: isDofollow, last_checked: today, lost_reason: wasLost ? null : existing.lost_reason });
        if (wasLost) {
          // The recovery prospect queued for this link (still un-pitched) is now
          // moot. Its closure and the row's lost→active flip (+ ledger row) are
          // ONE transaction: if either fails, both roll back — the row stays
          // lost (and unstamped) so the next scan retries, and the prospect is
          // never closed as live while the backlink is still recorded lost.
          try {
            const { resolveRecoveredLink } = require('./lost-link-recovery');
            await db.transaction(async (trx) => {
              await resolveRecoveredLink({ ...existing, source_url: link.url_from, source_domain: link.domain_from, target_url: link.url_to }, now, { trx });
              await this.transition(existing.id, patch, events, trx);
              await retireTwins(trx);
            });
          } catch (err) {
            unresolvedRecoveries++;
            logger.warn(`Backlink scan: recovery of ${link.domain_from} failed — row left lost for retry: ${err.message}`);
            scanned++;
            continue;
          }
          recovered++;
          if (relChanged) relChanges++;
          syncRow();
        } else if (events.length || twins.length) {
          if (relChanged) relChanges++;
          await db.transaction(async (trx) => {
            await this.transition(existing.id, patch, events, trx);
            await retireTwins(trx);
          });
          syncRow();
        } else {
          await db('seo_backlinks').where('id', existing.id).update(patch);
          syncRow();
        }
        if (twins.length) {
          const twinIds = new Set(twins.map(t => t.id));
          for (const t of twins) t.status = 'merged';
          rowsByKey.set(key, (rowsByKey.get(key) || []).filter(r => !twinIds.has(r.id)));
        }
      } else {
        record.first_seen = today;
        record.status = 'active';
        const [ins] = await db('seo_backlinks').insert(record).returning('id');
        indexRow({ ...record, id: ins && typeof ins === 'object' ? ins.id : ins });
        if (toxicity.severity === 'critical') newCritical++;
      }
      scanned++;
    }

    // Loss detection — ONLY when scan is complete (fetched < limit)
    let lostLinks = [];
    let missed = 0, verifiedLive = 0, unverified = 0;
    let lostDomains = [];
    let evaluated = []; // every lost row (new + owed) whose recovery was evaluated this scan

    if (scanComplete) {
      const missing = [...activeMap.keys()].filter(k => !seenKeys.has(k)).flatMap(k => activeMap.get(k) || []);
      missed = missing.length;
      const firstMiss = missing.filter(l => (l.miss_count || 0) + 1 < MISS_THRESHOLD);
      const candidates = missing.filter(l => (l.miss_count || 0) + 1 >= MISS_THRESHOLD);

      if (firstMiss.length) {
        await db('seo_backlinks').whereIn('id', firstMiss.map(l => l.id)).increment('miss_count', 1);
      }
      if (candidates.length > VERIFY_CAP) {
        logger.warn(`Backlink scan: ${candidates.length} loss candidates, verifying first ${VERIFY_CAP} (rest carried to next scan)`);
      }
      // Longest-waiting first: carried rows gain a miss each scan, so ordering by
      // miss_count (id as the stable tie-break) guarantees every candidate is
      // eventually verified — DB order would let a stable front group that keeps
      // surviving its crawl starve the tail forever.
      candidates.sort((a, b) => ((b.miss_count || 0) - (a.miss_count || 0)) || String(a.id).localeCompare(String(b.id)));
      const toVerify = candidates.slice(0, VERIFY_CAP);
      const carried = candidates.slice(VERIFY_CAP);
      if (carried.length) {
        await db('seo_backlinks').whereIn('id', carried.map(l => l.id)).increment('miss_count', 1);
      }

      const verdicts = await mapPool(toVerify, VERIFY_CONCURRENCY, (l) => this.verifyLoss(l, { crawlFn }));
      for (let i = 0; i < toVerify.length; i++) {
        const l = toVerify[i];
        const v = verdicts[i];
        if (v.outcome === 'live') {
          verifiedLive++;
          const patch = { miss_count: 0, last_seen: today, updated_at: now };
          const events = [];
          if (l.is_dofollow != null && l.is_dofollow !== v.isDofollow) {
            relChanges++;
            patch.is_dofollow = v.isDofollow;
            events.push(['rel_changed', { from: l.is_dofollow ? 'dofollow' : 'nofollow', to: v.isDofollow ? 'dofollow' : 'nofollow', source: 'crawl' }]);
          }
          events.push(['verify_survived', { misses: (l.miss_count || 0) + 1, status: v.status || null }]);
          await this.transition(l.id, patch, events);
        } else if (v.outcome === 'lost') {
          lostLinks.push({ ...l, lost_reason: v.reason });
          await this.transition(l.id, {
            status: 'lost', lost_at: now, lost_reason: v.reason, miss_count: (l.miss_count || 0) + 1, updated_at: now,
          }, [['lost', { reason: v.reason, status: v.status || null, error: v.error || null, misses: (l.miss_count || 0) + 1 }]]);
        } else {
          // unreachable but not yet past the patience window — keep counting
          unverified++;
          await db('seo_backlinks').where('id', l.id).increment('miss_count', 1);
        }
      }

      // Recovery is owed for every verified loss until it has been evaluated —
      // this scan's new losses PLUS earlier ones whose queueing errored (scorer /
      // contact / DB hiccup) and were left un-stamped. The ALERT is owed
      // independently: a row whose recovery settled (stamped) but whose bell
      // never rang — send failed, no sender configured — has neither a
      // 'loss_alerted' nor a 'loss_alert_skipped' ledger row and is swept back
      // in until one is written. Both stamps are in the ledger, so the two
      // obligations can not mask each other.
      // Ledger checks are scoped to the CURRENT loss episode (events at/after
      // the row's lost_at): the history is append-only, so a link that was
      // alerted, recovered and is now verified lost again must ring again.
      const ALERT_LEDGERED_SQL = "EXISTS (SELECT 1 FROM seo_backlink_events e WHERE e.backlink_id = seo_backlinks.id AND e.event_type IN ('loss_alerted', 'loss_alert_skipped') AND e.created_at >= COALESCE(seo_backlinks.lost_at, e.created_at))";
      const owed = await db('seo_backlinks')
        .where('status', 'lost')
        .where((qb) => qb.whereNull('recovery_queued_at').orWhereRaw(`NOT ${ALERT_LEDGERED_SQL}`))
        .whereIn('lost_reason', ['page_gone', 'link_removed'])
        .where((qb) => qb.whereNull('discovery_source').orWhere('discovery_source', 'dataforseo'))
        .whereRaw("lost_at > now() - interval '90 days'")
        .whereNotIn('id', lostLinks.map(l => l.id).concat(['00000000-0000-0000-0000-000000000000']))
        .select('id', 'source_url', 'target_url', 'source_domain', 'domain_rating', 'anchor_text', 'severity', 'link_type', 'lost_reason');
      if (owed.length) logger.info(`Backlink scan: ${owed.length} earlier verified loss(es) still owed a recovery evaluation`);
      // The 90-day window is a bound on outreach relevance, not a silent drop:
      // an unevaluated loss that ages past it (queue kept erroring, or deferred
      // behind a sibling link that stayed up) gets an explicit TERMINAL verdict
      // — stamped + ledgered as aged out — so nothing sits owed forever.
      // Both obligations expire EXPLICITLY at the window's edge — recovery
      // (stamp + 'recovery_aged_out') and the alert ('loss_alert_skipped',
      // reason aged_out) — so a row whose bell kept failing never just drops
      // out of the owed query with nothing in the ledger.
      const aged = await db('seo_backlinks')
        .where('status', 'lost')
        .where((qb) => qb.whereNull('recovery_queued_at').orWhereRaw(`NOT ${ALERT_LEDGERED_SQL}`))
        .where((qb) => qb.whereNull('discovery_source').orWhere('discovery_source', 'dataforseo'))
        .whereRaw("lost_at <= now() - interval '90 days'")
        .select('id', 'recovery_queued_at', db.raw(`${ALERT_LEDGERED_SQL} AS alert_ledgered`));
      if (aged.length) {
        await db.transaction(async (trx) => {
          const recoveryUnstamped = aged.filter(a => !a.recovery_queued_at).map(a => a.id);
          if (recoveryUnstamped.length) await trx('seo_backlinks').whereIn('id', recoveryUnstamped).update({ recovery_queued_at: now });
          for (const a of aged) {
            if (!a.recovery_queued_at) await this.recordEvent(a.id, 'recovery_aged_out', { after_days: 90 }, trx);
            if (!a.alert_ledgered) await this.recordEvent(a.id, 'loss_alert_skipped', { reason: 'aged_out', after_days: 90 }, trx);
          }
        });
        logger.info(`Backlink scan: ${aged.length} loss(es) older than 90 days aged out (recovery and/or alert obligations closed in the ledger)`);
      }
      const rollup = await this.domainLevelLosses(lostLinks.concat(owed));
      lostDomains = rollup.filter(d => !d.stillLinking);
      // Stamping (recovery_queued_at) is a DOMAIN-level terminal verdict:
      //   - domain still has a live link → rows stay unstamped (deferred); the
      //     owed sweep re-aggregates them when the last link goes
      //   - domain at zero, not alertable (directory / low DR / owned / toxic /
      //     unreachable) → stamped now
      //   - domain at zero, alertable → stamped after queueLostDomains reports a
      //     terminal outcome below
      evaluated = lostLinks.concat(owed);
      const verdict = new Map(rollup.map(d => [d.domain, d]));
      const settled = evaluated.filter(l => { const v = verdict.get(comparableDomain(l.source_domain)); return v && !v.stillLinking && !v.alertable; }).map(l => l.id);
      if (settled.length) {
        // Terminal for BOTH obligations: no recovery (stamp) and no bell
        // ('loss_alert_skipped' — the domain was evaluated not alertable), so
        // the owed sweep never re-evaluates these rows.
        await db.transaction(async (trx) => {
          await trx('seo_backlinks').whereIn('id', settled).update({ recovery_queued_at: now });
          for (const id of settled) await this.recordEvent(id, 'loss_alert_skipped', { reason: 'domain not alertable' }, trx);
        });
      }
    } else {
      logger.info(`Backlink scan partial (${links.length}/${totalCount}) — loss detection skipped`);
    }

    // Alert on new critical toxic links
    // Was an internal text to the owner's phone, silenced since 2026-09
    // (services/owner-alerts.js). One row per day.
    if (newCritical > 0 && process.env.NODE_ENV === 'production') {
      await require('../owner-alerts').recordOwnerAlert('seo-toxic-links', {
        action: 'review new toxic backlinks',
        why: `${newCritical} new toxic backlink${newCritical === 1 ? '' : 's'} point at the main site.`,
        subject: { type: 'check', id: 'seo-toxic-links' },
        text: `${newCritical} new toxic backlink(s) detected for wavespestcontrol.com. Review in /admin/seo → Backlinks`,
        link: '/admin/seo',
        dedupeKey: `owner-alert:seo-toxic-links:${etDateString()}`,
      });
    }

    // Alert on VERIFIED referring-domain losses only (DR>=30, non-directory) —
    // a rotated directory page or an index-churn miss is not worth a bell.
    const alertable = lostDomains.filter(d => d.alertable);
    // …and only ONCE per loss, DURABLY: a domain rings when any of its evaluated
    // lost rows has no 'loss_alerted' ledger row yet, and the rows are stamped
    // only after the send succeeds. Derived from the ledger, not from this
    // invocation's in-memory list: a row committed lost by a scan that then
    // threw (before ringing) comes back through the owed sweep and still rings;
    // a domain re-swept purely because its recovery queueing errored (already
    // rung) does not. A domain that was still linking when first evaluated
    // rings when its last link goes.
    const alertNow = [];
    let unrungIds = [];
    if (scanComplete && alertable.length) {
      const alertableDomains = new Set(alertable.map(d => d.domain));
      const rowsOnAlertable = evaluated.filter(l => alertableDomains.has(comparableDomain(l.source_domain)));
      // Current loss episode only (see ALERT_LEDGERED_SQL): an alert stamped
      // before this row's lost_at belongs to an earlier loss that recovered.
      const rung = new Set((await db('seo_backlink_events')
        .whereIn('backlink_id', rowsOnAlertable.map(l => l.id).concat(['00000000-0000-0000-0000-000000000000']))
        .where('event_type', 'loss_alerted')
        .whereRaw('seo_backlink_events.created_at >= COALESCE((SELECT b.lost_at FROM seo_backlinks b WHERE b.id = seo_backlink_events.backlink_id), seo_backlink_events.created_at)')
        .select('backlink_id')).map(e => e.backlink_id));
      const unrung = rowsOnAlertable.filter(l => !rung.has(l.id));
      const unrungDomains = new Set(unrung.map(l => comparableDomain(l.source_domain)));
      alertNow.push(...alertable.filter(d => unrungDomains.has(d.domain)));
      unrungIds = unrung.map(l => l.id);
    }
    let alerted = 0;
    if (alertNow.length > 0) {
      const names = alertNow.slice(0, 3).map(d => `${d.domain} DR${d.domain_rating} (${d.lost_reason})`).join(', ');
      const message = `⚠️ ${alertNow.length} referring domain(s) lost — verified by crawl: ${names}. Review in /admin/seo → Backlinks`;
      // The DURABLE alert is the admin bell (notifications row), written in ONE
      // transaction with the 'loss_alerted' ledger stamps: either both land or
      // neither, so a ledger failure can never leave a delivered alert unstamped
      // (re-rung next week) and a bell failure never stamps rows nobody saw.
      // The SMS is an out-of-band copy sent AFTER commit — best effort, never
      // retried (the bell is the record), and an SMS failure is logged by code
      // only: a Twilio message can carry the destination number (PII rule).
      let bellOk = false;
      try {
        await db.transaction(async (trx) => {
          const NotificationService = require('../notification-service');
          // bell: true = explicit site-level tag, wins over GATE_ADMIN_BELL_POLICY's
          // category allowlist ('system' is not on it). A suppression sentinel
          // ({ suppressed }) is NOT a delivered alert: treat it as failure so
          // nothing is stamped and the next scan tries again.
          const created = await NotificationService.create({
            recipientType: 'admin', category: 'system', title: 'Referring domain(s) lost', body: message, link: '/admin/seo',
            metadata: { lane: 'backlink_loss', domains: alertNow.map(d => d.domain), backlinkIds: unrungIds },
            bell: true,
            connection: trx,
          });
          if (!created || created.suppressed || !created.id) throw new Error(created && created.suppressed ? 'admin notification suppressed' : 'admin notification insert failed');
          for (const id of unrungIds) await this.recordEvent(id, 'loss_alerted', { domains: alertNow.length, notification_id: created.id || null }, trx);
        });
        bellOk = true;
        alerted = alertNow.length;
      } catch (err) {
        logger.warn(`Backlink scan: loss alert not recorded (rows left unrung for the next scan): ${err.message}`);
      }
      const send = alertFn || (process.env.NODE_ENV === 'production' && process.env.ADAM_PHONE
        // allowOwnerSms: an owner-phone internal_alert is otherwise redirected into
        // the admin bell — which this scan just wrote itself.
        ? (msg) => require('../twilio').sendSMS(process.env.ADAM_PHONE, msg, { messageType: 'internal_alert', link: '/admin/seo', allowOwnerSms: true })
        : null);
      if (bellOk && send) {
        try { await send(message); }
        catch (err) { logger.warn(`Backlink scan: loss alert SMS copy failed (bell recorded; code=${(err && (err.code || err.name)) || 'unknown'})`); }
      }
    }

    // Reacquisition: a verified domain-level loss worth having back goes onto the
    // Link Building board so the outreach drafter picks it up.
    let recoveryQueued = 0;
    if (alertable.length) {
      try {
        const recovery = recoveryFn || require('./lost-link-recovery').queueLostDomains;
        const r = await recovery(alertable);
        recoveryQueued = r?.queued || 0;
        // Stamp every loss whose domain reached a terminal outcome; 'error' and
        // 'deferred' (stale live board row) rows stay unstamped and are swept
        // again next scan.
        const terminal = new Set((r?.results || []).filter(x => !['error', 'deferred'].includes(x.outcome)).map(x => x.domain));
        // every lost row on a settled domain, not just the representative — else
        // the sibling rows would be swept and re-evaluated on every scan
        const ids = evaluated.filter(l => terminal.has(comparableDomain(l.source_domain))).map(l => l.id);
        if (ids.length) await db('seo_backlinks').whereIn('id', ids).update({ recovery_queued_at: now });
      } catch (err) {
        logger.warn(`Backlink scan: lost-link recovery failed: ${err.message}`);
      }
    }

    // Trend snapshot only after a COMPLETE scan, inside the same exclusive
    // section — never stamp a partial or overlapping scan as the day's numbers.
    // A requested snapshot that fails is reported, not swallowed: the result
    // carries snapshotOk=false + the error so the cron log and the admin
    // Scan button both show it instead of a false "done".
    let outreachReconciliation = null;
    if (scanComplete && require('../../config/feature-gates').isEnabled('linkAuthority')) {
      try { outreachReconciliation = await require('./link-prospect-verifier').reconcileOutreach({ now }); }
      catch (err) { outreachReconciliation = { error: err.message }; logger.error(`Outreach backlink reconciliation failed: ${err.message}`); }
    }
    let snapshotOk = null, snapshotError = null;
    if (snapshot && scanComplete) {
      try { await this.takeSnapshot(); snapshotOk = true; }
      catch (err) { snapshotOk = false; snapshotError = err.message; logger.error(`Backlink snapshot failed: ${err.message}`); }
    } else if (snapshot) {
      snapshotOk = false; snapshotError = 'scan incomplete — snapshot skipped';
    }

    logger.info(`Backlink scan: ${scanned} checked, ${newCritical} new critical, ${missed} missing, ${lostLinks.length} lost (verified), ${verifiedLive} survived crawl, ${unverified} unreachable, ${relChanges} rel changes, ${respelled} respelled, ${merged} twins merged, ${recovered} recovered, ${lostDomains.length} domains lost, ${recoveryQueued} queued for recovery (scanComplete: ${scanComplete})`);
    return {
      scanned, newCritical, scanComplete, missed, outreachReconciliation,
      lostCount: lostLinks.length, verifiedLive, unverified, relChanges, respelled, merged, recovered, unresolvedRecoveries,
      lostDomains: lostDomains.length, highValueLost: alertable.length, alertedNew: alertNow.length, alerted, recoveryQueued,
      ...(snapshot ? { snapshotOk, snapshotError } : {}),
    };
  }

  /**
   * Fetch the source page and decide whether a twice-missed link is really gone.
   * Returns { outcome: 'live'|'lost'|'unverified', reason?, isDofollow?, status?, error? }.
   */
  async verifyLoss(link, { crawlFn } = {}) {
    const crawl = crawlFn || require('./link-prospect-verifier').crawlForLink;
    const target = String(link.target_url || '').split('#')[0].split('?')[0];
    let res;
    // exact: the lost link's own page must be present — a surviving link to a
    // descendant path (/service/article for a lost /service) does not count.
    try { res = await crawl(link.source_url, target, { exact: true }); }
    catch (err) { res = { found: false, error: err.message }; }

    if (res?.found) return { outcome: 'live', isDofollow: res.isDofollow !== false, status: res.status };
    const status = Number(res?.status) || 0;
    // Only definitive answers verify a loss: the page is gone (404/410) or the
    // page rendered fine without our link (2xx, COMPLETE HTML body). 403/429/5xx,
    // redirect loops, truncated bodies, bot-challenge/WAF interstitials, non-HTML
    // bodies, DNS/TLS/timeouts and SSRF-blocked hosts prove nothing — keep counting and call it 'unreachable' only after a
    // longer patience window.
    if (status === 404 || status === 410) return { outcome: 'lost', reason: 'page_gone', status };
    if (status >= 200 && status < 300 && !res?.truncated && !res?.unverifiable) return { outcome: 'lost', reason: 'link_removed', status };
    const error = res?.error || (res?.unverifiable ? `${res.unverifiable}_page` : res?.truncated ? 'truncated_body' : status ? `http_${status}` : null);
    if ((link.miss_count || 0) + 1 >= UNREACHABLE_THRESHOLD) return { outcome: 'lost', reason: 'unreachable', status: status || null, error };
    return { outcome: 'unverified', status: status || null, error };
  }

  /**
   * Roll verified link losses up to referring domains that now have NO active
   * link left, and flag the ones worth a bell / a recovery prospect.
   */
  async domainLevelLosses(lostLinks) {
    if (!lostLinks.length) return [];
    // Representative per domain: prefer the row that can make the domain
    // alertable (verified reason + editorial-ish type), then DR. domain_rating is
    // domain-level so ties are the norm — picking "first row" would let a
    // rotated directory page or an unreachable row mask a real editorial loss.
    // …and a NON-TOXIC row over a toxic sibling: toxicity is derived from the
    // representative alone, so a warning-severity link (e.g. a foreign-language
    // heuristic hit on one URL) must never out-rank a clean editorial loss and
    // silence the whole domain.
    const rank = (l) => {
      const type = l.link_type || this.classifyLinkType(l);
      return (['page_gone', 'link_removed'].includes(l.lost_reason) ? 2 : 0)
        + (NON_EDITORIAL_TYPES.has(type) ? 0 : 1)
        + (['critical', 'warning'].includes(l.severity) ? 0 : 0.5)
        + (l.domain_rating || 0) / 1000;
    };
    const byDomain = new Map();
    for (const l of lostLinks) {
      const domain = comparableDomain(l.source_domain);
      if (!domain) continue;
      const cur = byDomain.get(domain);
      if (!cur || rank(l) > rank(cur)) byDomain.set(domain, { ...l, domain });
    }
    const out = [];
    for (const [domain, best] of byDomain) {
      // Only scan-tracked rows count as survival: a GSC-export row is excluded
      // from loss detection by design, so it can never go lost and must not
      // stand as permanent proof the domain still links us.
      const stillActive = await db('seo_backlinks')
        .where('status', 'active')
        .where((qb) => qb.whereNull('discovery_source').orWhere('discovery_source', 'dataforseo'))
        .whereRaw("regexp_replace(lower(source_domain), '^(www|mail)\\.', '') = ?", [domain])
        .first('id');
      if (stillActive) {
        // Not a domain loss (yet). Reported so the caller DEFERS stamping these
        // rows: when the domain's last link goes they must be aggregated with
        // it, or a later non-editorial/unreachable sibling would mask them.
        out.push({ domain, backlink_id: best.id, domain_rating: best.domain_rating || 0, stillLinking: true, alertable: false });
        continue;
      }
      const linkType = best.link_type || this.classifyLinkType(best);
      const owned = OWNED_DOMAINS.has(domain);
      const toxic = ['critical', 'warning'].includes(best.severity);
      const alertable = !owned && !toxic && (best.domain_rating || 0) >= 30 && !NON_EDITORIAL_TYPES.has(linkType)
        && ['page_gone', 'link_removed'].includes(best.lost_reason);
      out.push({
        domain, backlink_id: best.id, source_url: best.source_url, target_url: best.target_url,
        domain_rating: best.domain_rating || 0, anchor_text: best.anchor_text || null,
        link_type: linkType, lost_reason: best.lost_reason, stillLinking: false, alertable,
      });
    }
    return out;
  }

  // State changes and their ledger rows are written in ONE transaction (see
  // transition()) so seo_backlinks and seo_backlink_events can never diverge —
  // the snapshot trend and the recovery sweep both read the ledger.
  async recordEvent(backlinkId, eventType, detail, q = db) {
    await q('seo_backlink_events').insert({ backlink_id: backlinkId, event_type: eventType, detail: detail ? JSON.stringify(detail) : null });
  }

  // Pass an open `trx` to join a caller's transaction (recovery closure + flip).
  async transition(backlinkId, patch, events, trx = null) {
    const body = async (q) => {
      await q('seo_backlinks').where('id', backlinkId).update(patch);
      for (const [type, detail] of events) await this.recordEvent(backlinkId, type, detail, q);
    };
    if (trx) return body(trx);
    await db.transaction(body);
  }

  scoreToxicity(link) {
    const reasons = [];
    let score = 0;
    const domain = link.domain_from || '';
    const anchor = (link.anchor || '').toLowerCase();

    if (TOXIC_DOMAINS.test(domain)) { score += 40; reasons.push('toxic_niche'); }
    if (SPAM_TLDS.test(domain)) { score += 25; reasons.push('spam_tld'); }
    if ((link.domain_from_rank || 0) < 5 && (link.external_links_count || 0) > 500) { score += 30; reasons.push('link_farm'); }
    if (anchor.includes('pest control') && score > 0) { score += 20; reasons.push('exact_match_anchor_from_spam'); }
    if (/[\u0400-\u04FF\u4E00-\u9FFF\u0600-\u06FF]/.test(link.url_from || '')) { score += 25; reasons.push('foreign_language'); }

    score = Math.min(100, score);
    const severity = score >= 70 ? 'critical' : score >= 40 ? 'warning' : score >= 15 ? 'watch' : 'clean';
    return { score, severity, reasons };
  }

  async generateDisavow() {
    const toxic = await db('seo_backlinks').whereIn('severity', ['critical', 'warning']).where('status', 'active');
    const domains = [...new Set(toxic.filter(l => l.toxicity_score >= 60).map(l => l.source_domain))];
    const urls = toxic.filter(l => l.toxicity_score >= 40 && l.toxicity_score < 60).map(l => l.source_url);

    const content = `# Disavow file for wavespestcontrol.com\n# Generated ${new Date().toISOString()}\n# ${domains.length} domains, ${urls.length} URLs\n\n` +
      domains.map(d => `domain:${d}`).join('\n') + '\n\n' +
      urls.join('\n');

    await db('seo_disavow_history').insert({
      domains_disavowed: domains.length, urls_disavowed: urls.length, file_content: content,
    });

    return { content, domains: domains.length, urls: urls.length };
  }

  async getDashboard() {
    const all = await db('seo_backlinks').where('status', 'active');
    const anchors = {};
    all.forEach(l => {
      const type = this.classifyAnchor(l.anchor_text);
      anchors[type] = (anchors[type] || 0) + 1;
    });

    return {
      total: all.length,
      critical: all.filter(l => l.severity === 'critical').length,
      warning: all.filter(l => l.severity === 'warning').length,
      watch: all.filter(l => l.severity === 'watch').length,
      clean: all.filter(l => l.severity === 'clean').length,
      anchorDistribution: anchors,
      recentToxic: all.filter(l => l.severity === 'critical').slice(0, 10),
    };
  }

  classifyAnchor(text) {
    const t = (text || '').toLowerCase();
    if (t.includes('waves') || t.includes('wavespest')) return 'branded';
    if (t.includes('http') || t.includes('wavespestcontrol.com')) return 'naked_url';
    if (t.includes('click here') || t.includes('learn more') || t.includes('visit')) return 'generic';
    if (t.includes('pest') || t.includes('lawn') || t.includes('termite') || t.includes('mosquito')) return 'keyword_rich';
    return 'other';
  }

  /**
   * Take a snapshot of current backlink profile for trend tracking.
   */
  async takeSnapshot() {
    const today = etDateString();
    const { isOwnedUrl } = require('./aeo-measurement');
    const all = await db('seo_backlinks').where('status', 'active');
    const domains = new Set(all.map(b => b.source_domain));
    // Exclude owned hub/spoke domains from anchor-ratio percentages so cached
    // fleet links do not skew external branded vs. keyword anchor reporting.
    const external = all.filter(b => !isOwnedUrl(`https://${String(b.source_domain || '').replace(/^https?:\/\//i, '')}`));
    const anchors = { branded: 0, keyword_rich: 0, naked_url: 0, generic: 0, other: 0 };
    external.forEach(l => { const t = this.classifyAnchor(l.anchor_text); anchors[t] = (anchors[t] || 0) + 1; });
    const total = external.length || 1;

    // "Since last" means since the previous DAY's snapshot — a same-day re-take
    // (cron, then a GSC import or manual Scan) must not treat the row it is about
    // to overwrite as the baseline, or the day's losses collapse to 0.
    const prev = await db('seo_backlink_snapshots').where('snapshot_date', '<', today).orderBy('snapshot_date', 'desc').first();
    const prevDomains = prev ? new Set() : new Set(); // simplified

    // updated_at advances on every (same-day) re-take so the NEXT day's baseline
    // is the last execution time — otherwise a loss found by an afternoon
    // manual scan is counted by the merged row AND again by tomorrow's.
    await db('seo_backlink_snapshots').insert({
      snapshot_date: today,
      updated_at: new Date(),
      total_backlinks: all.length,
      total_referring_domains: domains.size,
      // STRICTLY after the previous snapshot's date: a link first seen on that
      // day was counted by that day's row (the scan snapshots after it inserts;
      // a same-day re-take merges into the same row), so an inclusive compare
      // would report every weekly find as new again the following week.
      new_backlinks_since_last: prev ? all.filter(b => b.first_seen && b.first_seen > (prev.snapshot_date || today)).length : all.length,
      // Count loss EVENTS, not rows currently lost: a link verified lost and
      // recovered within the window has its lost_at cleared, but the loss
      // still happened and belongs in the trend.
      lost_backlinks_since_last: prev
        ? await db('seo_backlink_events').where('event_type', 'lost')
            .where('created_at', '>=', prev.updated_at || prev.created_at || prev.snapshot_date)
            .count('id as count').first().then(r => parseInt(r?.count) || 0)
        : 0,
      avg_domain_rating: all.length > 0 ? Math.round(all.reduce((s, b) => s + (b.domain_rating || 0), 0) / all.length) : 0,
      dofollow_count: all.filter(b => b.is_dofollow === true).length,
      nofollow_count: all.filter(b => b.is_dofollow === false).length,
      critical_count: all.filter(b => b.severity === 'critical').length,
      warning_count: all.filter(b => b.severity === 'warning').length,
      watch_count: all.filter(b => b.severity === 'watch').length,
      clean_count: all.filter(b => b.severity === 'clean').length,
      anchor_branded_pct: Math.round(anchors.branded / total * 100),
      anchor_keyword_pct: Math.round(anchors.keyword_rich / total * 100),
      anchor_naked_url_pct: Math.round(anchors.naked_url / total * 100),
      anchor_generic_pct: Math.round(anchors.generic / total * 100),
    }).onConflict('snapshot_date').merge();

    logger.info(`Backlink snapshot: ${all.length} links, ${domains.size} domains`);
  }

  /**
   * Classify link type based on source domain/URL patterns.
   */
  classifyLinkType(link) {
    const domain = (link.source_domain || '').toLowerCase();
    const url = (link.source_url || '').toLowerCase();

    const directories = ['yelp.com', 'bbb.org', 'angi.com', 'thumbtack.com', 'yellowpages.com', 'mapquest.com', 'manta.com', 'hotfrog.com', 'homeadvisor.com'];
    const citations = ['fpma.org', 'npma.org', 'qualitypro.org', 'pestworld.org'];
    const social = ['facebook.com', 'linkedin.com', 'nextdoor.com', 'alignable.com', 'instagram.com'];

    // "/dir/" is the short form: one spam directory page cloned on 2,451 domains
    // (/dir/backlink-building-services-…) rang a "referring domain lost" bell.
    if (directories.some(d => domain.includes(d)) || /\/directory|\/listing|\/business|\/dir\//i.test(url)) return 'directory';
    if (citations.some(d => domain.includes(d))) return 'citation';
    if (social.some(d => domain.includes(d))) return 'social';
    if (domain.includes('reddit.com') || /\/forum|\/thread|\/discussion/i.test(url)) return 'forum';
    if (/\/comment/i.test(url)) return 'comment';
    if (/\/resources|\/partners|\/links/i.test(url)) return 'resource';
    if (/herald|tribune|patch\.com|news/i.test(domain)) return 'editorial';
    if (/blog/i.test(url)) return 'editorial';
    return 'unknown';
  }

  /**
   * Classify which Waves page type is being linked to.
   */
  classifyTargetPage(targetUrl) {
    const path = (targetUrl || '').toLowerCase();
    if (path === 'https://wavespestcontrol.com/' || path === 'https://www.wavespestcontrol.com/') return 'homepage';
    if (/\/pest-control|\/lawn-care|\/mosquito|\/termite|\/rodent|\/tree/i.test(path)) return 'service';
    if (/bradenton|sarasota|venice|parrish|lakewood|north-port|port-charlotte/i.test(path)) return 'city';
    if (/\/blog|\/post/i.test(path)) return 'blog';
    return 'other';
  }

  /**
   * Scan competitor backlinks and find gap opportunities.
   */
  async scanCompetitorGaps(competitorDomain) {
    const data = await dataforseo.getBacklinks(competitorDomain, 500);
    if (!data?.tasks?.[0]?.result?.[0]?.items) return { scanned: 0 };

    const links = data.tasks[0].result[0].items;
    const wavesLinks = await db('seo_backlinks').where('status', 'active').select('source_domain');
    const wavesDomains = new Set(wavesLinks.map(l => l.source_domain));
    let gaps = 0;
    const newHighValueGaps = [];

    for (const link of links) {
      const existing = await db('seo_competitor_backlinks')
        .where({ competitor_domain: competitorDomain, source_domain: link.domain_from })
        .first();

      const hasWavesLink = wavesDomains.has(link.domain_from);

      if (existing) {
        await db('seo_competitor_backlinks').where('id', existing.id).update({
          last_checked: etDateString(),
          waves_has_link: hasWavesLink,
          updated_at: new Date(),
        });
      } else {
        await db('seo_competitor_backlinks').insert({
          competitor_domain: competitorDomain,
          source_url: link.url_from,
          source_domain: link.domain_from,
          source_domain_rating: link.domain_from_rank,
          anchor_text: link.anchor,
          target_url: link.url_to,
          link_type: this.classifyLinkType({ source_domain: link.domain_from, source_url: link.url_from }),
          is_dofollow: link.dofollow !== false,
          first_seen: link.first_seen || etDateString(),
          last_checked: etDateString(),
          waves_has_link: hasWavesLink,
          // Relevance + lead-value aware priority (not raw DR>30), contact-agnostic
          // for cost — see prospect-scorer.heuristicPriority.
          prospect_priority: hasWavesLink ? 'medium' : require('./prospect-scorer').heuristicPriority({
            domain: link.domain_from,
            source_url: link.url_from,
            domain_rating: link.domain_from_rank,
            sample_anchors: link.anchor ? [link.anchor] : [],
          }),
        });
        if (!hasWavesLink) {
          gaps++;
          if ((link.domain_from_rank || 0) >= 40) {
            newHighValueGaps.push({
              source_domain: link.domain_from,
              domain_rating: link.domain_from_rank,
              competitor: competitorDomain,
              anchor: link.anchor,
            });
          }
        }
      }
    }

    // Was an internal text to the owner's phone, silenced since 2026-09
    // (services/owner-alerts.js). One row per competitor per day.
    if (newHighValueGaps.length > 0 && process.env.NODE_ENV === 'production') {
      const top = newHighValueGaps.slice(0, 3);
      const names = top.map(g => `${g.source_domain} DR${g.domain_rating} (${g.competitor})`).join(', ');
      await require('../owner-alerts').recordOwnerAlert('seo-competitor-gaps', {
        action: 'review new competitor backlink gaps',
        why: `${newHighValueGaps.length} strong sites link to ${competitorDomain} and not to Waves.`,
        subject: { type: 'check', id: 'seo-competitor-gaps' },
        text: `${newHighValueGaps.length} new competitor gap(s): ${names}. Review in /admin/seo → Backlinks`,
        link: '/admin/seo',
        dedupeKey: `owner-alert:seo-competitor-gaps:${competitorDomain}:${etDateString()}`,
        itemKeys: newHighValueGaps.map(g => g.source_domain),
      });
    }

    logger.info(`Competitor gap scan ${competitorDomain}: ${links.length} links, ${gaps} new gaps, ${newHighValueGaps.length} high-value`);
    return { scanned: links.length, gaps, newHighValueGaps: newHighValueGaps.length };
  }

  /**
   * Check LLM mentions of Waves across all answer engines.
   * Delegates to the multi-platform prober (ChatGPT/Gemini/Claude/AI Overview);
   * kept here so the existing /backlinks/llm-mentions button stays wired.
   */
  async checkLLMMentions() {
    const prober = require('./llm-mention-prober');
    const result = await prober.runDaily();
    logger.info('LLM mentions check complete');
    return result;
  }

  /**
   * Get full backlink dashboard with trends.
   */
  async getFullDashboard() {
    const basic = await this.getDashboard();
    const snapshots = await db('seo_backlink_snapshots').orderBy('snapshot_date', 'desc').limit(60);
    const competitorGaps = await db('seo_competitor_backlinks')
      .where('waves_has_link', false)
      .where('prospect_status', 'unreviewed')
      .orderBy('source_domain_rating', 'desc')
      .limit(20);
    const llmDashboard = await require('./llm-mention-prober').getDashboard();
    const llmMentions = llmDashboard.grid.slice(0, 20);
    const citations = await db('seo_citations').orderBy('priority', 'asc');

    const recentlyLost = await db('seo_backlinks')
      .where('status', 'lost')
      .orderByRaw('lost_at DESC NULLS LAST, updated_at DESC')
      .limit(10);

    // Velocity — ET-aware day boundaries
    const todayStr = etDateString();
    const sevenDaysAgoStr = etDateString(addETDays(new Date(), -7));
    const twentyEightDaysAgoStr = etDateString(addETDays(new Date(), -28));
    const toDateStr = (d) => d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10);
    const s7 = snapshots.filter(s => toDateStr(s.snapshot_date) > sevenDaysAgoStr);
    const s28 = snapshots.filter(s => toDateStr(s.snapshot_date) > twentyEightDaysAgoStr);
    const sum = (arr, key) => arr.reduce((t, s) => t + Number(s[key] || 0), 0);
    const new7 = sum(s7, 'new_backlinks_since_last');
    const lost7 = sum(s7, 'lost_backlinks_since_last');
    const new28 = sum(s28, 'new_backlinks_since_last');
    const lost28 = sum(s28, 'lost_backlinks_since_last');
    const net7 = new7 - lost7;
    const velocity = {
      new_7d: new7, lost_7d: lost7, net_7d: net7,
      new_28d: new28, lost_28d: lost28, net_28d: new28 - lost28,
      trend: net7 > 0 ? 'growing' : net7 < 0 ? 'shrinking' : 'flat',
    };

    // New competitor gaps in last 7 days — use Postgres interval for timestamptz comparison
    const newGapsSince7d = await db('seo_competitor_backlinks')
      .where('waves_has_link', false)
      .where('prospect_status', 'unreviewed')
      .whereRaw("created_at > now() - interval '7 days'")
      .count('id as count').first().then(r => parseInt(r?.count) || 0);
    const newHighValueGapsSince7d = await db('seo_competitor_backlinks')
      .where('waves_has_link', false)
      .where('prospect_status', 'unreviewed')
      .whereRaw("created_at > now() - interval '7 days'")
      .where('source_domain_rating', '>=', 40)
      .count('id as count').first().then(r => parseInt(r?.count) || 0);

    return {
      ...basic,
      snapshots: snapshots.slice(0, 12),
      competitorGaps,
      llmMentions,
      citations,
      recentlyLost,
      velocity,
      newGapsSince7d,
      newHighValueGapsSince7d,
      llmStats: llmDashboard.summary,
      citationLocations: require('../../config/locations').WAVES_LOCATIONS.map(({ id, name }) => ({ id, name })),
      citationStats: { total: citations.length, ...require('./citation-auditor').statusCounts(citations) },
    };
  }
}

module.exports = new BacklinkMonitor();
