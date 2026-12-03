/**
 * Newsletter event ingestion. Pulls feeds listed in the event_sources
 * table, normalizes the items into events_raw, and upserts on
 * (source_id, external_id) so re-running is idempotent and edited
 * events get refreshed.
 *
 * Handlers by feed_type:
 *   - 'rss'   → pullRssSource (P3a, rss-parser)
 *   - 'ical'  → pullIcalSource (P3b, node-ical)
 *   - 'scrape' → pullScrapeSource (P3b leg 2, Playwright + Claude
 *     extraction). For SPA event aggregators that don't expose
 *     RSS or iCal.
 *   - 'json'  → pullJsonSource: a structured JSON endpoint mapped by the
 *     adapter named in scrape_config.jsonAdapter (event-json-adapters.js),
 *     no browser and no LLM call.
 *
 * Each pull is bounded by:
 *   - 15s HTTP timeout
 *   - 200 items per feed (most local-news RSS caps at ~20-50; iCal
 *     feeds can be larger but the 90-day forward window prunes most
 *     of the tail)
 *   - 90 days forward window — events with start_at > now+90d are
 *     dropped on insert (we don't write the customer about an event
 *     three months out)
 *   - 24h post-event recap drop — events with start_at < now-24h are
 *     dropped (some feeds publish recaps after the fact)
 *
 * Per-source failure tracking:
 *   - On success: last_pull_status='success', consecutive_failures=0
 *   - On failure: increments consecutive_failures, stores last_error.
 *     The dashboard can render a health badge from this; the cron
 *     does NOT auto-disable a failing source (operator decides).
 *
 * Claude-extracted startAt (scrape pages, news-mode RSS articles) is parsed
 * through parseExtractedStartAt, NOT a bare `new Date()` — see that
 * function's header for the ET-offset-dropping bug (prod, found
 * 2026-09-27) it fixes, and extractedEventDedupKeys for the matching dedup
 * key shape (ET calendar day + ET wall-clock time, with a legacy-shape
 * fallback so the key-format change itself doesn't mint duplicates).
 */

const db = require('../models/db');
const logger = require('./logger');
const { etDateString, etParts, parseETDateTime } = require('../utils/datetime-et');
const { yieldTrackingUpdateFor, checkAndNotifySourceHealth } = require('./event-source-health');
const { mergeEvents, pickSurvivor, computeSurvivorBackfill, EVENT_MERGE_LOCK_KEY } = require('./event-dedup');
const { JSON_ADAPTERS } = require('./event-json-adapters');

// On a re-pull that moves an event's date from the PAST back into the FUTURE
// (a feed correcting/rescheduling a previously-expired event), re-queue the row
// for the normalizer by resetting normalized_at — the normalizer then recomputes
// freshness for the new date so the row isn't stuck 'expired'/'stale_recurring'
// (the editorial fetch filters exclude those). We deliberately do NOT touch
// freshness_status here: the column is NOT NULL (migration 20260524000002), so
// nulling it in the ON CONFLICT update would violate the constraint and fail the
// whole source pull. Leaving the stale status in place is harmless — the row is
// excluded for the ~1h until the next normalize run recomputes it.
//
// We ALSO set freshness_revival_pending=true — an explicit, one-shot marker the
// normalizer consumes to recompute freshness for ONLY genuinely-revived rows.
// Without it the normalizer would have to infer "was revived" from
// normalized_at IS NULL, which is not unique to revival (e.g. a geocode
// re-queue) and would let it override an admin's manual 'expired' on a row that
// ingestion never re-dated.
//
// Gated on OLD effective date < ET-midnight-today AND NEW effective date >=
// ET-midnight-today, where effective date = COALESCE(end_at, start_at). Two
// reasons for the ET-midnight boundary rather than now():
//   1. Old EFFECTIVE date (not bare start_at): an in-progress multi-day event
//      (start past, end still future) was never expirable, so it must NOT trip
//      revival on every upsert and undo an admin's manual 'expired' curation.
//   2. The SAME ET-midnight cutoff the expiry sweep uses (scheduler.js) and the
//      digest treats today as upcoming — so an event manually expired earlier
//      *today* (its effective date is today, not before midnight) is NOT past
//      by this gate and won't be revived when a source re-dates it forward.
//      now() would treat earlier-today as past and clobber that curation.
// EXCLUDED.* is the proposed insert; events_raw.* is the existing row.
const REVIVAL_COND = 'COALESCE(events_raw.end_at, events_raw.start_at) < :etMidnight AND COALESCE(EXCLUDED.end_at, EXCLUDED.start_at) >= :etMidnight';
// A still-pending row whose feed moved it to a different ET day is a new
// occurrence editorially too: re-queue it for the normalizer (freshness is
// date-dependent, e.g. a limited run's opening week) and re-open curation, so
// an earlier policy drop (e.g. "already featured this year") doesn't stick to
// next year's date. Rows with approved_via set (an operator reset one) stay
// with the operator.
const REOPEN_CURATION_COND = `(${REVIVAL_COND}) OR (events_raw.admin_status = 'pending' AND events_raw.approved_via IS NULL AND (events_raw.start_at AT TIME ZONE 'America/New_York')::date IS DISTINCT FROM (EXCLUDED.start_at AT TIME ZONE 'America/New_York')::date)`;
function revivalResetFields() {
  // ET-midnight-today as a bound timestamptz — identical to the sweep's
  // parseETDateTime(`${etDateString()}T00:00:00`) (avoids the naive-ISO leak).
  const etMidnight = parseETDateTime(`${etDateString()}T00:00:00`);
  return {
    normalized_at: db.raw(`CASE WHEN ${REOPEN_CURATION_COND} THEN NULL ELSE events_raw.normalized_at END`, { etMidnight }),
    freshness_revival_pending: db.raw(`CASE WHEN ${REOPEN_CURATION_COND} THEN true ELSE events_raw.freshness_revival_pending END`, { etMidnight }),
    // A revival is a NEW occurrence editorially — re-open auto-curation
    // (event-curation.js excludes rows with curated_at, so a previously
    // examined-but-not-approved event would otherwise never be looked at
    // again after its date moved back into the future). Safe for
    // approved rows: the curation candidate query also requires
    // admin_status='pending', so clearing the marker can't re-judge them.
    curated_at: db.raw(`CASE WHEN ${REOPEN_CURATION_COND} THEN NULL ELSE events_raw.curated_at END`, { etMidnight }),
    curation_note: db.raw(`CASE WHEN ${REOPEN_CURATION_COND} THEN NULL ELSE events_raw.curation_note END`, { etMidnight }),
    // The structured editorial assessment (2026-07-28 rubric) belongs to
    // the occurrence that was examined — a revived occurrence must start
    // clean, or a later missing/malformed reassessment would leave the
    // prior occurrence's score, codes, and evidence permanently attached.
    editorial_score: db.raw(`CASE WHEN ${REOPEN_CURATION_COND} THEN NULL ELSE events_raw.editorial_score END`, { etMidnight }),
    score_breakdown: db.raw(`CASE WHEN ${REOPEN_CURATION_COND} THEN NULL ELSE events_raw.score_breakdown END`, { etMidnight }),
    rejection_codes: db.raw(`CASE WHEN ${REOPEN_CURATION_COND} THEN NULL ELSE events_raw.rejection_codes END`, { etMidnight }),
    audience_tags: db.raw(`CASE WHEN ${REOPEN_CURATION_COND} THEN NULL ELSE events_raw.audience_tags END`, { etMidnight }),
    novelty_type: db.raw(`CASE WHEN ${REOPEN_CURATION_COND} THEN NULL ELSE events_raw.novelty_type END`, { etMidnight }),
    editorial_evidence: db.raw(`CASE WHEN ${REOPEN_CURATION_COND} THEN NULL ELSE events_raw.editorial_evidence END`, { etMidnight }),
    // Image handling (og:image backfill contract, event-image-backfill.js):
    // a feed that HAS an image always wins, but a feed null must not
    // clobber a backfilled value — EXCEPT on revival, where the old
    // occurrence's poster would be stale art for the new occurrence, so
    // the feed value (even null) is taken verbatim and the row re-probes.
    // The url-change condition mirrors the attempt-stamp reset below: an
    // image sourced from the OLD page is presumed stale once the url
    // moves, so the feed value is taken verbatim (null clears it) and
    // the re-opened backoff lets the new page be probed.
    image_url: db.raw(`CASE WHEN (${REVIVAL_COND}) OR (events_raw.event_url IS DISTINCT FROM EXCLUDED.event_url) THEN EXCLUDED.image_url ELSE COALESCE(EXCLUDED.image_url, events_raw.image_url) END`, { etMidnight }),
    // Re-open the probe backoff when the occurrence revives OR the event
    // url itself changed (the old page's failed probe says nothing about
    // the new page).
    image_backfill_attempted_at: db.raw(`CASE WHEN (${REVIVAL_COND}) OR (events_raw.event_url IS DISTINCT FROM EXCLUDED.event_url) THEN NULL ELSE events_raw.image_backfill_attempted_at END`, { etMidnight }),
  };
}

let Parser;
try {
  Parser = require('rss-parser');
} catch {
  Parser = null;
}

let ical;
try {
  ical = require('node-ical');
} catch {
  ical = null;
}

