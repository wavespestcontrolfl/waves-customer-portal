/**
 * pages-poll.js — polls the Cloudflare Pages API for preview deployment
 * status on open blog-publish PRs.
 *
 * For every blog_posts row in `astro_status='pr_open'`, look up the most
 * recent deployment for its branch and update:
 *   success  → astro_preview_url (resolves the pages.dev short URL)
 *   failure  → astro_status='build_failed' + error captured
 *
 * This is the "preview" half of the pipeline. After merge, a separate
 * check resolves the live URL on the hub (and relevant spokes) and
 * flips astro_status → 'live'.
 *
 * Env: CF_API_TOKEN, CF_ACCOUNT_ID, CF_PAGES_PROJECT
 * Intended caller: scheduler cron (every 1–2 min) or manual refresh from
 * the admin UI.
 */

const db = require('../../models/db');
const logger = require('../logger');
const { liveUrlForPost } = require('./astro-publisher');

function cfEnv() {
  const token = process.env.CF_API_TOKEN;
  const account = process.env.CF_ACCOUNT_ID;
  const project = process.env.CF_PAGES_PROJECT || 'wavespestcontrol-astro';
  if (!token || !account) throw new Error('CF_API_TOKEN / CF_ACCOUNT_ID not configured');
  return { token, account, project };
}

async function cfFetch(path) {
  const { token, account } = cfEnv();
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}${path}`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Cloudflare ${path} → ${res.status}: ${body.slice(0, 300)}`);
  }
  return res.json();
}

async function latestDeploymentForBranch(branch) {
  const { project } = cfEnv();
  // CF API paginates newest-first. A freshly pushed branch's deployment is
  // usually on page 1, but a busy push window (every push to any branch
  // builds this project too) rolls an older branch's deployment past the
  // 25-item first page — astro PR #396 sat at preview_build_pending for a
  // day because its green build had fallen off page 1 (audit 2026-07-15
  // P3, observed live 2026-07-22). Scan up to 4 pages before giving up.
  for (let page = 1; page <= 4; page += 1) {
    const res = await cfFetch(`/pages/projects/${encodeURIComponent(project)}/deployments?env=preview&per_page=25&page=${page}`);
    const list = Array.isArray(res?.result) ? res.result : [];
    const hit = list.find((d) => d?.deployment_trigger?.metadata?.branch === branch);
    if (hit) return hit;
    if (list.length < 25) break; // short page = no more results
  }
  return null;
}

// Newest successful production deployment, regardless of which commit it
// was for. Used by the autonomous PR poller: main is linear (squash
// merges), so ANY successful production deploy at/after a merge contains
// that merge — checking "latest success is newer than merged_at" is both
// sufficient and immune to the 25-deploy pagination window that a
// commit-exact match can fall out of on busy days.
async function latestSuccessfulProductionDeployment() {
  const { project } = cfEnv();
  const res = await cfFetch(`/pages/projects/${encodeURIComponent(project)}/deployments?env=production&per_page=25`);
  const list = Array.isArray(res?.result) ? res.result : [];
  return list.find((d) => {
    if (d?.environment && d.environment !== 'production') return false;
    return extractStatus(d).status === 'success';
  }) || null;
}

async function latestProductionDeploymentForPost(post) {
  const { project } = cfEnv();
  const res = await cfFetch(`/pages/projects/${encodeURIComponent(project)}/deployments?env=production&per_page=25`);
  const list = Array.isArray(res?.result) ? res.result : [];
  const eligible = list.filter((deploy) => deploymentMatchesMergedPost(deploy, post));
  if (eligible.length <= 1) return eligible[0] || null;

  // More than one production deploy falls in the match window (a busy push
  // window). Prefer an exact commit match; otherwise the deploy triggered
  // CLOSEST to the merge, so a later unrelated merge's deploy isn't mistaken
  // for ours (the old `.find` on the newest-first list could pick it).
  const wantedSha = normalizeSha(post.astro_commit_sha);
  if (wantedSha) {
    const exact = eligible.find((d) => normalizeSha(deploymentCommitSha(d)) === wantedSha);
    if (exact) return exact;
  }
  const mergedAt = timestampMs(post.astro_merged_at);
  if (mergedAt == null) return eligible[0];
  return eligible
    .map((d) => ({ d, delta: Math.abs((deploymentTimestampMs(d) ?? mergedAt) - mergedAt) }))
    .sort((a, b) => a.delta - b.delta)[0].d;
}

