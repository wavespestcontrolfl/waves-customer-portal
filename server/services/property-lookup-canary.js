/**
 * Property-lookup parser canary.
 *
 * The county data behind the estimator (Manatee/Sarasota/Charlotte PAO
 * parsers + the FDOR cadastral parcel match) is scrape-based: a county site
 * redesign degrades the pipeline SILENTLY — records stop carrying facts,
 * hasPool falls back to unknown, and pricing inputs quietly revert to vision
 * guesses for every lookup until someone notices. This canary runs one
 * golden parcel per county through the REAL by-parcel pipeline nightly and
 * alerts when a previously-parsing surface stops parsing.
 *
 * Assertions are PRESENCE-level only (record exists, sqft parsed, pool row
 * found) — never exact-value: reassessments legitimately change numbers,
 * but a pool on the assessed roll doesn't vanish; only a parser break makes
 * it vanish. Exact-value checks would make the canary flaky, and a flaky
 * canary gets ignored.
 *
 * NOISE SUPPRESSION: a failure is classified per check as one of —
 *   'ok'         — every assertion passed.
 *   'regression' — a record came back but a surface that USED to parse is
 *                  gone (sqft/pool/etc. missing) or FDOR resolved the wrong
 *                  parcel id. Unambiguous code/layout break → alert on the
 *                  first run.
 *   'transient'  — we couldn't reach the data at all (fetch threw/timed out,
 *                  or the lookup returned no record). A slow county site
 *                  looks identical to a real outage for one run, so this
 *                  is SUPPRESSED until a check has failed
 *                  TRANSIENT_FAILURE_ALERT_THRESHOLD days in a row (state in
 *                  property_lookup_canary_state), then alerts once + re-pings
 *                  weekly. Mirrors event-source-health.js. The estimator
 *                  degrades gracefully to vision guesses meanwhile, so a few
 *                  silent days on a genuine outage is the right trade for
 *                  killing single-day-blip noise.
 *
 * WHEN IT RUNS: once a day at 10:17 AM ET (scheduler.js), inside the hours
 * estimates actually run. It ran at 4:17 AM until 2026-11-06; on Nov 4-6 the
 * Sarasota host (sarasotapropertyappraiser.gov) timed out every 4:17 AM
 * request (on Nov 6 a browser-UA probe in the same run timed out too), while
 * a real estimate lookup from the same server resolved at 10:09 AM on Nov 4. A county site that is down
 * overnight does not affect estimates, so the canary checks in the day.
 *
 * Kill switch: PROPERTY_LOOKUP_CANARY_DISABLED=1.
 */

const logger = require('./logger');
const db = require('../models/db');
const { runExclusive } = require('../utils/cron-lock');
const { etDateString } = require('../utils/datetime-et');
const { triggerNotification } = require('./notification-triggers');
const { lookupPropertyFromCountyByParcel, searchCountyParcelByAddress } = require('./property-lookup/ai-property-lookup');
const { lookupParcelByPoint } = require('./property-lookup/parcel-gis');
const { lookupWaterGisByParcel } = require('./property-lookup/swfwmd-water');

const CANARY_TIMEOUT_MS = 20000;

// Consecutive daily runs a "can't reach the data" (transient) failure must
// persist before it pages — 3 days ≈ a real multi-day county outage, not a blip.
const TRANSIENT_FAILURE_ALERT_THRESHOLD = 3;
// Re-ping cadence (in daily runs) while a check stays past its threshold —
// one alert per breakage plus a weekly reminder, never daily spam.
const REPING_EVERY_RUNS = 7;