// Playwright + Anthropic SDK for the scrape handler. Both are already
// in workspace deps (Playwright via root package.json, Anthropic via
// other server services). Wrap the require() in try/catch so a fresh
// install missing them doesn't crash the whole ingestion service.
let chromium;
let playwrightRequest;
try {
  ({ chromium, request: playwrightRequest } = require('playwright'));
} catch {
  chromium = null;
  playwrightRequest = null;
}

const MODELS = require('../config/models');
const { dispatchWithFallback } = require('./llm/call');

const HTTP_TIMEOUT_MS = 15000;
// Per-request ceiling for the Claude extraction call — see
// extractEventsWithClaude.
const EXTRACTION_TIMEOUT_MS = 180000;
const MAX_ITEMS_PER_FEED = 200;
const FORWARD_WINDOW_DAYS = 90;

// Polite self-identifying UA — the default for every pull. Sources whose
// host UA-filters bots override it per-source via scrape_config.userAgent
// (never globally, so we stay identifiable everywhere we're allowed to be).
const DEFAULT_BOT_UA = 'Mozilla/5.0 (compatible; WavesNewsletterBot/1.0; +https://portal.wavespestcontrol.com)';

// Residential-egress escape hatch for hosts that block the app's
// datacenter IP outright: Visit Sarasota / Visit St. Pete 403 every prod
// pull and The Gabber serves a non-XML challenge page, while the same URLs
// answer 200 to ANY user agent (even the bot UA) from a residential
// connection — so a UA override cannot fix these, only the egress IP can.
// Opt-in per source via scrape_config.proxy='residential' so the direct
// path stays the default. The proxy itself is vendor-agnostic on purpose:
// EVENT_PULL_PROXY_URL holds the full gateway URL including credentials
// (e.g. http://user:pass@gate.vendor.example:8000), so switching vendors
// is an env edit, not a deploy. Residential bytes are per-GB billed —
// proxied scrape pulls abort image/media/font requests to keep that small.
function resolveProxyConfig(source) {
  const mode = source.scrape_config?.proxy;
  if (!mode) return null;
  if (mode !== 'residential') {
    throw new Error(`Unknown scrape_config.proxy '${mode}' — expected 'residential'`);
  }
  const raw = process.env.EVENT_PULL_PROXY_URL;
  if (!raw) {
    // Gateway not provisioned yet — fall back to a DIRECT pull rather
    // than failing. Blocked hosts then fail exactly as they did before
    // the opt-in (403/challenge, visible in source health), while a host
    // that unblocks organically recovers without an env change. A typo'd
    // mode or unparseable gateway still throws: an explicit misconfig
    // must be loud, but "not configured yet" is a pending state.
    logger.warn(`event-ingestion: source '${source.name}' opts into residential proxy but EVENT_PULL_PROXY_URL is not set — pulling direct`);
    return null;
  }
  let gateway;
  try {
    gateway = new URL(raw);
  } catch {
    throw new Error('EVENT_PULL_PROXY_URL is not a parseable URL');
  }
  return {
    server: `${gateway.protocol}//${gateway.host}`,
    ...(gateway.username ? { username: decodeURIComponent(gateway.username) } : {}),
    ...(gateway.password ? { password: decodeURIComponent(gateway.password) } : {}),
  };
}

// Best-effort city extraction from venue / location strings. Falls back
// to null when nothing recognizable. The full geocoding pass lives in
// P3b — this is just enough to populate the dashboard tile's city
// label without a Google Geocoding API call per event.
const KNOWN_CITIES = [
  'tampa', 'st petersburg', 'st pete', 'clearwater', 'gulfport',
  'bradenton', 'palmetto', 'parrish', 'lakewood ranch', 'ellenton',
  'sarasota', 'siesta key', 'longboat key', 'venice', 'nokomis',
  'osprey', 'north port', 'englewood', 'port charlotte', 'punta gorda',
  'wellen park', 'cortez', 'anna maria',
];

function extractCity(text) {
  if (!text || typeof text !== 'string') return null;
  const haystack = text.toLowerCase();
  for (const city of KNOWN_CITIES) {
    if (haystack.includes(city)) return city.replace(/\s+/g, ' ');
  }
  return null;
}

function parseDateOrNull(raw) {
  if (!raw) return null;
  try {
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) return null;
    return d;
  } catch {
    // `d` is scoped to the try block — return null directly so a single
    // malformed feed date doesn't fail the whole source ingestion run.
    return null;
  }
}

// Parse a Claude-extracted `startAt`. The extraction prompt asks for "ISO
// 8601 datetime in America/New_York timezone", but the model doesn't always
// include a UTC offset/Z suffix — sometimes it answers "2026-09-19T19:30:00"
// (naive, meant as ET wall-clock), sometimes "2026-09-19T19:30:00-04:00"
// (explicit offset). `parseDateOrNull` (bare `new Date()`) reads the naive
// form as SERVER-local time; Railway runs with TZ=UTC, so a naive "19:30:00"
// lands verbatim as 19:30 UTC instead of the correct 23:30 UTC (7:30pm EDT)
// — silently DROPPING the ET→UTC offset entirely. Because ET is always
// behind UTC, this always makes the stored instant too EARLY, never too
// late, by exactly the ET offset in force (4h EDT / 5h EST) — confirmed
// against prod on 2026-09-27: 13 of 14 near-duplicate pairs from the scrape
// extraction path differed by EXACTLY 4 hours, earlier-wrong /
// later-correct, e.g. "Sarasota Paradise vs. Greenville Triumph SC"
// (Lakewood Ranch) stored 19:30Z (wrong; a naive-string pull) alongside
// 23:30Z (right; an offset-bearing pull) for the same 7:30pm ET kickoff.
//
// Route every extracted startAt through parseETDateTime, which treats a
// naive "YYYY-MM-DDTHH:MM[:SS]" string as an ET wall-clock time (DST-safe —
// see its own header) and falls back to `new Date(input)` for anything else
// (an explicit offset, a trailing Z, or unparseable text), matching
// parseDateOrNull's behavior exactly in those cases.
const HOUR_MS = 60 * 60 * 1000;

// Date.UTC and new Date() both roll an impossible component forward into a
// later valid instant (Feb 30 -> Mar 2, 24:00 -> the next midnight,
// 99:00 -> four days on). A written date/time is real only if its components
// survive the round trip unchanged.
function isRealCalendarDateTime(year, month, day, hour = 0, minute = 0, second = 0) {
  const t = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return t.getUTCFullYear() === year && t.getUTCMonth() === month - 1 && t.getUTCDate() === day
    && t.getUTCHours() === hour && t.getUTCMinutes() === minute && t.getUTCSeconds() === second;
}

function parseExtractedStartAt(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const text = raw.trim();
  // An explicit offset or Z is unambiguous.
  const offsetForm = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)
    && text.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (offsetForm) {
    const [, y, mo, dd, h, mi, s] = offsetForm;
    if (!isRealCalendarDateTime(+y, +mo, +dd, +h, +mi, +(s || 0))) return null;
    const d = new Date(text.replace(' ', 'T'));
    return Number.isNaN(d.getTime()) ? null : d;
  }
  // Every naive form (T or space separator, optional seconds/fraction, or a
  // bare date) is an ET wall-clock time; a bare date is ET midnight.
  const m = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?$/);
  if (!m) return null; // free text ("Sept 19, 7:30 PM") would parse in server-local time: reject
  const [, y, mo, dd, h = '00', mi = '00', s = '00', fraction = ''] = m;
  if (!isRealCalendarDateTime(+y, +mo, +dd, +h, +mi, +s)) return null;
  const d = parseETDateTime(`${y}-${mo}-${dd}T${h}:${mi}:${s}`);
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return null;
  // A wall clock inside a DST change names no single instant: 2:30 AM on the
  // spring-forward Sunday never happens (parseETDateTime rolls it to 3:30)
  // and 1:30 AM on the fall-back Sunday happens twice. Rather than store a
  // guessed time, accept only a wall clock that names exactly one instant.
  const namesWallClock = (instant) => {
    const p = etParts(instant);
    return p.year === +y && p.month === +mo && p.day === +dd && p.hour === +h && p.minute === +mi;
  };
  if (!namesWallClock(d)) return null;
  if (namesWallClock(new Date(d.getTime() - HOUR_MS)) || namesWallClock(new Date(d.getTime() + HOUR_MS))) return null;
  // Milliseconds survive (truncated, as new Date() does), so the pre-fix
  // key of a "19:30:45.123" pull can still be reconstructed exactly.
  return new Date(d.getTime() + Number(`${fraction}000`.slice(0, 3)));
}