function extractStatus(deploy) {
  // CF Pages deployments have a list of stages (queued → initialize →
  // clone_repo → build → deploy). The last stage's `status` tells us
  // what happened. Values: active | success | failure | canceled | skipped.
  const stages = Array.isArray(deploy?.stages) ? deploy.stages : [];
  const last = stages[stages.length - 1];
  return {
    stage: last?.name || null,
    status: deploy?.latest_stage?.status || last?.status || null,
    url: deploy?.url || null,
    error: deploy?.latest_stage?.status === 'failure' ? (deploy?.latest_stage?.name || 'build failed') : null,
  };
}

function deploymentMatchesMergedPost(deploy, post) {
  const { status } = extractStatus(deploy);
  if (deploy?.environment && deploy.environment !== 'production') return false;
  if (status !== 'success') return false;

  const wantedSha = normalizeSha(post.astro_commit_sha);
  const deployedSha = normalizeSha(deploymentCommitSha(deploy));
  if (wantedSha && deployedSha) return wantedSha === deployedSha;

  const mergedAt = timestampMs(post.astro_merged_at);
  const createdAt = deploymentCreatedAtMs(deploy);
  if (mergedAt == null || createdAt == null) return false;
  // Bounded window on the deploy's CREATION time: at/after the merge AND
  // within a plausible trigger window after it. Two prior bugs live here:
  // (1) only a lower bound, so ANY later production deploy (a subsequent
  // unrelated merge) matched and could flip this post live prematurely;
  // (2) the completion timestamp was compared, so a deploy of a PRE-merge
  // commit that merely FINISHED after the merge (builds take 30–45 min)
  // matched too. A deploy CREATED at/after the merge necessarily clones a
  // tree containing it (main is linear via squash merges). No negative
  // clock-skew allowance: a deploy created moments BEFORE the merge doesn't
  // contain it, and losing the merge's own deploy to sub-second skew just
  // means waiting for the next tick/deploy (fail closed, self-heals).
  const maxAge = Number(process.env.CF_DEPLOY_MATCH_MAX_AGE_MS);
  const MAX_AGE_MS = Number.isFinite(maxAge) && maxAge > 0 ? maxAge : 3600000;
  return createdAt >= mergedAt && createdAt <= mergedAt + MAX_AGE_MS;
}

function deploymentCommitSha(deploy) {
  const metadata = deploy?.deployment_trigger?.metadata || {};
  return metadata.commit_hash
    || metadata.commit_sha
    || metadata.commit
    || deploy?.source?.config?.commit_hash
    || deploy?.source?.config?.commit_sha
    || deploy?.source?.commit_hash
    || deploy?.source?.commit_sha
    || null;
}

function deploymentTimestampMs(deploy) {
  const metadata = deploy?.deployment_trigger?.metadata || {};
  return timestampMs(deploy?.modified_on)
    ?? timestampMs(deploy?.created_on)
    ?? timestampMs(metadata.committed_on)
    ?? timestampMs(metadata.commit_time);
}

// When a deploy was TRIGGERED — never modified_on. "Contains the merge"
// reasoning must compare the merge time against when the deploy was created
// (CF clones the repo after that), not when it finished: hub production
// builds take 30–45 min, so a deploy of a PRE-merge commit routinely
// COMPLETES after the merge and a completion-time window matches it.
function deploymentCreatedAtMs(deploy) {
  const metadata = deploy?.deployment_trigger?.metadata || {};
  return timestampMs(deploy?.created_on)
    ?? timestampMs(metadata.committed_on)
    ?? timestampMs(metadata.commit_time);
}

function timestampMs(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  const ms = date.getTime();
  return Number.isNaN(ms) ? null : ms;
}

function normalizeSha(value) {
  return typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : null;
}