// One known pool home per county, live-verified 2026-06-12 (Hillsborough
// 2026-08-05). Each exercises that county's full detail surface: Manatee
// land+buildings+features models; Sarasota detail page + Extra Features grid;
// Charlotte Show_Parcel tables + ownership GIS (lotSize); Hillsborough
// ParcelData JSON (buildings + land lines + extra features). Failure labels
// deliberately carry only the county — no parcel IDs or addresses (AGENTS.md
// non-card PII rule applies to the notification fan-out and logs alike).
const GOLDEN_PARCELS = [
  {
    label: 'Manatee golden parcel',
    parcel: { county: 'Manatee', paoParcelId: '579642409', situsAddress: '12071 FOREST PARK CIR', situsCity: 'BRADENTON' },
  },
  {
    label: 'Sarasota golden parcel',
    parcel: { county: 'Sarasota', paoParcelId: '0069140016', situsAddress: '4740 MEADOWVIEW CIR', situsCity: 'SARASOTA' },
  },
  {
    label: 'Charlotte golden parcel',
    parcel: { county: 'Charlotte', paoParcelId: '402217351013', situsAddress: '2965 ROCK CREEK DR', situsCity: 'PORT CHARLOTTE' },
  },
  {
    label: 'Hillsborough golden parcel',
    // Pool home, live-verified 2026-08-05. paoParcelId is the HCPA pin —
    // exercises BasicSearch-free by-parcel detail (ParcelData JSON: buildings,
    // land lines, construction info, extra features). The Hillsborough roll's
    // extra-feature rows are count-based (no feature sqft), so the cage-sqft
    // expectation is waived for this county.
    parcel: { county: 'Hillsborough', paoParcelId: '1931135WE000021000020U', situsAddress: '7609 NOTTINGHILL SKY DR', situsCity: 'APOLLO BEACH' },
    expectCageSqft: false,
  },
];

// Rooftop point inside the Manatee golden parcel — exercises the FDOR
// statewide cadastral layer (point-in-polygon → parcel + PAO key). The
// expected PAO id is asserted exactly: county-only validation would pass
// through parcel-id normalization drift or adjacent-polygon selection while
// the production point→PAO handoff is broken.
const GOLDEN_POINT = { lat: 27.4536, lng: -82.4221, expectCounty: 'Manatee', expectPaoParcelId: '579642409' };

function isCanaryDisabled() {
  const flag = process.env.PROPERTY_LOOKUP_CANARY_DISABLED;
  return flag === '1' || flag === 'true' || flag === 'on';
}

// Short, PII-safe label for a thrown lookup error — the whole point of the
// throw path is to read as a "network/timeout blip, watch tomorrow" signal,
// so a timeout has to *look* like one. An AbortController timeout surfaces as
// a DOMException whose numeric `.code` is 20 (legacy ABORT_ERR), which renders
// as an opaque "(20)" and buries the signal; collapse all the abort spellings
// to "timeout". Other codes (ETIMEDOUT/ECONNRESET/…) already read fine and are
// kept verbatim. Stays on code/name only — err.message can embed the lookup
// URL, and the county-only PII rule applies to failure text as much as logs.
function errLabel(err) {
  if (!err) return 'network/timeout';
  if (err.name === 'AbortError' || err.code === 'ABORT_ERR' || err.code === 20) return 'timeout';
  return err.code || err.name || 'network/timeout';
}

// One extra polite request, only on a timed-out golden check: hit the county's
// public search landing page (no parcel/address in the URL) with a real
// browser UA. Distinguishes the two causes a from-Railway timeout can have —
// WAF scoring our bot UA on datacenter egress (probe succeeds → set
// COUNTY_LOOKUP_UA, no deploy) vs an IP-level block (probe hangs too →
// needs a proxy/edge path). Result rides in the check detail.
const COUNTY_PROBE_URLS = {
  Sarasota: 'https://www.sarasotapropertyappraiser.gov/propertysearch/',
  Manatee: 'https://www.manateepao.gov/',
  Charlotte: 'https://www.ccappraiser.com/',
  Hillsborough: 'https://gis.hcpafl.org/propertysearch/',
};
const BROWSER_PROBE_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const PROBE_TIMEOUT_MS = 15000;