// ET wall-clock 'HH:MM' for a given instant — minute precision, matching the
// granularity Claude actually extracts (it never reports seconds).
function etWallClockHHMM(date) {
  const { hour, minute } = etParts(date);
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

// Dedup-key pair for a Claude-extracted event: the CURRENT key shape plus
// the LEGACY (pre-fix) shape for the same title+start+url, so a caller can
// migrate an existing legacy-shaped row onto the new shape instead of
// minting a duplicate purely from the key-format change (see
// upsertExtractedEvents).
//
// Current shape keys on title + ET calendar day + ET wall-clock time (HH:MM,
// not the full UTC instant) + url. This is deliberately NOT the full ISO
// instant: keying on the ET wall-clock reading — the thing the source page
// actually advertises — makes the key immune to any residual TZ-conversion
// drift in `start` (today's bug included), since two pulls that read the
// same advertised time now always land on the same wall-clock string even
// if some future bug perturbed the computed instant by seconds/ms. Minute
// precision still keeps two genuinely different same-day showtimes at the
// same URL (e.g. a 2pm matinee vs a 7:30pm evening show on one listing page)
// as distinct rows, since their HH:MM differs.
//
// Legacy shape (pre-fix) keys on title + the full UTC ISO instant + url —
// exactly what normalizeExtractedEvent computed before this change. It only
// matches an existing row whose STORED instant already equals THIS pull's
// (now-correct) `start` — i.e. a source that happened to extract the right
// time even before the fix shipped. It does NOT retroactively match a row
// still holding the old, timezone-dropped instant; reconciling those is a
// data-quality cleanup, not something a key-shape change should do own its
// own (see the ops note in ingestSource's module docstring / PR notes).
//
// A source that carries its own stable item id (a WordPress post id) passes it
// as `stableId`: the key is then that id alone, so a rescheduled or retitled
// item updates one row instead of inserting a second. external_id is unique
// per source, so the id needs no further scoping. There is no legacy shape to
// migrate, so both keys are the same.
function extractedEventDedupKeys(title, start, urlKey, stableId = '') {
  if (stableId) {
    const id = stableId.slice(0, 256);
    return { externalId: id, legacyExternalId: id };
  }
  const titleKey = title.toLowerCase().slice(0, 80);
  const startKey = start ? `${etDateString(start)}T${etWallClockHHMM(start)}` : '';
  const externalId = `${titleKey}|${startKey}|${urlKey}`.slice(0, 256);
  const legacyStartKey = start ? start.toISOString() : '';
  const legacyExternalId = `${titleKey}|${legacyStartKey}|${urlKey}`.slice(0, 256);
  return { externalId, legacyExternalId };
}

// Allowlist URL protocols. RSS data is external/untrusted; rendering a
// `javascript:` (or `data:`, etc.) URL into an <a href> would execute on
// click. Apply at ingestion boundary so bad URLs never reach the DB,
// AND at render boundary on the client (defense in depth).
function safeHttpUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.toString();
  } catch {
    return null;
  }
}

// Returns the dedup key for an RSS item. `guid` is the standard but
// some feeds omit it; fall back to `link` then a synthetic hash.
function externalIdFor(item) {
  if (item.guid) return String(item.guid).slice(0, 256);
  if (item.link) return String(item.link).slice(0, 256);
  // Synthetic fallback — lossy but stable enough that re-pulls match.
  return `${(item.title || '').slice(0, 100)}|${item.pubDate || ''}`.slice(0, 256);
}

// Escape ampersands the XML parser can't resolve. Real-world WP feeds (The
// Gabber) ship titles like "Rock & Roll" unescaped; rss-parser's strict sax
// backend fails the ENTIRE feed on one bad entity ("Invalid character in
// entity name"), and it has no tolerant option.
//
// Only the five XML-predefined entities and numeric references survive —
// sax (strict) resolves nothing else, so an entity-SHAPED reference like
// "AT&T;" or an HTML entity like "&nbsp;" would still kill the parse if
// left alone. Escaping them costs at worst a literal "&nbsp;" in a title;
// not escaping them costs the whole source.
//
// CDATA sections are opaque to the parser — entities inside them are NOT
// expanded, so rewriting them would corrupt valid titles/links. Split on
// CDATA (capture group keeps the sections at odd indexes) and escape only
// the markup between them.
const BARE_AMP_RE = /&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/g;
function escapeBareXmlEntities(xml) {
  return String(xml)
    .split(/(<!\[CDATA\[[\s\S]*?\]\]>)/)
    .map((segment, i) => (i % 2 === 1 ? segment : segment.replace(BARE_AMP_RE, '&amp;')))
    .join('');
}