async function pollPost(post, { allowMerge = true } = {}) {
  if (post.astro_status === 'merged') return pollLivePost(post);
  if (!post.astro_branch_name) return { skipped: true, reason: 'no branch' };
  try {
    const deploy = await latestDeploymentForBranch(post.astro_branch_name);
    if (!deploy) return { pending: true };

    const { status, url, error } = extractStatus(deploy);

    if (status === 'success' && url) {
      await db('blog_posts').where({ id: post.id }).update({
        astro_preview_url: url,
        updated_at: new Date(),
      });

      // Scheduler-claim auto-merge: publish_status 'publishing' is the
      // content-scheduler's transient claim while it opens a scheduled post's
      // PR. The scheduler hands the row to 'pending_review' as soon as the PR
      // is open, so a scheduled post normally waits for an admin's Approve &
      // Go Live (the calendar says so). This branch therefore fires only for a
      // claim a crash stranded after the PR opened, and mergeAstro below is
      // Codex-gated (assertCodexReviewClear) before any merge. The
      // content-scheduler's stale-publishing sweep (resetStalePublishingBlogs,
      // ~30 min) bounds that window by resetting crashed claims out of
      // 'publishing' ('pending' when no Astro state exists yet,
      // 'pending_review' otherwise). Keep that sweep in mind before changing
      // this condition.
      if (post.astro_status === 'pr_open' && post.publish_status === 'publishing') {
        if (post.astro_requires_human_merge) {
          // Named-competitor content on the UNATTENDED lane: publishAstro
          // stamped this post as passing the comparison gate only under a
          // human sign-off (validated <ComparisonTable> naming curated
          // competitors). The scheduler's claim is not that sign-off — the
          // autonomous lane parks these for approval and the admin lane's
          // merge click provides it — so the auto-merge is withheld. Park
          // the claim at pending_review (claim-guarded, same CAS rule as
          // the scheduler) so this branch disarms instead of re-arming
          // every 2-minute tick; the PR stays open for an admin to merge
          // via merge-astro, and the merged→live transition then completes
          // the post exactly like the admin lane.
          await db('blog_posts').where({ id: post.id, publish_status: 'publishing' })
            .update({ publish_status: 'pending_review', updated_at: new Date() });
          logger.warn(`[pages-poll] auto-merge WITHHELD for ${post.slug || post.id} — post names curated competitors (astro_requires_human_merge); PR left open for admin merge`);
          return { ok: true, url, humanMergeRequired: true };
        }
        if (!allowMerge) {
          // Per-poll auto-merge cap reached — defer this merge to the next tick
          // so we don't squash N PRs to main at once (each merge rebuilds the
          // whole Cloudflare Pages fleet). The poll runs every 2 min, so the
          // backlog drains quickly.
          logger.info(`[pages-poll] auto-merge deferred for ${post.slug || post.id} (per-poll cap reached); retries next tick`);
          return { ok: true, url, mergeDeferred: true };
        }
        // Body-image contract at the HEAD (owner rule: ≥3 images per post).
        // publishAstro enforced it when the PR opened — only if the gate was
        // on THEN; a PR opened under the old setting must not auto-merge
        // hero-only once the gate flips. Same posture as the human-merge
        // withhold above: park the claim at pending_review for an admin.
        // The base tip the body-image check validated against — handed to
        // mergeAstro, which re-checks it inside its merge lock (GH r25).
        let validatedBaseSha = null;
        {
          const pub = require('./astro-publisher');
          if (typeof pub.assertBodyImagesAtHead === 'function' && post.astro_branch_name) {
            let check;
            try {
              // publishAstro's own slug fallback (a nullable slug publishes
              // under slugify(title)); the poll projection may omit both.
              let pathPost = post;
              if (!post.slug) {
                const row = await db('blog_posts').where({ id: post.id }).first('slug', 'title');
                pathPost = { slug: row?.slug, title: row?.title || post.title };
              }
              check = await pub.assertBodyImagesAtHead({ frontmatter: {}, branch: post.astro_branch_name, filePath: pub.scheduledBlogFilePathForPost(pathPost) });
            } catch (checkErr) {
              check = { ok: false, transient: true, reason: `body-image check failed: ${checkErr.message}` };
            }
            if (!check.ok && check.transient) {
              // Operational (GitHub 5xx / network) — the claim stays armed
              // and the next tick re-checks; only a completed contract miss
              // parks below.
              logger.warn(`[pages-poll] auto-merge deferred for ${post.slug || post.id} — body-image check could not complete: ${check.reason}`);
              return { ok: true, url, mergeDeferred: true, reason: 'body_image_check_transient' };
            }
            if (!check.ok) {
              await db('blog_posts').where({ id: post.id, publish_status: 'publishing' })
                .update({ publish_status: 'pending_review', astro_publish_error: `body images: ${check.reason}`.slice(0, 1000), updated_at: new Date() });
              logger.warn(`[pages-poll] auto-merge WITHHELD for ${post.slug || post.id} — body images: ${check.reason}; PR left open for admin merge`);
              return { ok: true, url, bodyImagesWithheld: true };
            }
            // Unchanged assets were validated as the DEFAULT branch carried
            // them at that moment (same posture as autonomous-pr-poller
            // step 3.7): a base push since then could swap one under the
            // merge — re-read the tip and let the next tick re-validate.
            if (check.baseSha) {
              let tip = null;
              try {
                const ghc = require('./github-client');
                tip = await ghc.getBranchSha(ghc.env().defaultBranch);
              } catch (tipErr) {
                logger.warn(`[pages-poll] auto-merge deferred for ${post.slug || post.id} — default-branch tip unavailable: ${tipErr.message}`);
                return { ok: true, url, mergeDeferred: true, reason: 'base_tip_unavailable' };
              }
              if (tip && tip !== check.baseSha) {
                logger.info(`[pages-poll] auto-merge deferred for ${post.slug || post.id} — base moved during gating (${String(check.baseSha).slice(0, 9)} → ${String(tip).slice(0, 9)})`);
                return { ok: true, url, mergeDeferred: true, reason: 'base_moved_during_gating' };
              }
              validatedBaseSha = check.baseSha;
            }
          }
        }
        try {
          const { mergeAstro } = require('./astro-publisher');
          // Pin the merge to the commit this GREEN deploy was built from:
          // latestDeploymentForBranch returns the newest deployment for the
          // branch, which can still be an OLDER commit's build when a fresh
          // push hasn't registered its deployment yet — without the pin, a
          // green build of commit A would authorize merging commit B.
          // deploymentCommitSha may be null (CF metadata missing) — mergeAstro
          // treats null as "no build-commit assertion" and still enforces its
          // own Codex-clear + head-pinned merge.
          await mergeAstro(post.id, { expectHeadSha: deploymentCommitSha(deploy), expectBaseSha: validatedBaseSha });
          logger.info(`[pages-poll] auto-merged PR for ${post.slug || post.id} (preview build succeeded)`);
          return { ok: true, url, autoMerged: true };
        } catch (mergeErr) {
          logger.warn(`[pages-poll] auto-merge failed for ${post.slug || post.id}: ${mergeErr.message}`);
          // The merge-time topic-targeting recheck is deterministic for this
          // branch + live corpus (another post claimed the entity, or
          // remediation changed the targeting): retrying every tick can only
          // reload the corpus and fail again, and mergeAstro's failure stamp
          // bumps updated_at so the stale-publishing sweep would never park
          // it. Park the claim at pending_review (claim-guarded, same rule as
          // the human-merge park above) AND stamp astro_status publish_failed
          // (markers kept): pr_open would strand the row — /publish-astro
          // rejects it and /merge-astro rechecks the unchanged branch — while
          // publish_failed is the retryable state: the operator edits the
          // row, and publishAstro closes the stale PR + branch
          // (cleanupStaleAstroPr) before republishing. The reason is already
          // in astro_publish_error from mergeAstro's catch.
          if (mergeErr.code === 'BLOG_TOPIC_TARGETING_BLOCKED') {
            // CAS on the park mergeAstro just stamped: its PR retirement can
            // find the PR merged by a human meanwhile and move the row to
            // astro_status='merged' (the row follows the merge) — that row
            // must not be flipped back to publish_failed here; the merged→
            // live flow finalizes it next tick.
            await db('blog_posts').where({ id: post.id, publish_status: 'publishing', astro_status: 'publish_failed' })
              .update({ publish_status: 'pending_review', astro_status: 'publish_failed', updated_at: new Date() });
            logger.warn(`[pages-poll] auto-merge PARKED for ${post.slug || post.id} — topic-targeting gate no longer clear; claim moved to pending_review, row publish_failed (edit + republish)`);
            return { ok: true, url, topicTargetingBlocked: true };
          }
          // Codex left findings on the PR → try to auto-fix them so the post
          // can merge without a human. No-op unless AUTONOMOUS_CODEX_REMEDIATION
          // is on; never merges (that still needs a genuine Codex-clean signal).
          if (mergeErr.code === 'CODEX_REVIEW_REQUIRED') {
            try {
              const { maybeRemediateBlogPost } = require('../content/codex-remediation');
              const rem = await maybeRemediateBlogPost(post);
              if (rem?.remediated) {
                logger.info(`[pages-poll] codex remediation round ${rem.round} pushed for ${post.slug || post.id} (${rem.findings} finding(s))`);
              } else if (rem?.parked) {
                logger.warn(`[pages-poll] codex remediation parked ${post.slug || post.id}: ${rem.reason}`);
              }
            } catch (remErr) {
              logger.warn(`[pages-poll] codex remediation error for ${post.slug || post.id}: ${remErr.message}`);
            }
          }
        }
      }

      return { ok: true, url };
    }

    if (status === 'failure') {
      await db('blog_posts').where({ id: post.id }).update({
        astro_status: 'build_failed',
        astro_publish_error: error || 'Cloudflare Pages build failed',
        updated_at: new Date(),
      });
      return { failed: true, error };
    }

    return { pending: true, status };
  } catch (err) {
    logger.warn(`[pages-poll] ${post.astro_branch_name} failed: ${err.message}`);
    return { error: err.message };
  }
}