async function probeCountyHostWithBrowserUa(county) {
  const url = COUNTY_PROBE_URLS[county];
  if (!url) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  const t0 = Date.now();
  try {
    const resp = await fetch(url, { signal: controller.signal, headers: { 'User-Agent': BROWSER_PROBE_UA } });
    const elapsed = `${((Date.now() - t0) / 1000).toFixed(1)}s`;
    // A fast 403/429/5xx means the browser UA did NOT work — pointing the
    // operator at COUNTY_LOOKUP_UA there would be a no-op. Only a 2xx is
    // evidence of UA-scoring.
    return resp.ok
      ? `HTTP ${resp.status} in ${elapsed} — UA-scoring likely; set COUNTY_LOOKUP_UA to a browser string`
      : `HTTP ${resp.status} in ${elapsed} — blocked response; a UA change alone is unlikely to help`;
  } catch (err) {
    return errLabel(err) === 'timeout'
      ? 'also timed out — IP-level block likely'
      : `failed (${errLabel(err)})`;
  } finally {
    clearTimeout(timer);
  }
}

// Presence-level expectations every golden parcel must satisfy. Each maps to
// a distinct parsing surface, so the failure text names what broke.
// expectCageSqft:false (golden-entry flag) waives the cage-sqft check for
// counties whose roll never carries feature sqft (Hillsborough's rows are
// count-based) — everything else stays mandatory.
function evaluateGoldenRecord(label, record, { expectCageSqft = true } = {}) {
  if (!record) return [`${label}: by-parcel lookup returned no record`];
  const failures = [];
  if (!(record.squareFootage > 0)) failures.push(`${label}: squareFootage not parsed`);
  if (!(record.lotSize > 0)) failures.push(`${label}: lotSize not parsed`);
  if (!record.yearBuilt) failures.push(`${label}: yearBuilt not parsed`);
  if (record.hasPool !== true) failures.push(`${label}: pool not found on extra-features roll`);
  if (expectCageSqft && !(record.poolCageSqft > 0)) failures.push(`${label}: screen cage sqft not parsed`);
  return failures;
}

// Did the alert actually reach an operator? triggerNotification never throws;
// it returns { bellWritten, push }. The bell is the durable panel entry, but a
// push counts too — when admins have the bell disabled but push enabled, the
// bell is skipped yet the alert still lands, so treating that as "not
// delivered" would re-send every night instead of the weekly re-ping.
function notificationDelivered(stats) {
  if (!stats) return false;
  return Boolean(stats.bellWritten) || Number(stats.push && stats.push.sent) > 0;
}

// A counter is "at an alert point" on the run it first crosses its threshold,
// then every REPING_EVERY_RUNS runs after — so a long-broken check pages once
// up front plus a weekly reminder, never nightly. Lifted from
// event-source-health.js so both fleets escalate identically.
function atAlertPoint(count, threshold) {
  return count >= threshold && (count - threshold) % REPING_EVERY_RUNS === 0;
}