// Decode the response with its DECLARED charset. resp.text() always decodes
// as UTF-8, which silently mojibakes ISO-8859-1 / Windows-1252 feeds (the
// old parseURL path honored the Content-Type charset). Header wins; fall
// back to the <?xml encoding="…"?> prolog; then UTF-8.
function decodeXmlBody(buf, contentType) {
  let charset = /charset=["']?([\w.-]+)/i.exec(contentType || '')?.[1];
  if (!charset) {
    const head = buf.subarray(0, 256).toString('latin1');
    charset = /<\?xml[^>]*encoding=["']([\w.-]+)["']/i.exec(head)?.[1];
  }
  try {
    return new TextDecoder(charset || 'utf-8', { fatal: false }).decode(buf);
  } catch {
    // Unknown/invalid charset label — UTF-8 is the least-wrong fallback.
    return buf.toString('utf8');
  }
}

async function pullRssSource(source) {
  if (!Parser) {
    throw new Error('rss-parser not installed');
  }
  const parser = new Parser({ timeout: HTTP_TIMEOUT_MS });

  // Fetch the body ourselves (same UA/timeout parseURL used) so the XML can
  // be entity-sanitized before parsing — parseURL offers no hook for that.
  const ua = source.scrape_config?.userAgent || DEFAULT_BOT_UA;
  const proxy = resolveProxyConfig(source);
  let xml;
  if (proxy) {
    // Node's fetch() can't route through a proxy without a new dependency;
    // Playwright (already a workspace dep for the scrape handler) ships an
    // HTTP client with first-class proxy support — use it for the proxied
    // path only, the direct path below keeps plain fetch.
    if (!playwrightRequest) throw new Error('playwright not installed');
    const rq = await playwrightRequest.newContext({
      proxy,
      extraHTTPHeaders: { 'User-Agent': ua },
    });
    try {
      const resp = await rq.get(source.feed_url, { timeout: HTTP_TIMEOUT_MS });
      if (!resp.ok()) throw new Error(`Status code ${resp.status()}`);
      xml = decodeXmlBody(await resp.body(), resp.headers()['content-type']);
    } finally {
      await rq.dispose().catch(() => {});
    }
  } else {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
    try {
      const resp = await fetch(source.feed_url, {
        signal: controller.signal,
        headers: { 'User-Agent': ua },
      });
      if (!resp.ok) throw new Error(`Status code ${resp.status}`);
      xml = decodeXmlBody(Buffer.from(await resp.arrayBuffer()), resp.headers.get('content-type'));
    } finally {
      clearTimeout(timer);
    }
  }

  const feed = await parser.parseString(escapeBareXmlEntities(xml));
  const items = (feed.items || []).slice(0, MAX_ITEMS_PER_FEED);

  // RSS feeds come in two shapes, selected per-source via
  // scrape_config.rssMode:
  //
  //   'news' (DEFAULT) — items are ARTICLES (weekend roundups, "things
  //     to do" columns, municipal announcements). item.pubDate is the
  //     publication date, NOT an event date — writing it to start_at
  //     dates every event "yesterday at pull time", so nothing ever
  //     lands in the forward digest window (and, historically, tier-1
  //     auto-approval — retired by the 2026-07-28 rubric — seeded junk
  //     council agendas straight into the approved pool). Articles
  //     are bundled and run through the same Claude extraction as
  //     scrape sources to pull real event dates out of the text;
  //     articles with no dated event yield nothing.
  //
  //   'calendar' — items ARE events and the item date is the event
  //     start. Opt-in only: every RSS source live today is a news
  //     feed, and pubDate-as-event-date is the default failure mode
  //     of a newly added RSS source, so news is the safe default.
  const rssMode = source.scrape_config?.rssMode === 'calendar' ? 'calendar' : 'news';
  if (rssMode === 'news') {
    return pullNewsRssItems(source, items);
  }

  const cutoffMs = Date.now() + FORWARD_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  const now = Date.now();

  let upserted = 0;
  let dropped = 0;

  for (const item of items) {
    const start = parseDateOrNull(item.isoDate || item.pubDate);
    // Drop events scheduled more than 90d out (we'd never write about
    // them in a near-term newsletter). NULL start_at is fine — those
    // are evergreen items (ongoing markets, exhibits) we keep.
    if (start && start.getTime() > cutoffMs) { dropped += 1; continue; }
    // Drop events that already happened more than 24h ago. Some RSS
    // feeds publish post-event recaps; we don't want them in tiles.
    if (start && start.getTime() < now - 24 * 60 * 60 * 1000) { dropped += 1; continue; }

    const externalId = externalIdFor(item);
    const title = (item.title || '(untitled)').slice(0, 512);
    const description = item.contentSnippet || item.content || item.summary || null;
    // Reject non-http(s) URLs at the ingestion boundary so a compromised
    // RSS feed can't seed `javascript:` (or other) links into the DB.
    const eventUrl = safeHttpUrl(item.link);
    const imageUrl = safeHttpUrl(item.enclosure?.url || item['itunes:image']?.href);
    const categories = Array.isArray(item.categories) && item.categories.length
      ? JSON.stringify(item.categories.map(String))
      : null;

    // Best-effort city from title + description; falls back to source
    // coverage_geo[0] so the tile always has *something*.
    const city = extractCity(title) || extractCity(description) || (source.coverage_geo?.[0] || null);
    // No tier-based auto-approval: since the 2026-07-28 editorial rubric,
    // EVERY automatic approval must carry a score above the absolute floor,
    // and only auto-curation computes scores. Tier-1 rows insert pending
    // like everything else and are examined at the next 6:15 curation run.

    await db('events_raw')
      .insert({
        source_id: source.id,
        external_id: externalId,
        title,
        description,
        start_at: start,
        venue_name: null, // P3b normalizer pulls these from description
        venue_address: null,
        city,
        event_url: eventUrl,
        image_url: imageUrl,
        categories,
      })
      .onConflict(['source_id', 'external_id'])
      .merge({
        title,
        description,
        start_at: start,
        city,
        event_url: eventUrl,
        categories,
        pulled_at: db.fn.now(),
        updated_at: db.fn.now(),
        ...revivalResetFields(),
      });

    upserted += 1;
  }

  return { upserted, dropped, total: items.length };
}

// ── Shared Claude event extraction ──────────────────────────────────
// Used by both the scrape handler (page mode: raw HTML from Playwright)
// and the news-RSS handler (articles mode: bundled feed items). One
// Claude call per source per run either way.

// Per-article cap keeps one long-form post from crowding everything
// else out of the bundle; the bundle cap matches the scrape handler's
// HTML truncation so both modes send Claude the same input budget.
const MAX_ARTICLE_CHARS = 2500;
const MAX_BUNDLE_CHARS = 25000;

// Bundle RSS article items into one labeled text document for
// extraction. Items are taken in feed order (newest first on every
// live feed) until the bundle budget is spent.
function buildArticleBundle(items) {
  const parts = [];
  let used = 0;
  for (const item of items) {
    // Prefer the FULL article body over the description teaser:
    // rss-parser maps <content:encoded> to item['content:encoded'] /
    // ['content:encodedSnippet'] (plain-text), while contentSnippet /
    // content come from <description>. Feeds that tease in the
    // description carry their event dates only in the encoded body.
    const content = String(
      item['content:encodedSnippet'] || item['content:encoded']
      || item.contentSnippet || item.content || item.summary || '',
    ).slice(0, MAX_ARTICLE_CHARS);
    const image = safeHttpUrl(item.enclosure?.url || item['itunes:image']?.href);
    const part = [
      `### Article ${parts.length + 1}`,
      `Title: ${item.title || '(untitled)'}`,
      `URL: ${item.link || '(none)'}`,
      `Published: ${item.isoDate || item.pubDate || '(unknown)'}`,
      image ? `Image: ${image}` : null,
      `Content: ${content}`,
    ].filter(Boolean).join('\n');
    if (used + part.length > MAX_BUNDLE_CHARS) break;
    parts.push(part);
    used += part.length;
  }
  return { text: parts.join('\n\n'), bundled: parts.length };
}

function buildExtractionSystemPrompt(source, maxEvents, mode, todayIso) {
  const intro = mode === 'articles'
    ? 'You extract upcoming public events from recent articles in a Southwest Florida local-news RSS feed.'
    : 'You extract upcoming public events from raw HTML scraped from a Southwest Florida event-listing page.';

  const modeRules = mode === 'articles'
    ? [
      '- The input is one or more articles. A single article (weekend roundup, "things to do" column) often describes several distinct events — extract each one.',
      "- An article's Published date is NOT the event date. Only use event dates stated in the text. If no specific event date is stated, skip that event.",
      "- For eventUrl: use the event's own detail-page URL when the article includes one; otherwise use the article's URL.",
      '- For imageUrl: use the article\'s Image line only when the article clearly covers that single event; null when ambiguous.',
    ]
    : [];

  return `${intro}

Today's date: ${todayIso}. Source: ${source.name} (${source.url}).

Output STRICT JSON only, no prose, with this shape:
{
  "events": [
    {
      "title": "string, the event name",
      "startAt": "ISO 8601 datetime in America/New_York timezone, or null if no specific date is given",
      "venueName": "string or null",
      "city": "lowercase city slug — sarasota | bradenton | venice | tampa | st-petersburg | clearwater | gulfport | punta-gorda | port-charlotte | englewood | north-port | lakewood-ranch | parrish | palmetto | anna-maria | siesta-key | longboat-key | etc — or null if not determinable",
      "description": "string, 1-2 short sentences describing why someone would go. May be null if no description is on the page.",
      "eventUrl": "absolute http(s) URL to the event detail page, or null",
      "imageUrl": "absolute http(s) URL of an image clearly associated with this event, or null"
    }
  ]
}

Rules:
- Skip events with no title.
- Skip events that already happened (date < today).
- Skip events more than 90 days out.
- Skip recurring/series rows that don't have a specific upcoming instance.
- Skip "View all events" or navigation links.
- Skip government/administrative items: council, committee, or board meetings, agendas, public hearings, workshops, and procurement/RFP/bid notices. Readers want things to DO, not civic process.
${modeRules.length ? `${modeRules.join('\n')}\n` : ''}- Cap output at ${maxEvents} events.
- If you can't find events, return {"events": []}.
- Return JSON only — no code fence, no commentary.`;
}

// Recover complete event objects from a possibly-truncated JSON array.
// The model emits {"events":[ {...}, {...}, ... ]}; when the response hits
// the max_tokens ceiling the trailing object is cut off mid-string and the
// whole blob fails JSON.parse (V8: "Expected ',' or ']' after array
// element …"). Rather than fail the entire pull — which trips the source's
// consecutive_failures and fires a health alert (this was The Gabber's
// 24-failed-pulls alarm) — walk the events array and keep every object that
// closed cleanly, dropping only the partial tail.
function recoverEventObjectsFromTruncatedJson(text) {
  const eventsKey = text.indexOf('"events"');
  if (eventsKey === -1) return null;
  const arrStart = text.indexOf('[', eventsKey);
  if (arrStart === -1) return null;

  const objects = [];
  let depth = 0;
  let objStart = -1;
  let inStr = false;
  let esc = false;
  for (let i = arrStart + 1; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') { if (depth === 0) objStart = i; depth += 1; }
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0 && objStart !== -1) { objects.push(text.slice(objStart, i + 1)); objStart = -1; }
    } else if (ch === ']' && depth === 0) break; // clean end of array
  }
  if (!objects.length) return null;
  const events = [];
  for (const obj of objects) {
    try { events.push(JSON.parse(obj)); } catch { /* skip a malformed object */ }
  }
  return events.length ? events : null;
}

async function extractEventsWithClaude(source, content, { mode, maxEvents, requireStart = false }) {
  if (!process.env.OPENAI_API_KEY && !process.env.ANTHROPIC_API_KEY) {
    throw new Error('Event extraction API key not configured (OPENAI_API_KEY or ANTHROPIC_API_KEY)');
  }
  // Anchor "today" in America/New_York, not UTC. The cron runs at 4am ET
  // which is in the UTC-day-overlap region; without ET anchoring the
  // prompt could tell Claude the wrong day and a same-evening event
  // gets filtered as already past, or the 90-day cutoff shifts by ±1d.
  const todayIso = etDateString(new Date());
  const systemPrompt = buildExtractionSystemPrompt(source, maxEvents, mode, todayIso);
  const wrapped = mode === 'articles' ? `<articles>\n${content}\n</articles>` : `<html>\n${content}\n</html>`;

  let accepted = null;
  let bestSalvage = null;
  let sawResponseText = false;
  const res = await dispatchWithFallback(
    MODELS.TEXT_POLICIES.eventsIngest,
    { laneId: 'events', system: systemPrompt, text: wrapped, jsonMode: false, maxTokens: 8000, timeoutMs: EXTRACTION_TIMEOUT_MS, cacheTtl: 'none' },
    {
      reserveFallbackBudget: true,
      onIncomplete: (partialText) => { sawResponseText = true; bestSalvage = pickBetterSalvage(bestSalvage, parseExtractedEventsPayload(partialText, source, { maxEvents, requireStart })); },
      validate: (result) => {
        sawResponseText = true;
        const check = parseExtractedEventsPayload(result.text, source, { maxEvents, requireStart });
        if (check.ok) { accepted = check.events; return null; }
        bestSalvage = pickBetterSalvage(bestSalvage, check);
        return check.reason;
      },
    },
  );
  if (res.ok && accepted !== null && (accepted.length > 0 || !(bestSalvage?.usableCount > 0))) return accepted;
  if (bestSalvage !== null) return bestSalvage.events;
  if (!sawResponseText) throw new Error(`Event extraction LLM unavailable (${(res.failures || []).map((f) => `${f.provider}:${f.reason}`).join(', ') || res.reason || 'all_providers_failed'})`);
  throw new Error('LLM did not return parseable JSON for event extraction');
}

function pickBetterSalvage(best, check) {
  if (!check || check.events === null) return best;
  if (!best) return check;
  if (check.usableCount !== best.usableCount) return check.usableCount > best.usableCount ? check : best;
  return check.events.length > best.events.length ? check : best;
}