// Kill switch for the live-flip share (manual editor lane). Same env-var
// convention as SOCIAL_BLOG_MERGE_SHARE_ENABLED (autonomous lane): ON unless
// explicitly disabled.
function liveShareOnFlipEnabled() {
  return !/^(0|false|no|off)$/i.test(String(process.env.SOCIAL_BLOG_LIVE_SHARE_ENABLED || '').trim());
}

// Whether a manual-lane post is shared to social by itself once it is live.
// Also read by the Intelligence Bar's publish card, so the card and the share
// cannot disagree. Same flag set as the autonomous poller's live-share path:
// rssAutopublish is the established kill switch for autonomous blog shares
// (shareUrlOnce leaves policy gating to callers).
async function sharesWhenLive(post) {
  if (!liveShareOnFlipEnabled() || !post.auto_share_social || post.shared_to_social) return false;
  const social = require('../social-media');
  if (!social.SOCIAL_FLAGS?.automationEnabled || !social.SOCIAL_FLAGS?.rssAutopublish) return false;
  return !(await social.isPausedByAdmin());
}

async function pollLivePost(post) {
  const url = post.astro_live_url || liveUrlForPost(post);
  if (!url) return { skipped: true, reason: 'no live url' };

  try {
    const deploy = await latestProductionDeploymentForPost(post);
    if (!deploy) return { pending: true, url, reason: 'production deployment pending' };

    const seen = await liveUrlResponds(url);
    if (!seen) return { pending: true, url };

    const updates = {
      astro_status: 'live',
      astro_live_url: url,
      astro_published_at: post.astro_published_at || new Date(),
      status: 'published',
      updated_at: new Date(),
    };

    // Lifecycle CAS: an admin update or unpublish can transition the row out
    // of 'merged' (new PR / branch / commit) while the external deployment and
    // URL checks above are in flight. Only promote to 'live' if this exact
    // merged lifecycle is still current so a stale poll never clobbers a newer
    // update PR back to 'live'.
    const casFilter = { id: post.id, astro_status: 'merged' };
    if (post.astro_pr_number != null) casFilter.astro_pr_number = post.astro_pr_number;
    if (post.astro_branch_name != null) casFilter.astro_branch_name = post.astro_branch_name;
    if (post.astro_commit_sha != null) casFilter.astro_commit_sha = post.astro_commit_sha;
    const transitioned = await db('blog_posts').where(casFilter).update(updates);
    if (!transitioned) {
      logger.info(`[pages-poll] skipping live flip for ${post.slug || post.id} — row left merged state`);
      return { skipped: true, reason: 'lifecycle_changed', url };
    }
    await runPostPublishVisibility({ ...post, ...updates, astro_live_url: url });
    // Auto-share at the moment a MANUAL-lane post is verified live (owner
    // directive 2026-07-16, explicitly confirmed: every hub post shares
    // without a click). The scheduler lane is excluded — it shares itself
    // after observing live (publish_status='publishing' marks its claim).
    // The share goes through shareUrlOnce — the same advisory-lock +
    // source_url dedupe the autonomous poller and the RSS backstop share,
    // so a cron tick racing an admin refresh can never double-post. The
    // row is RE-FETCHED first: pollPending's projection carries only the
    // astro lifecycle fields, and the per-post auto_share_social opt-out
    // (schedule checkbox) plus title/meta live on the full row. Fail-soft:
    // a share failure never blocks the live flip (already written above);
    // the RSS backstop recovers transient failures.
    let sharePromise = null;
    if (post.publish_status !== 'publishing' && liveShareOnFlipEnabled()) {
      // FIRE-AND-FORGET: shareUrlOnce takes the RSS advisory lock, which the
      // 4-hourly RSS publisher can hold across several external platform
      // calls — awaiting here would hang the admin refresh-astro request
      // (which awaits pollLivePost) on an unrelated social run. The live
      // flip is already written above; the share settles on its own. Tests
      // await the returned _sharePromise.
      sharePromise = (async () => {
        const fresh = await db('blog_posts').where({ id: post.id }).first();
        if (!fresh || !(await sharesWhenLive(fresh))) return;
        const r = await require('../social-media').shareUrlOnce({
          title: fresh.title,
          description: fresh.meta_description || '',
          link: url,
          // 'blog_auto', NOT 'blog': this is the AUTOMATIC live-flip share,
          // while the admin Share button posts as 'blog'. The daily auto-share
          // cap counts by source_type, so the two lanes have to be
          // distinguishable in the persisted row — sharing one source_type
          // meant forced shares were throttled but never counted, and every
          // live-flip on a given day still passed the 1/day cap. The admin
          // button stays unthrottled and uncounted.
          source: 'blog_auto',
          noAiImage: true,
        });
        const status = r?.skipped ? `skipped (${r.skipped}${r.blocking_status ? `:${r.blocking_status}` : ''})`
          : r?.dryRun ? 'dry_run' : (r?.success ? 'published' : 'failed');
        logger.info(`[pages-poll] live-flip social share for ${url}: ${status}`);
        // Stamp on a real success, and on already_posted ONLY when the
        // blocking row actually went out or is queued (published/scheduled)
        // — a studio DRAFT for this URL blocks the auto-share by design but
        // nothing has posted, so stamping would strand the row forever.
        // Other skips and failures stay unstamped so the backstops recover.
        const definitivelyOut = r?.skipped === 'already_posted'
          && ['published', 'scheduled'].includes(r?.blocking_status);
        if ((r?.shared && r?.success && !r?.dryRun) || definitivelyOut) {
          await db('blog_posts').where({ id: post.id })
            .update({ shared_to_social: true, shared_at: new Date(), updated_at: new Date() });
        }
      })().catch((err) => {
        logger.warn(`[pages-poll] live-flip social share failed for ${post.slug || post.id}: ${err.message} (RSS backstop will retry)`);
      });
    }
    return { live: true, url, deployment_url: deploy.url || null, _sharePromise: sharePromise };
  } catch (err) {
    logger.warn(`[pages-poll] live check failed for ${url}: ${err.message}`);
    return { pending: true, url, error: err.message };
  }
}