// Pure escalation decision over this run's checks + the prior consecutive-
// failure counts. Returns what to alert on, what to stay quiet about, the next
// counter per check, and which transient checks escalated via the streak
// (pendingAlerts — held back if the alert isn't delivered). No I/O, so the
// whole policy is unit-testable.
//   checks: [{ key, status: 'ok'|'transient'|'regression', details: string[] }]
//   priorCounts: { [key]: number }  (missing key = 0, i.e. a fresh check)
//   opts.stateAvailable: false ⇒ the streak store is unreadable, so we cannot
//     safely suppress — every transient fails CLOSED and pages now (a broken
//     canary that silently eats real outages is worse than a noisy one).
function decideCanaryAlert(checks, priorCounts = {}, opts = {}) {
  const { threshold = TRANSIENT_FAILURE_ALERT_THRESHOLD, stateAvailable = true } = opts;
  const alertFailures = [];
  const suppressed = [];
  const nextCounts = {};
  const pendingAlerts = [];
  for (const check of checks) {
    if (check.status === 'transient') {
      // Reaching the data failed — advance the streak; only escalate once it
      // has persisted past the threshold (and on each weekly re-ping after).
      const count = Number(priorCounts[check.key] || 0) + 1;
      nextCounts[check.key] = count;
      if (!stateAvailable) {
        // Can't trust (or advance) the streak — page now rather than suppress
        // indefinitely. Only happens when the state store itself is broken.
        alertFailures.push(...check.details.map((d) => `${d} (canary state unavailable — escalated)`));
      } else if (atAlertPoint(count, threshold)) {
        alertFailures.push(...check.details.map((d) => `${d} — ${count} days running`));
        pendingAlerts.push({ key: check.key, count });
      } else {
        suppressed.push(...check.details.map((d) => `${d} (day ${count}/${threshold})`));
      }
    } else {
      // 'ok' or 'regression' both mean the data was reachable, so the
      // can't-reach-data streak resets. A regression still alerts immediately
      // — a vanished parsing surface is never a transient blip. (No retry-hold
      // needed: a still-broken surface re-alerts on its own next run.)
      nextCounts[check.key] = 0;
      if (check.status === 'regression') alertFailures.push(...check.details);
    }
  }
  return { alertFailures, suppressed, nextCounts, pendingAlerts };
}

// Prior consecutive-failure counts keyed by check. Returns null (NOT {}) when
// the state store is unreachable so the caller can fail closed — an empty
// object means "table queried fine, no rows yet" (legitimate night 1), which
// is a different signal from "couldn't read the streak at all".
async function loadPriorCounts(keys) {
  try {
    const rows = await db('property_lookup_canary_state')
      .whereIn('check_key', keys)
      .select('check_key', 'consecutive_failures');
    return Object.fromEntries(rows.map((r) => [r.check_key, Number(r.consecutive_failures) || 0]));
  } catch (err) {
    logger.warn(`[property-lookup-canary] state load failed — failing closed (will not suppress): ${err.message}`);
    return null;
  }
}

// Persist the post-run counter + last status/detail per check (upsert), all
// checks in ONE transaction: the deploy-kill retry reads "any state row since
// the run started" as "this run finished its bookkeeping"
// (canaryStateWrittenSince), so a kill mid-write must leave no row behind.
// Best effort: a write failure is logged, never fatal — the canary's job is
// the lookup, not the bookkeeping. Detail stays county-only (PII rule).
async function persistCheckStates(checks, nextCounts) {
  try {
    await db.transaction(async (trx) => {
      for (const check of checks) {
        await trx('property_lookup_canary_state')
          .insert({
            check_key: check.key,
            consecutive_failures: Number(nextCounts[check.key] || 0),
            last_status: check.status,
            last_detail: check.details.join('; ') || null,
            last_run_at: db.fn.now(),
            updated_at: db.fn.now(),
          })
          .onConflict('check_key')
          .merge();
      }
    });
  } catch (err) {
    logger.warn(`[property-lookup-canary] state persist failed: ${err.message}`);
  }
}

// Whether a canary run has written check state at or after `since`. The
// deploy-kill retry (utils/deploy-kill-retry.js) asks this before re-running a
// killed canary: state is written last, after the alert, so a written row
// means the night's alert and streak counters are already recorded. Throws on
// a read failure — the caller skips that pass and asks again on the next.
async function canaryStateWrittenSince(since) {
  const row = await db('property_lookup_canary_state')
    .where('last_run_at', '>=', since)
    .first('check_key');
  return !!row;
}

// Public open-water coordinate in Sarasota Bay (zero PII, guaranteed FLUCCS
// 5400 BAYS AND ESTUARIES) — verifies SWFWMD 2023 Layer 3 responds and returns
// water features. Live-verified 2026-12-01.
const GOLDEN_WATER_POINT = { lat: 27.3364, lng: -82.565, label: 'SWFWMD 2023 water layer' };