function parseExtractedEventsPayload(rawText, source, { maxEvents, requireStart }) {
  const text = String(rawText || '');
  // Happy path: a complete {...} object. The regex needs a closing brace,
  // so a response truncated before ANY object closed won't match here —
  // that case falls through to recovery below rather than throwing blind.
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  let parsed = null;
  if (jsonMatch) {
    try {
      parsed = JSON.parse(jsonMatch[0]);
    } catch {
      parsed = null; // truncated/malformed — recover below
    }
  }
  if (!parsed) {
    // Defense-in-depth against truncation even with the raised cap (and
    // against an outer object that never closed): salvage the complete
    // event objects instead of dropping the whole pull.
    const recovered = recoverEventObjectsFromTruncatedJson(text);
    if (!recovered) return { ok: false, reason: 'invalid_json', events: null, usableCount: 0 };
    logger.warn(
      `[event-ingestion] recovered ${recovered.length} event(s) from truncated JSON for source ${source.id} (${source.name || source.feed_url})`,
    );
    parsed = { events: recovered };
  }
  if (!Array.isArray(parsed.events)) return { ok: false, reason: 'schema_invalid', events: [], usableCount: 0 };
  const events = parsed.events.slice(0, maxEvents);
  // Malformed members (not an object, no string title, a non-text field, an
  // unparseable startAt) never reach the caller: a null member used to throw
  // inside the usability check or mid-upsert after the call was accepted, and
  // a non-string title/description was stored as "[object Object]"; any such
  // member fails the row (Codex r8 + review on #4884). A nonempty batch where
  // every well-formed entry still fails normalizeExtractedEvent (e.g. all out
  // of the date window) answered nothing usable either. An intentionally
  // empty array ({"events":[]}) stays a success.
  const wellFormed = events.filter(isWellFormedExtractedEvent);
  const nowMs = Date.now();
  const usableCount = wellFormed.filter((ev) => normalizeExtractedEvent(source, ev, nowMs, { requireStart }) !== null).length;
  const invalidBatch = wellFormed.length < events.length || (events.length > 0 && usableCount === 0);
  return invalidBatch
    ? { ok: false, reason: 'schema_invalid', events: wellFormed, usableCount }
    : { ok: true, reason: null, events: wellFormed, usableCount };
}

// An extracted event in the prompt's shape: an object with a non-blank
// string title; every other field a string or null; a startAt, when given,
// that parses unambiguously.
const EXTRACTED_EVENT_TEXT_FIELDS = ['startAt', 'venueName', 'city', 'description', 'eventUrl', 'imageUrl'];
function isWellFormedExtractedEvent(ev) {
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return false;
  if (typeof ev.title !== 'string' || !ev.title.trim()) return false;
  if (!EXTRACTED_EVENT_TEXT_FIELDS.every((k) => ev[k] === undefined || ev[k] === null || typeof ev[k] === 'string')) return false;
  // Same parser normalization uses, so an accepted startAt is one that reads
  // unambiguously (ISO with offset, or a naive ET date/time).
  return !(typeof ev.startAt === 'string' && ev.startAt.trim() && !parseExtractedStartAt(ev.startAt));
}

// The dedup key a trusted item names for itself, or '' (derived key applies).
function trustedStableId(ev, opts) {
  if (!opts.trustStableIds || typeof ev?.externalId !== 'string') return '';
  return ev.externalId.trim();
}

/**
 * Validate one Claude-extracted event and shape it for upsert.
 * Pure — returns null when the event should be dropped, else
 * { row, legacyExternalId } where row holds the events_raw columns and
 * legacyExternalId is the pre-key-shape-change dedup key for the same
 * title+start+url (see extractedEventDedupKeys / upsertExtractedEvents).
 *
 * opts.requireStart — drop events without a parseable start date.
 * News-mode RSS sets this: the articles contract says "no stated event
 * date → no event", and an undated article summary can never enter the
 * digest but WOULD clutter the inbox/dashboard (the events endpoint
 * includes NULL start_at rows). Page mode keeps undated events —
 * ongoing exhibits/markets on real event pages are legitimate.
 *
 * opts.trustStableIds — honor ev.externalId as the dedup key. Only the JSON
 * pull sets it (its adapters read the publisher's own item id); model-written
 * scrape and news-RSS output never does, so a model-emitted externalId cannot
 * pick or collide with a row key.
 * opts.ignoreWindow — skip the forward/recap window. Used only to apply a
 * publisher's reschedule to a row that already exists (see upsertExtractedEvents).
 */
function normalizeExtractedEvent(source, ev, nowMs, opts = {}) {
  const cutoffMs = nowMs + FORWARD_WINDOW_DAYS * 24 * 60 * 60 * 1000;

  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return null;
  const title = typeof ev.title === 'string' ? ev.title.trim().slice(0, 512) : '';
  if (!title) return null;

  const start = parseExtractedStartAt(ev.startAt);
  if (opts.requireStart && !start) return null;
  if (!opts.ignoreWindow && start && start.getTime() > cutoffMs) return null;
  if (!opts.ignoreWindow && start && start.getTime() < nowMs - 24 * 60 * 60 * 1000) return null;

  // Compute canonicalized fields BEFORE the dedup key so the key is
  // stable across pulls. Claude's raw startAt/eventUrl strings can
  // drift between runs (different timezone formatting, trailing
  // slashes, etc) — the parsed Date's ET wall-clock reading and the
  // safeHttpUrl() canonical form don't.
  const description = typeof ev.description === 'string' && ev.description ? ev.description.slice(0, 2000) : null;
  const venueName = typeof ev.venueName === 'string' && ev.venueName ? ev.venueName.slice(0, 256) : null;
  // events_raw.event_url / image_url are varchar(1024); a longer URL would
  // fail the upsert and abort the pull, so it is dropped like an unsafe one.
  const fitUrl = (u) => (u && u.length <= 1024 ? u : null);
  const eventUrl = fitUrl(safeHttpUrl(ev.eventUrl));
  const imageUrl = fitUrl(safeHttpUrl(ev.imageUrl));

  // Synthesize a stable dedup key from canonical title+date+url — see
  // extractedEventDedupKeys for the shape and why it keys on the ET
  // wall-clock time rather than the full UTC instant. Extracted events
  // don't have a UID/guid, so we key on the post-normalization fields.
  // Title is lowercased so casing drift from Claude (e.g. "Boat Parade" vs
  // "BOAT PARADE") doesn't create duplicates either.
  const { externalId, legacyExternalId } = extractedEventDedupKeys(title, start, eventUrl || '', trustedStableId(ev, opts));

  // Clamp to varchar(128) — events_raw.city per migration
  // 20260427000003. Claude can return long location strings; without
  // the slice the INSERT throws "value too long for type character
  // varying(128)" and bubbles out of the loop, failing the whole
  // source pull and dropping remaining events.
  const city = (typeof ev.city === 'string' && ev.city.trim())
    ? ev.city.trim().toLowerCase().slice(0, 128)
    : (source.coverage_geo?.[0] || null);

  // No tier-based auto-approval (2026-07-28 rubric): every automatic
  // approval must carry an editorial score above the absolute floor, and
  // only auto-curation computes scores — a tier-1 row that skipped the
  // rubric would ship with editorial_score/rejection_codes NULL and no
  // floor applied. All rows insert pending; curation examines them at
  // the next 6:15 run.
  return {
    row: {
      source_id: source.id,
      external_id: externalId,
      title,
      description,
      start_at: start,
      venue_name: venueName,
      city,
      event_url: eventUrl,
      image_url: imageUrl,
    },
    legacyExternalId,
  };
}

// Follow merged_into to the row a merge chain finally points at. mergeEvents
// lets a former survivor be merged again later, so one hop is not enough.
async function finalSurvivorId(id) {
  let current = id;
  for (let hop = 0; hop < 10; hop += 1) {
    const found = await db('events_raw').select('id', 'merged_into').where({ id: current }).first();
    if (!found || !found.merged_into) return found ? found.id : null;
    current = found.merged_into;
  }
  return null;
}