async function runPostPublishVisibility(post) {
  try {
    const worker = require('../content/post-publish-visibility-worker');
    if (worker?.runForPost) await worker.runForPost(post);
  } catch (err) {
    logger.warn(`[pages-poll] post-publish visibility check failed for ${post.slug || post.id}: ${err.message}`);
  }
}

async function liveUrlResponds(url) {
  const head = await fetchWithTimeout(url, { method: 'HEAD' });
  if (head.status === 405 || head.status === 403) {
    const get = await fetchWithTimeout(url, { method: 'GET' });
    return get.status >= 200 && get.status < 400;
  }
  return head.status >= 200 && head.status < 400;
}

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    return await fetch(url, {
      redirect: 'follow',
      ...options,
      headers: {
        'Cache-Control': 'no-cache',
        ...(options.headers || {}),
      },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function pollPending() {
  // Rows a merge-time topic block parked still owing GitHub a close for the
  // rejected PR (astro_retire_pr_number) leave the poll set below, so this is
  // where the close is repeated until verified — a swallowed failure must not
  // leave the violation human-mergeable. Needs only the DB and GitHub, so it
  // runs BEFORE the Cloudflare check: a Pages outage or missing config must
  // not disable the cleanup. Never blocks the tick.
  let topicRetire = { count: 0 };
  try {
    topicRetire = await require('./astro-publisher').reconcileTopicBlockedPostPrs();
  } catch (err) {
    logger.warn(`[pages-poll] topic-blocked PR reconcile failed: ${err.message}`);
  }
  try {
    cfEnv(); // throws early if unconfigured
  } catch (err) {
    logger.warn(`[pages-poll] checks skipped: ${err.message}`);
    return { count: 0, skipped: true, reason: err.message, topicRetire };
  }

  const pending = await db('blog_posts')
    .whereIn('astro_status', ['pr_open', 'build_failed', 'merged'])
    .whereNotNull('astro_branch_name')
    .select('id', 'slug', 'target_sites', 'publish_status', 'astro_pr_number', 'astro_branch_name', 'astro_preview_url', 'astro_live_url', 'astro_status', 'astro_merged_at', 'astro_published_at', 'astro_commit_sha', 'astro_requires_human_merge');

  // Cap auto-merges per tick so a batch of simultaneously-green PRs doesn't all
  // squash to main at once (each merge rebuilds the whole Cloudflare Pages
  // fleet). Build-status polling + the merged→live transition are unaffected;
  // only the merge action is throttled, and deferred merges retry next tick.
  const rawMax = parseInt(process.env.AUTONOMOUS_CONTENT_MAX_AUTO_MERGES_PER_POLL, 10);
  const maxAutoMerges = Number.isFinite(rawMax) && rawMax >= 0 ? rawMax : 2;

  const results = [];
  let autoMerges = 0;
  let deferred = 0;
  for (const post of pending) {
    const r = await pollPost(post, { allowMerge: autoMerges < maxAutoMerges });
    if (r.autoMerged) autoMerges += 1;
    if (r.mergeDeferred) deferred += 1;
    results.push({ id: post.id, branch: post.astro_branch_name, ...r });
  }
  const note = deferred > 0 ? ` (${autoMerges} merged, ${deferred} deferred past cap ${maxAutoMerges})` : '';
  logger.info(`[pages-poll] polled ${results.length} blog publish states${note}`);
  return { count: results.length, results, autoMerges, deferred, topicRetire };
}

module.exports = {
  pollPost,
  pollPending,
  pollLivePost,
  sharesWhenLive,
  liveUrlResponds,
  deploymentMatchesMergedPost,
  runPostPublishVisibility,
  // Reused by the autonomous PR-lifecycle poller to verify a PR branch's
  // Cloudflare preview build is green AND built from the PR's current head
  // commit before auto-merging (deploymentCommitSha returns null when the
  // deployment object carries no usable commit hash — callers fail closed).
  latestDeploymentForBranch,
  extractStatus,
  deploymentCommitSha,
  // Also reused by the poller: PR-backed publishes (including
  // new_supporting_blog, which can UPDATE an existing slug) must not
  // finalize until a successful production deploy contains the merge —
  // exact merge-sha match, or latest success CREATED at/after merged_at
  // (deploymentCreatedAtMs, never the completion timestamp — see its note).
  latestSuccessfulProductionDeployment,
  deploymentTimestampMs,
  deploymentCreatedAtMs,
};