async function checkSwfwmdWaterLayer() {
  let errCode = null;
  const res = await lookupWaterGisByParcel(
    { lat: GOLDEN_WATER_POINT.lat, lng: GOLDEN_WATER_POINT.lng },
    { timeoutMs: CANARY_TIMEOUT_MS, rethrowErrors: true },
  ).catch((err) => { errCode = errLabel(err); return null; });
  if (errCode) {
    return { key: 'swfwmd_water', status: 'transient', details: [`${GOLDEN_WATER_POINT.label}: lookup threw (${errCode})`] };
  }
  if (!res || res.checked !== true) {
    return { key: 'swfwmd_water', status: 'transient', details: [`${GOLDEN_WATER_POINT.label}: lookup returned no response`] };
  }
  if (res.nearWater !== true) {
    return { key: 'swfwmd_water', status: 'regression', details: [`${GOLDEN_WATER_POINT.label}: golden bay point returned no water features`] };
  }
  return { key: 'swfwmd_water', status: 'ok', details: [] };
}

// Read-only $0 regression check for vision confidence scale (owner 2026-12-01):
// catches any model change that starts emitting confidenceScore on a 0..1
// decimal scale (which Math.round collapses to 1 and breaks the 60% trust floor).
async function checkRecentVisionConfidenceScale(conn = db) {
  try {
    const res = await conn.raw(`
      SELECT COUNT(*)::int AS decimal_count
      FROM property_lookups
      WHERE updated_at >= NOW() - INTERVAL '24 hours'
        AND (
          (ai_analysis->>'confidenceScore' ~ '^[0-9]+(\\.[0-9]+){0,1}$'
            AND (ai_analysis->>'confidenceScore')::numeric > 0
            AND (ai_analysis->>'confidenceScore')::numeric <= 1)
          OR (enriched_snapshot->>'aiConfidence' ~ '^[0-9]+(\\.[0-9]+){0,1}$'
            AND (enriched_snapshot->>'aiConfidence')::numeric > 0
            AND (enriched_snapshot->>'aiConfidence')::numeric <= 1)
        )
    `);
    if (!res || !Array.isArray(res.rows)) return null;
    const count = Number(res.rows[0]?.decimal_count || 0);
    if (count > 0) {
      return {
        key: 'vision_confidence_scale',
        status: 'regression',
        details: [`Property lookup vision confidence: ${count} recent lookup(s) stored on 0-1 decimal scale instead of 0-100`],
      };
    }
    return { key: 'vision_confidence_scale', status: 'ok', details: [] };
  } catch (err) {
    logger.warn('[property-lookup-canary] vision confidence scale check skipped', { code: errLabel(err) });
    return null;
  }
}