// Move an existing row stored under the older dedup-key shape (the full UTC
// instant) onto the current key, so this pull updates it instead of minting a
// duplicate. When a row already holds the current key (a rolling deploy), the
// pair is merged instead:
// pickSurvivor's featured > approved > pending precedence decides which row
// lives, and a merged-away current-key row sends the legacy row to its final
// survivor.
async function reconcileLegacyKey(sourceId, currentKey, legacyKey) {
  let renamed = 0;
  try {
    renamed = await db('events_raw')
      .where({ source_id: sourceId, external_id: legacyKey })
      .whereNotExists(db('events_raw').select(1).where({ source_id: sourceId, external_id: currentKey }))
      .update({ external_id: currentKey });
  } catch (err) {
    // An overlapping pull of the same source took the current key first (the
    // unique (source_id, external_id) index); the rest of this batch goes on.
    logger.warn(`[event-ingestion] legacy-key rename skipped for source ${sourceId}: ${err.message}`);
    return;
  }
  if (renamed) return;

  const legacyRow = await db('events_raw')
    .where({ source_id: sourceId, external_id: legacyKey })
    .whereNull('merged_into')
    .first();
  if (!legacyRow) return;
  const currentRow = await db('events_raw').where({ source_id: sourceId, external_id: currentKey }).first();
  if (!currentRow || currentRow.id === legacyRow.id) return;

  try {
    if (currentRow.merged_into) {
      const survivorId = await finalSurvivorId(currentRow.merged_into);
      if (survivorId === legacyRow.id) {
        // The live survivor is the legacy row itself: move the current key
        // off the merged-away row onto it, so this and later pulls update
        // the live row instead of the dead one.
        // Same advisory lock mergeEvents takes, so a concurrent merge can't
        // move either row mid-transfer; both updates must land or it rolls
        // back (the caller's upsert then just updates the dead row, as before).
        await db.transaction(async (trx) => {
          await trx.raw('SELECT pg_advisory_xact_lock(?)', [EVENT_MERGE_LOCK_KEY]);
          const retired = await trx('events_raw')
            .where({ id: currentRow.id, external_id: currentKey })
            .whereNotNull('merged_into')
            .update({ external_id: `retired:${currentRow.id}`, updated_at: trx.fn.now() });
          const moved = await trx('events_raw').where({ id: legacyRow.id }).whereNull('merged_into')
            .update({ external_id: currentKey, updated_at: trx.fn.now() });
          if (retired !== 1 || moved !== 1) throw new Error('legacy-key transfer raced a merge — rolled back');
        });
      } else if (survivorId) {
        // Survivor is another listing (cross-source dedup): the merged row
        // keeps this source's key, as every cross-source merged row does.
        const survivor = await db('events_raw').where({ id: survivorId }).first();
        await mergeEvents(survivorId, [legacyRow.id], { backfill: computeSurvivorBackfill(survivor || {}, [legacyRow]) });
      }
      return;
    }
    // Every merge below carries the loser's event_url/image_url onto a
    // survivor that lacks them, as autoMergeDuplicates does, so retiring the
    // row that held a backfilled image never leaves the live event without it.
    if (pickSurvivor([currentRow, legacyRow]).id === currentRow.id) {
      await mergeEvents(currentRow.id, [legacyRow.id], { backfill: computeSurvivorBackfill(currentRow, [legacyRow]) });
      return;
    }
    // The legacy row survives and takes the current key in the same
    // transaction as the merge; the loser moves to a bounded retired key
    // (external_id is varchar(256)).
    await mergeEvents(legacyRow.id, [currentRow.id], {
      backfill: computeSurvivorBackfill(legacyRow, [currentRow]),
      afterMerge: async (trx) => {
        await trx('events_raw').where({ id: currentRow.id })
          .update({ external_id: `retired:${currentRow.id}`, updated_at: trx.fn.now() });
        await trx('events_raw').where({ id: legacyRow.id })
          .update({ external_id: currentKey, updated_at: trx.fn.now() });
      },
    });
  } catch (err) {
    // A concurrent pull or merge already resolved this pair; the next pull
    // retries if it is still unresolved.
    logger.warn(`[event-ingestion] legacy-key merge skipped for source ${sourceId}: ${err.message}`);
  }
}

// Pre-fix rows extracted from a naive time were stored with the ET wall
// clock read as UTC (7:30 PM ET became 19:30Z), under a legacy key built from
// that shifted instant. A shifted key can't be migrated automatically (in EDT
// a 7 PM event's shifted key equals a real 3 PM showtime's correct key), so
// after a pull such a row is QUARANTINED instead: rejected with a suppression
// reason, which keeps it out of every newsletter unless an operator
// re-approves it. Only PENDING rows this pull did not refresh are touched,
// because that same key can be a genuine matinee a partial pull left out:
// an approved or featured row is an editorial decision this guess never
// overrides (every known pre-fix pair in prod was pending/pending at
// 2026-09-28), and a quarantined pending row carries the reason an operator
// needs to restore it. Nothing is deleted or re-timed. The sweep can only
// ever match a pre-fix row: since the fix, extraction writes the ET
// wall-clock key (no ':00.000Z' instant), and RSS/iCal rows key on their
// guid, link or uid, so no row written later can hold a shifted legacy key.
const TZ_SHIFT_QUARANTINE = 'tz_shift_quarantine';

function shiftedLegacyKey(title, start, urlKey) {
  if (!start) return null;
  // Seconds and milliseconds carry over: the old parser kept "19:30:45.123"
  // as 19:30:45.123Z.
  const seconds = String(etParts(start).second).padStart(2, '0');
  const millis = String(start.getUTCMilliseconds()).padStart(3, '0');
  const shiftedIso = `${etDateString(start)}T${etWallClockHHMM(start)}:${seconds}.${millis}Z`;
  if (shiftedIso === start.toISOString()) return null;
  return `${title.toLowerCase().slice(0, 80)}|${shiftedIso}|${urlKey}`.slice(0, 256);
}

async function quarantineShiftedLegacyRows(sourceId, pulledRows, batchStartedAt) {
  let quarantined = 0;
  for (const row of pulledRows) {
    const key = shiftedLegacyKey(row.title, row.start_at, row.event_url || '');
    if (!key) continue;
    // Rejection is the durable quarantine: normalization never changes an
    // admin decision (a freshness flag would be recomputed), rejected rows
    // never ship, and an operator can re-approve a genuine showtime. Each row
    // is quarantined at most once: approved_via 'tz_shift_quarantine' marks
    // it, and an operator's later re-approval (which leaves approved_via
    // alone) is never overridden by a later partial pull.
    quarantined += await db('events_raw')
      .where({ source_id: sourceId, external_id: key })
      .whereNull('merged_into')
      .where('pulled_at', '<', batchStartedAt)
      .where('admin_status', 'pending')
      .where((q) => q.whereNull('approved_via').orWhereNot('approved_via', TZ_SHIFT_QUARANTINE))
      .update({
        admin_status: 'rejected',
        approved_via: TZ_SHIFT_QUARANTINE,
        suppression_reason: `Possible time-shifted duplicate (pre-2026-09-28 parsing bug) of the listing now at ${etWallClockHHMM(row.start_at)} ET. Re-approve if this showtime is real.`.slice(0, 255),
        updated_at: db.fn.now(),
      });
  }
  return quarantined;
}

async function normalizeRescheduleOfKnownItem(source, ev, nowMs, opts) {
  const stableId = trustedStableId(ev, opts);
  if (!stableId) return null;
  const known = await db('events_raw').where({ source_id: source.id, external_id: stableId.slice(0, 256) }).first('id');
  return known ? normalizeExtractedEvent(source, ev, nowMs, { ...opts, ignoreWindow: true }) : null;
}

async function upsertExtractedEvents(source, claudeEvents, opts = {}) {
  const nowMs = Date.now();
  // Rows this batch refreshes get pulled_at >= this; a small margin absorbs
  // app/DB clock skew.
  const batchStartedAt = new Date(nowMs - 1000);
  const pulledRows = [];
  let upserted = 0;
  let dropped = 0;

  for (const ev of claudeEvents) {
    let normalized = normalizeExtractedEvent(source, ev, nowMs, opts);
    if (!normalized) {
      // A publisher that moves an item it already gave us outside the window
      // (or into the past) must still update that row, or it stays eligible
      // under its old date. New items outside the window stay dropped.
      normalized = await normalizeRescheduleOfKnownItem(source, ev, nowMs, opts);
    }
    if (!normalized) { dropped += 1; continue; }
    const { row, legacyExternalId } = normalized;
    // Only the exact-instant legacy key is migrated automatically; rows at a
    // shifted instant are quarantined after the batch (see above).
    if (legacyExternalId && legacyExternalId !== row.external_id) {
      await reconcileLegacyKey(source.id, row.external_id, legacyExternalId);
    }

    await db('events_raw')
      .insert(row)
      .onConflict(['source_id', 'external_id'])
      .merge({
        title: row.title,
        description: row.description,
        start_at: row.start_at,
        venue_name: row.venue_name,
        city: row.city,
        event_url: row.event_url,
        pulled_at: db.fn.now(),
        updated_at: db.fn.now(),
        ...revivalResetFields(),
      });

    pulledRows.push(row);
    upserted += 1;
  }

  const quarantined = await quarantineShiftedLegacyRows(source.id, pulledRows, batchStartedAt);
  if (quarantined) logger.warn(`[event-ingestion] quarantined ${quarantined} possible time-shifted legacy row(s) for source ${source.id}`);

  return { upserted, dropped };
}

// News-mode RSS: bundle the feed's articles and extract real, dated
// events from their text. Returns the same shape as the other pull
// handlers so ingestSource logging/health stays uniform.
async function pullNewsRssItems(source, items) {
  if (!items.length) return { upserted: 0, dropped: 0, total: 0 };
  const cfg = source.scrape_config || {};
  const maxEvents = Math.max(3, Math.min(30, Number(cfg.maxEvents) || 15));

  const { text, bundled } = buildArticleBundle(items);
  if (!text.trim()) return { upserted: 0, dropped: 0, total: 0 };

  // requireStart: the articles contract is "no stated event date → no
  // event" — enforce it even when the model ignores the prompt rule (also
  // forwarded into extractEventsWithClaude's own usability check above).
  const claudeEvents = await extractEventsWithClaude(source, text, { mode: 'articles', maxEvents, requireStart: true });
  const { upserted, dropped } = await upsertExtractedEvents(source, claudeEvents, { requireStart: true });
  return { upserted, dropped, total: claudeEvents.length, articlesBundled: bundled };
}