async function runPropertyLookupCanaryInner() {
  logger.info('[property-lookup-canary] canary started', {
    parcels: GOLDEN_PARCELS.length, addressChecks: GOLDEN_PARCELS.length, pointChecks: 1,
  });

  // Classify every check this run into ok/transient/regression. Throws and
  // clean nulls are both 'transient' (couldn't reach the data); a record that
  // came back but is missing a surface is 'regression'. Only the error
  // code/name is recorded — err.message can embed the lookup URL, and the PII
  // rule (county-only labels) applies to logs and failure text alike.
  const checks = [];

  let pointErrCode = null;
  const parcel = await lookupParcelByPoint(GOLDEN_POINT.lat, GOLDEN_POINT.lng, { timeoutMs: CANARY_TIMEOUT_MS, rethrowErrors: true })
    .catch((err) => { pointErrCode = errLabel(err); return null; });
  if (pointErrCode) {
    checks.push({ key: 'fdor_point', status: 'transient', details: [`FDOR cadastral layer: golden point lookup threw (${pointErrCode})`] });
  } else if (!parcel) {
    // Layer unreachable / empty response — couldn't get the data → transient.
    checks.push({ key: 'fdor_point', status: 'transient', details: ['FDOR cadastral layer: golden point no longer resolves to a parcel'] });
  } else if (parcel.county !== GOLDEN_POINT.expectCounty) {
    // The layer WAS reachable but resolved a different county — adjacent-
    // polygon selection / a broken point→parcel handoff, exactly the
    // production break the GOLDEN_POINT comment flags. Page immediately.
    checks.push({ key: 'fdor_point', status: 'regression', details: ['FDOR cadastral layer: golden point resolves to the wrong county'] });
  } else if (parcel.paoParcelId !== GOLDEN_POINT.expectPaoParcelId) {
    checks.push({ key: 'fdor_point', status: 'regression', details: ['FDOR cadastral layer: golden point resolves to the wrong PAO parcel id'] });
  } else {
    checks.push({ key: 'fdor_point', status: 'ok', details: [] });
  }

  // Sequential on purpose — one polite hit per county a night, and a
  // shared-cause outage reads as clean per-county failure lines instead of a
  // thundering herd.
  for (const golden of GOLDEN_PARCELS) {
    let errCode = null;
    const record = await lookupPropertyFromCountyByParcel(golden.parcel, golden.parcel.situsAddress, {
      timeoutMs: CANARY_TIMEOUT_MS,
      rethrowErrors: true,
    }).catch((err) => { errCode = errLabel(err); return null; });
    const key = `golden:${golden.parcel.county}`;
    if (errCode) {
      logger.warn('[property-lookup-canary] by-parcel lookup threw', { label: golden.label, code: errCode });
      // On a timeout, probe the same county host once with a real-browser UA:
      // the same URL + bot UA answers in <1s from residential networks, so a
      // succeeding probe means the county WAF is scoring our UA from this
      // datacenter egress (fix: set COUNTY_LOOKUP_UA, no deploy), while a
      // hanging probe means the block is IP-level (fix: proxy/edge). The
      // detail names only the county — no parcel/address (PII rule).
      const probe = errCode === 'timeout' ? await probeCountyHostWithBrowserUa(golden.parcel.county) : null;
      const probeNote = probe ? ` — browser-UA probe: ${probe}` : '';
      checks.push({ key, status: 'transient', details: [`${golden.label}: by-parcel lookup threw (${errCode})${probeNote}`] });
    } else if (!record) {
      checks.push({ key, status: 'transient', details: [`${golden.label}: by-parcel lookup returned no record`] });
    } else {
      const fieldFailures = evaluateGoldenRecord(golden.label, record, { expectCageSqft: golden.expectCageSqft !== false });
      checks.push(fieldFailures.length
        ? { key, status: 'regression', details: fieldFailures }
        : { key, status: 'ok', details: [] });
    }
  }

  // Address-search half — the entry point every estimate-time lookup uses,
  // and the only path the by-parcel goldens don't cover (2026-08-05: a
  // transient Manatee address-search failure priced a lawn from vision alone
  // with zero flags while the by-parcel canary stayed green). One search
  // request per county, sequential for the same politeness reason as above;
  // same transient/regression taxonomy, streak escalation, and browser-UA
  // probe as the by-parcel checks.
  for (const golden of GOLDEN_PARCELS) {
    let errCode = null;
    const searchAddress = `${golden.parcel.situsAddress}, ${golden.parcel.situsCity}, FL`;
    const match = await searchCountyParcelByAddress(golden.parcel.county, searchAddress, { timeoutMs: CANARY_TIMEOUT_MS })
      .catch((err) => { errCode = errLabel(err); return null; });
    const key = `golden_addr:${golden.parcel.county}`;
    if (errCode) {
      logger.warn('[property-lookup-canary] address search threw', { label: golden.label, code: errCode });
      const probe = errCode === 'timeout' ? await probeCountyHostWithBrowserUa(golden.parcel.county) : null;
      const probeNote = probe ? ` — browser-UA probe: ${probe}` : '';
      checks.push({ key, status: 'transient', details: [`${golden.label}: address search threw (${errCode})${probeNote}`] });
    } else if (!match || !match.parcelId) {
      // Couldn't distinguish an empty/challenged response from a real miss —
      // transient like the by-parcel convention; the consecutive-failure
      // streak escalates a persistent miss.
      checks.push({ key, status: 'transient', details: [`${golden.label}: address search found no parcel`] });
    } else if (String(match.parcelId) !== golden.parcel.paoParcelId) {
      // The roll ANSWERED with a different parcel — candidate-builder or
      // result-picker regression. Page immediately.
      checks.push({ key, status: 'regression', details: [`${golden.label}: address search resolved the wrong parcel`] });
    } else {
      checks.push({ key, status: 'ok', details: [] });
    }
  }

  // $0 SWFWMD 2023 water/wetland layer health check (public Sarasota Bay point).
  checks.push(await checkSwfwmdWaterLayer());

  // $0 read-only DB guard: catch any vision model emitting 0..1 decimal confidence.
  checks.push(...[await checkRecentVisionConfidenceScale()].filter(Boolean));

  // Escalate against the persisted streak.
  const priorCounts = await loadPriorCounts(checks.map((c) => c.key));
  const stateAvailable = priorCounts !== null;
  const { alertFailures, suppressed, nextCounts, pendingAlerts } =
    decideCanaryAlert(checks, priorCounts || {}, { stateAvailable });

  if (suppressed.length) {
    logger.info('[property-lookup-canary] transient failures below alert threshold — suppressed', { suppressed });
  }

  let delivered = true;
  if (alertFailures.length) {
    logger.warn('[property-lookup-canary] alert-worthy failures', {
      failing: alertFailures.length,
      failures: alertFailures,
    });
    // One alert per ET day. A deploy can kill this run between the alert and
    // the state write below; the retry (utils/deploy-kill-retry.js) then runs
    // the canary again, and the key turns its alert into a no-op that still
    // reads as delivered.
    const stats = await triggerNotification('property_lookup_canary_failed', { failures: alertFailures },
      { dedupeKey: `property-lookup-canary:${etDateString(new Date())}` });
    delivered = notificationDelivered(stats);
    if (!delivered && pendingAlerts.length) {
      // The bell write didn't land (triggerNotification never throws — it
      // returns bellWritten:false). Don't "consume" the threshold crossing, or
      // a missed first alert would stay silent until the weekly re-ping. Hold
      // each escalating check one short of its alert point so the next run
      // re-crosses and retries delivery.
      for (const { key, count } of pendingAlerts) nextCounts[key] = count - 1;
      logger.warn('[property-lookup-canary] alert not delivered — held counters for retry next run', {
        checks: pendingAlerts.map((p) => p.key),
      });
    }
  } else {
    logger.info('[property-lookup-canary] no alert-worthy failures', { checks: checks.length });
  }

  // Advance the streak AFTER the delivery outcome so a failed alert can be held
  // for retry. Best-effort; a write failure just means the next run re-derives.
  await persistCheckStates(checks, nextCounts);

  return {
    ok: alertFailures.length === 0,
    failures: alertFailures,
    suppressed,
    delivered,
    checked: checks.length,
  };
}

async function runPropertyLookupCanary() {
  if (isCanaryDisabled()) {
    logger.info('[property-lookup-canary] disabled via PROPERTY_LOOKUP_CANARY_DISABLED');
    return { skipped: true, reason: 'disabled' };
  }
  return runExclusive('property-lookup-canary', runPropertyLookupCanaryInner);
}

module.exports = {
  runPropertyLookupCanary,
  canaryStateWrittenSince,
  _private: {
    GOLDEN_PARCELS,
    GOLDEN_POINT,
    GOLDEN_WATER_POINT,
    TRANSIENT_FAILURE_ALERT_THRESHOLD,
    REPING_EVERY_RUNS,
    evaluateGoldenRecord,
    checkSwfwmdWaterLayer,
    checkRecentVisionConfidenceScale,
    errLabel,
    atAlertPoint,
    decideCanaryAlert,
    notificationDelivered,
    isCanaryDisabled,
    runPropertyLookupCanaryInner,
  },
};