// node-ical's `vevent` records use unconventional shapes:
//   - .uid is the dedup key (RFC 5545 UID)
//   - .start / .end are JS Date objects already (when present)
//   - .summary is the title
//   - .description is the body (may contain HTML or plain text)
//   - .location is a free-form venue/address string
//   - .url is the event URL (when present)
//   - Recurring events expose .rrule. We do not expand every occurrence, but
//     we persist the authoritative RRULE frequency so a title such as
//     "Sunset Yoga" cannot be mistaken for a one-time event merely because
//     its prose omits "weekly".
function recurrenceMetadataFromIcalEvent(event = {}) {
  const rrule = event.rrule;
  if (!rrule) return null;

  const rawFreq = rrule?.origOptions?.freq ?? rrule?.options?.freq;
  const numericFrequency = {
    0: 'annual', // rrule package: YEARLY
    1: 'monthly',
    2: 'weekly',
    3: 'daily',
  }[rawFreq];
  let recurrenceType = numericFrequency;
  if (!recurrenceType) {
    const ruleText = [
      rrule?.options?.rrule,
      typeof rrule?.toString === 'function' ? rrule.toString() : rrule,
    ].filter(Boolean).join(';').toUpperCase();
    if (/FREQ=YEARLY/.test(ruleText)) recurrenceType = 'annual';
    else if (/FREQ=MONTHLY/.test(ruleText)) recurrenceType = 'monthly';
    else if (/FREQ=WEEKLY/.test(ruleText)) recurrenceType = 'weekly';
    else if (/FREQ=DAILY/.test(ruleText)) recurrenceType = 'daily';
    else recurrenceType = 'custom';
  }

  if (recurrenceType === 'annual') {
    return {
      event_type: 'annual',
      recurrence_type: 'annual',
      freshness_status: 'fresh_annual',
      freshness_score: 95,
      routine: false,
    };
  }
  return {
    event_type: 'recurring_series',
    recurrence_type: recurrenceType,
    freshness_status: 'stale_recurring',
    freshness_score: 10,
    routine: true,
  };
}

async function pullIcalSource(source) {
  if (!ical) {
    throw new Error('node-ical not installed');
  }

  // node-ical exposes a fromURL helper that handles the fetch +
  // parse in one shot. The default 5s timeout is too tight for some
  // CivicPlus / GrowthZone feeds that serve large calendars; bump
  // to match the RSS timeout (15s).
  const events = await new Promise((resolve, reject) => {
    ical.async.fromURL(
      source.feed_url,
      {
        timeout: HTTP_TIMEOUT_MS,
        headers: {
          // Polite bot UA by default; per-source browser-UA override for
          // hosts that UA-filter bots (e.g. Visit Venice's WAF serves the
          // iCal feed a 403 to non-browser UAs). Same convention as RSS.
          'User-Agent': source.scrape_config?.userAgent || DEFAULT_BOT_UA,
        },
      },
      (err, data) => {
        if (err) reject(err);
        else resolve(data || {});
      },
    );
  });

  // node-ical returns an object keyed by UID with mixed types
  // (vevent, vcalendar, vtimezone, etc). Filter to vevent only.
  const vevents = Object.values(events)
    .filter((e) => e && e.type === 'VEVENT')
    .slice(0, MAX_ITEMS_PER_FEED);

  const cutoffMs = Date.now() + FORWARD_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  const now = Date.now();

  let upserted = 0;
  let dropped = 0;

  for (const ev of vevents) {
    const start = parseDateOrNull(ev.start);
    const end = parseDateOrNull(ev.end);

    if (start && start.getTime() > cutoffMs) { dropped += 1; continue; }
    if (start && start.getTime() < now - 24 * 60 * 60 * 1000) { dropped += 1; continue; }

    // UID is the standard iCal dedup key (RFC 5545). Always present
    // on real feeds; synthesize from title+start as a fallback for
    // malformed feeds that omit it.
    const externalId = String(ev.uid || `${(ev.summary || '').slice(0, 100)}|${ev.start || ''}`).slice(0, 256);
    const title = (ev.summary || '(untitled)').toString().slice(0, 512);
    const description = ev.description ? String(ev.description) : null;
    const eventUrl = safeHttpUrl(ev.url);
    const venueName = ev.location ? String(ev.location).slice(0, 256) : null;
    const recurrence = recurrenceMetadataFromIcalEvent(ev);

    // Best-effort city from title/description/location; falls back to
    // source.coverage_geo[0] just like the RSS handler.
    const city = extractCity(title)
      || extractCity(description)
      || extractCity(venueName)
      || (source.coverage_geo?.[0] || null);
    // No tier-based auto-approval — see the rubric note in the RSS handler.

    await db('events_raw')
      .insert({
        source_id: source.id,
        external_id: externalId,
        title,
        description,
        start_at: start,
        end_at: end,
        venue_name: venueName,
        venue_address: null,
        city,
        event_url: eventUrl,
        image_url: null, // iCal spec doesn't carry images
        categories: null,
        ...(recurrence && {
          event_type: recurrence.event_type,
          recurrence_type: recurrence.recurrence_type,
          freshness_status: recurrence.freshness_status,
          freshness_score: recurrence.freshness_score,
        }),
      })
      .onConflict(['source_id', 'external_id'])
      .merge({
        title,
        description,
        start_at: start,
        end_at: end,
        venue_name: venueName,
        city,
        event_url: eventUrl,
        ...(recurrence && {
          event_type: recurrence.event_type,
          recurrence_type: recurrence.recurrence_type,
          freshness_status: recurrence.freshness_status,
          freshness_score: recurrence.freshness_score,
        }),
        pulled_at: db.fn.now(),
        updated_at: db.fn.now(),
        ...revivalResetFields(),
      });

    upserted += 1;
  }

  return { upserted, dropped, total: vevents.length };
}

// Playwright + Claude scrape handler. For SPA event aggregators that
// don't expose RSS or iCal (Visit Sarasota, Visit Tampa Bay, Patch.com,
// chamber-of-commerce calendar pages, etc.). Flow:
//
//   1. Playwright launches headless Chromium, navigates to feed_url,
//      waits for network-idle so the SPA hydrates.
//   2. Optionally selects the listing container (per
//      source.scrape_config.contentSelector — defaults to <body>).
//      Falls back to body if the selector isn't found.
//   3. Strips scripts/styles, takes the inner HTML, truncates to
//      ~25k chars (more than enough for ~30 event tiles, well under
//      Claude's input cap with margin).
//   4. Sends to Claude (WORKHORSE) with a strict-JSON-output prompt
//      asking for {events: [{title, startAt, venueName, city, description, eventUrl}]}.
//   5. Validates each event, applies the same forward-window +
//      recap-drop filters as RSS/iCal, upserts into events_raw.
//
// Per-source flexibility lives in event_sources.scrape_config (jsonb):
//   - contentSelector?: CSS selector for the listing container
//   - waitForSelector?: optional selector to await before extraction
//   - maxEvents?:        cap on events Claude is asked to extract (default 15)
//
// Cost: ~$0.05/scrape with WORKHORSE on a 25k-char SPA. At a daily
// cron with 5-10 scrape sources, that's ~$0.25-0.50/day.
//
// Browser lifecycle: caller (ingestSource) opens one browser per
// scrape pull. For high-volume scraping we'd reuse a browser across
// multiple sources in one ingest run — current volume doesn't justify
// the bookkeeping; revisit if scrape source count grows past ~10.
async function pullScrapeSource(source) {
  if (!chromium) throw new Error('playwright not installed');
  if (!process.env.OPENAI_API_KEY && !process.env.ANTHROPIC_API_KEY) {
    throw new Error('Event extraction API key not configured (OPENAI_API_KEY or ANTHROPIC_API_KEY)');
  }

  const cfg = source.scrape_config || {};
  const contentSelector = cfg.contentSelector || 'body';
  const waitForSelector = cfg.waitForSelector || null;
  const maxEvents = Math.max(3, Math.min(30, Number(cfg.maxEvents) || 15));
  // DMO/tourism sites run analytics + ad beacons that keep the network
  // busy indefinitely — goto(networkidle) at 15s hard-failed Visit
  // Sarasota / Visit St. Pete every day for weeks. Land on
  // domcontentloaded (30s ceiling, overridable per source), then give
  // hydration a best-effort settle window instead of a hard gate.
  const gotoTimeoutMs = Math.max(5000, Math.min(60000, Number(cfg.gotoTimeoutMs) || 30000));
  const proxy = resolveProxyConfig(source);

  const browser = await chromium.launch({ headless: true, ...(proxy ? { proxy } : {}) });
  let html;
  try {
    const context = await browser.newContext({
      // Per-source browser-UA override — same convention as the RSS and
      // iCal handlers (this path previously hardcoded the bot UA, leaving
      // scrape sources no lever against UA-filtering hosts).
      userAgent: cfg.userAgent || DEFAULT_BOT_UA,
      viewport: { width: 1280, height: 1024 },
    });
    const page = await context.newPage();
    if (proxy) {
      // Residential-proxy bytes are per-GB billed and images/media/fonts
      // contribute nothing to text extraction — drop them on proxied
      // pulls only, so direct pulls render exactly as before.
      await page.route('**/*', (route) => (
        ['image', 'media', 'font'].includes(route.request().resourceType())
          ? route.abort()
          : route.continue()
      ));
    }
    const response = await page.goto(source.feed_url, { timeout: gotoTimeoutMs, waitUntil: 'domcontentloaded' });
    // A bot wall / 404 serves a perfectly parseable error page — without
    // this gate the LLM extracts zero events from "Access Denied" and the
    // pull records a healthy 'success' (the Akamai-walled city sites sat
    // green for weeks while yielding nothing). Surface it as the failure
    // it is so consecutive_failures/health escalation see it.
    if (response && response.status() >= 400) {
      throw new Error(`HTTP ${response.status()} from ${source.feed_url}`);
    }
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    if (waitForSelector) {
      await page.waitForSelector(waitForSelector, { timeout: HTTP_TIMEOUT_MS }).catch(() => {});
    }
    // Pull the listing container (or body), strip scripts/styles in-page
    // before extracting innerHTML so we don't send useless markup to
    // Claude. Falls back to body if the selector misses OR if the
    // selector itself is invalid CSS (operator typo in scrape_config
    // would otherwise throw a SyntaxError that fails the whole pull
    // every run until edited).
    /* global document -- the evaluate callback runs in the page's browser context */
    html = await page.evaluate((sel) => {
      let root = document.body;
      if (sel && sel !== 'body') {
        try {
          const found = document.querySelector(sel);
          if (found) root = found;
        } catch {
          // Invalid CSS selector — degrade to body.
        }
      }
      const clone = root.cloneNode(true);
      clone.querySelectorAll('script, style, noscript, svg').forEach((n) => n.remove());
      return clone.innerHTML || '';
    }, contentSelector);
  } finally {
    await browser.close().catch(() => {});
  }

  // Truncate. Cheap insurance against runaway pages. Default 25k;
  // per-source override (clamped to 60k) for heavy page-builder sites
  // (Selby's Divi markup runs 796KB — its server-rendered events sat
  // past the cut, so extraction silently saw none) — prefer setting
  // contentSelector first, the budget bump is the fallback.
  const TRUNC = Math.max(10000, Math.min(60000, Number(cfg.maxHtmlChars) || 25000));
  const truncated = html.length > TRUNC ? html.slice(0, TRUNC) : html;

  // Shared Claude extraction + validated upsert — same path the
  // news-RSS handler uses, in page mode.
  const claudeEvents = await extractEventsWithClaude(source, truncated, { mode: 'page', maxEvents });
  const { upserted, dropped } = await upsertExtractedEvents(source, claudeEvents);
  return { upserted, dropped, total: claudeEvents.length };
}

// JSON feed handler: fetch the endpoint (following WordPress-style paging),
// map every item through the source's adapter, then reuse the scrape path's
// validation + upsert so windows, ET parsing and dedup keys stay in one place.
const MAX_JSON_PAGES = 5;
// A real page is ~200 KB (100 items); anything near this is a wrong or hostile
// endpoint, so it is refused before parsing instead of buffered whole.
const MAX_JSON_BYTES = 4 * 1024 * 1024;

// Read a fetch Response body up to maxBytes and parse it as JSON. The
// Content-Length header rejects an oversized page up front; the running byte
// count rejects one that lies about it (or is chunked) before it is buffered.
async function readJsonBodyCapped(resp, maxBytes = MAX_JSON_BYTES) {
  const tooBig = () => new Error(`JSON response larger than ${maxBytes} bytes`);
  const declared = Number(resp.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await resp.body?.cancel().catch(() => {});
    throw tooBig();
  }
  const chunks = [];
  let received = 0;
  if (resp.body) {
    const reader = resp.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > maxBytes) {
        await reader.cancel().catch(() => {});
        throw tooBig();
      }
      chunks.push(value);
    }
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function fetchJsonPages(source) {
  const ua = source.scrape_config?.userAgent || DEFAULT_BOT_UA;
  const items = [];
  for (let page = 1; page <= MAX_JSON_PAGES && items.length < MAX_ITEMS_PER_FEED; page += 1) {
    const url = new URL(source.feed_url);
    if (page > 1) url.searchParams.set('page', String(page));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
    let totalPages = 1;
    try {
      const resp = await fetch(url, { signal: controller.signal, headers: { 'User-Agent': ua, Accept: 'application/json' } });
      if (!resp.ok) throw new Error(`Status code ${resp.status}`);
      totalPages = Number(resp.headers.get('x-wp-totalpages')) || 1;
      const body = await readJsonBodyCapped(resp);
      if (!Array.isArray(body)) throw new Error('JSON feed is not an array');
      items.push(...body);
    } finally {
      clearTimeout(timer);
    }
    if (page >= totalPages) break;
  }
  return items;
}

async function pullJsonSource(source) {
  const adapter = JSON_ADAPTERS[source.scrape_config?.jsonAdapter];
  if (!adapter) throw new Error(`Unknown scrape_config.jsonAdapter '${source.scrape_config?.jsonAdapter}'`);
  const events = adapter(await fetchJsonPages(source)).slice(0, MAX_ITEMS_PER_FEED);
  // Adapter items carry the publisher's own id, so their keys are trusted.
  const { upserted, dropped } = await upsertExtractedEvents(source, events, { trustStableIds: true });
  return { upserted, dropped, total: events.length };
}

async function ingestSource(source) {
  const startedAt = Date.now();
  try {
    let result;
    if (source.feed_type === 'rss') {
      result = await pullRssSource(source);
    } else if (source.feed_type === 'ical') {
      result = await pullIcalSource(source);
    } else if (source.feed_type === 'scrape') {
      result = await pullScrapeSource(source);
    } else if (source.feed_type === 'json') {
      result = await pullJsonSource(source);
    } else {
      // Unknown feed_type — skip gracefully so the cron can pre-seed
      // sources without failing. Don't increment consecutive_failures
      // (those are for real failures).
      logger.warn(`[event-ingestion] Skipping ${source.name} — feed_type=${source.feed_type} not implemented`);
      return { source: source.name, skipped: true };
    }

    await db('event_sources').where({ id: source.id }).update({
      last_pulled_at: db.fn.now(),
      last_pull_status: 'success',
      last_error: null,
      consecutive_failures: 0,
      // Zero-yield tracking: a pull that "succeeds" with 0 events run
      // after run is a broken source wearing a green badge.
      ...yieldTrackingUpdateFor(result.upserted || 0),
      updated_at: db.fn.now(),
    });

    const ms = Date.now() - startedAt;
    logger.info(
      `[event-ingestion] ${source.name}: ${result.upserted} upserted, ${result.dropped} dropped (window/recap), ${ms}ms`
    );
    return { source: source.name, ...result, ms };
  } catch (err) {
    const ms = Date.now() - startedAt;
    await db('event_sources').where({ id: source.id })
      .update({
        last_pulled_at: db.fn.now(),
        last_pull_status: 'error',
        last_error: String(err.message || err).slice(0, 1024),
        consecutive_failures: db.raw('consecutive_failures + 1'),
        updated_at: db.fn.now(),
      });
    logger.error(`[event-ingestion] ${source.name} FAILED in ${ms}ms: ${err.message}`);
    return { source: source.name, error: err.message, ms };
  }
}

/**
 * Run all enabled sources in priority order. Sources are pulled
 * sequentially (not parallel) — the volume is small (~6-20 sources)
 * and serial keeps log lines coherent + avoids hammering any single
 * shared CDN if multiple feeds happen to be on the same provider.
 */
function enabledSourcesInPullOrder(conn = db) {
  return conn('event_sources')
    .where({ enabled: true })
    // Sources the last run never reached go first. The run is in-process
    // and sequential, so a deploy restart mid-pull (2026-09-28 ~08:03Z,
    // Mote / Sarasota Magazine / Wellen Park) used to starve the same
    // tail of the tier/name order every time. Within one ET day, tier/name
    // order is unchanged.
    .orderByRaw("date_trunc('day', last_pulled_at AT TIME ZONE 'America/New_York') ASC NULLS FIRST")
    .orderBy('priority_tier', 'asc')
    .orderBy('name', 'asc');
}

async function ingestAllEnabledSources() {
  const sources = await enabledSourcesInPullOrder();

  if (!sources.length) {
    logger.info('[event-ingestion] No enabled sources — nothing to do');
    return { sources: 0, results: [] };
  }

  logger.info(`[event-ingestion] Starting pull for ${sources.length} enabled source(s)`);
  const results = [];
  for (const source of sources) {
    results.push(await ingestSource(source));
  }
  const totalUpserted = results.reduce((sum, r) => sum + (r.upserted || 0), 0);
  const failed = results.filter((r) => r.error).length;
  logger.info(
    `[event-ingestion] Done: ${totalUpserted} upserted across ${sources.length} source(s), ${failed} failed`
  );

  // Escalate unhealthy sources (hard failures + zero-yield streaks) —
  // one notification per run at most, never fails the ingest.
  try {
    await checkAndNotifySourceHealth();
  } catch (err) {
    logger.warn(`[event-ingestion] source-health check failed: ${err.message}`);
  }

  return { sources: sources.length, totalUpserted, failed, results };
}

module.exports = {
  ingestAllEnabledSources,
  ingestSource, // exported for ad-hoc admin-triggered pulls
  revivalResetFields, // exported for unit testing the past→future revival SQL
  resolveProxyConfig, // exported for unit testing the proxy opt-in contract
  enabledSourcesInPullOrder, // exported for the pull-order Postgres test
  // Exported for unit tests — pure pieces of the shared extraction path.
  buildArticleBundle,
  buildExtractionSystemPrompt,
  extractEventsWithClaude, // exported for the thinking-block regression test
  normalizeExtractedEvent,
  parseExtractedStartAt, // exported for the ET-timezone-drift regression tests
  extractedEventDedupKeys, // exported for the dedup-key-stability regression tests
  upsertExtractedEvents, // exported for the legacy-key-migration DB test
  pullJsonSource, // exported for the JSON-feed pull test
  readJsonBodyCapped, // exported for the oversized-body test
  recurrenceMetadataFromIcalEvent,
  recoverEventObjectsFromTruncatedJson,
  escapeBareXmlEntities,
  decodeXmlBody,
};
