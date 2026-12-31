/**
 * Florida DBPR food-service license extract — the "does a restaurant hold a
 * license at this exact suite" signal for commercial-suite sizing.
 *
 * The Division of Hotels & Restaurants publishes a per-district CSV extract
 * of every active hotel/restaurant license (free, no key). Waves' service
 * area (Manatee / Sarasota / Charlotte) sits in DBPR district 7, so that is
 * the only district fetched.
 *
 * Fetch is on-demand, single-flight, and cached in-process for 24h — a
 * ~2.5MB latin-1 CSV is too large to fetch per lookup, and licenses churn
 * slowly enough that a day-old copy is fine. A fetch/parse failure never
 * throws: the caller treats a null return as "this source has nothing" and
 * falls through to the next one.
 */

const logger = require('../logger');
const { parse: parseCsvStream } = require('csv-parse');
const { parse: parseCsvSync } = require('csv-parse/sync');
const { normalizeUnitLine, unitLineValueKey } = require('../../utils/address-normalizer');

// Waves' three counties (Manatee, Sarasota, Charlotte) are all DBPR district 7.
const DBPR_FOOD_LICENSE_DISTRICTS = [7];

function dbprExtractUrl(district) {
  return `https://www2.myfloridalicense.com/sto/file_download/extracts/hrfood${district}.csv`;
}

const DBPR_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

// seats → suite sqft. A dine-in seat needs roughly its own share of BOH
// (kitchen/prep/storage/restrooms) on top of the floor space it occupies —
// 600 sqft covers a minimal kitchen+storage core, and each seat adds ~32 sqft
// of combined dining + proportional kitchen area. Clamped to a plausible
// strip-mall/plaza suite range: a 0-seat license (takeout/ghost kitchen)
// floors at the minimum automatically (600 + 32*0 = 600 < 1000 → 1000).
const SEATS_TO_SQFT_BASE = 600;
const SEATS_TO_SQFT_PER_SEAT = 32;
const SEATS_TO_SQFT_MIN = 1000;
const SEATS_TO_SQFT_MAX = 6000;

function seatsToSqft(seats) {
  const n = Number(seats);
  const clean = Number.isFinite(n) && n > 0 ? n : 0;
  const raw = SEATS_TO_SQFT_BASE + SEATS_TO_SQFT_PER_SEAT * clean;
  return Math.max(SEATS_TO_SQFT_MIN, Math.min(SEATS_TO_SQFT_MAX, Math.round(raw)));
}

// ── CSV parsing ─────────────────────────────────────────────────

// The repository's installed parser (csv-parse), not a second bespoke one:
// the extract is externally controlled, so malformed quoting and format
// drift get the same handling as every other CSV import. A parse error
// THROWS — loadDistrictRows treats it as a failed refresh (never cached).
const DBPR_CSV_OPTIONS = { skip_empty_lines: true, relax_column_count: true, bom: true };
const trimHeader = (header) => header.map((h) => String(h || '').trim());

function parseDbprCsv(text) {
  return parseCsvSync(String(text || ''), { ...DBPR_CSV_OPTIONS, columns: trimHeader });
}

// The same parse for an extract read inside the web server (the weekly
// restaurant sync). In one call, a fiscal year of district inspections
// blocks requests for seconds and keeps every row. Here the text goes in
// fixed-size slices, whatever its line ends (csv-parse carries a record
// across slices; a cut never splits a character), requests get a turn
// between slices, and onRow(row, { cells, columns }) sees each row as it is
// read (an async onRow is awaited, row by row). cells counts the row's own
// cells and columns the header names: csv-parse keeps a short row with only
// its cells and leaves the cells past the header out of the row, so a caller
// that checks a row's width reads it here. Resolves with the trimmed header
// ([] for an empty file). A parse error, or an error onRow throws or rejects
// with, rejects. A stray quote mark inside a name ("JOE "S" DINER") is kept as
// part of the name: it once refused the whole ownership file (2026-12-28). One
// that joins or splits cells changes the row's count, which the caller checks.
const DBPR_SLICE_CHARS = 32 * 1024;

async function eachDbprCsvRow(text, onRow) {
  let header = [];
  const parser = parseCsvStream({
    ...DBPR_CSV_OPTIONS,
    relax_quotes: true,
    // A cell with a stray quote mark comes with its own outer marks still on.
    cast: (value) => (value.length > 1 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value),
    info: true, // each record comes with its cell count (info.index)
    columns: (names) => { header = trimHeader(names); return header; },
  });
  const reading = (async () => {
    for await (const { info, record } of parser) await onRow(record, { cells: info.index, columns: header.length });
  })();
  // A failure is read from `reading` at the end; until then it must not count as an unhandled rejection.
  reading.catch(() => {});
  const source = String(text || '');
  for (let at = 0; at < source.length && !parser.destroyed;) {
    let end = Math.min(at + DBPR_SLICE_CHARS, source.length);
    // Each write is encoded on its own: keep the two halves of a character outside the BMP together.
    if (end < source.length && /[\uDC00-\uDFFF]/.test(source[end])) end -= 1;
    const flowing = parser.write(source.slice(at, end));
    at = end;
    // A slow async onRow holds the parser back: once the parser's buffer is full, the next slice waits until it
    // drains, or closes on a failure. So the parser holds a few slices at most, never the whole file.
    if (!flowing && !parser.destroyed) {
      await new Promise((resolve) => {
        const done = () => { parser.off('drain', done); parser.off('close', done); resolve(); };
        parser.on('drain', done);
        parser.on('close', done);
      });
    }
    await new Promise((resolve) => { setImmediate(resolve); });
  }
  if (!parser.destroyed) parser.end();
  await reading;
  return header;
}

// ── Address matching ────────────────────────────────────────────

// Street-name normalization: "SR 70 E" and "State Road 70 East" must compare
// equal. Direction words and common highway spellings collapse to their
// abbreviation; punctuation and case fall away.
function normalizeStreetName(value) {
  return String(value || '')
    .toUpperCase()
    .replace(/\bSTATE\s+ROAD\b/g, 'SR')
    .replace(/\bSTATE\s+RD\b/g, 'SR')
    .replace(/\bCOUNTY\s+ROAD\b/g, 'CR')
    .replace(/\bCOUNTY\s+RD\b/g, 'CR')
    .replace(/\bHIGHWAY\b/g, 'HWY')
    .replace(/\bINTERSTATE\b/g, 'I')
    .replace(/\bNORTH\b/g, 'N')
    .replace(/\bSOUTH\b/g, 'S')
    .replace(/\bEAST\b/g, 'E')
    .replace(/\bWEST\b/g, 'W')
    .replace(/\bAVENUE\b/g, 'AVE')
    .replace(/\bBOULEVARD\b/g, 'BLVD')
    .replace(/\bSTREET\b/g, 'ST')
    .replace(/\bDRIVE\b/g, 'DR')
    .replace(/\bROAD\b/g, 'RD')
    .replace(/\bPARKWAY\b/g, 'PKWY')
    .replace(/\bCOURT\b/g, 'CT')
    .replace(/\bPLACE\b/g, 'PL')
    .replace(/\bLANE\b/g, 'LN')
    .replace(/\bCIRCLE\b/g, 'CIR')
    .replace(/\bTRAIL\b/g, 'TRL')
    .replace(/[^A-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// A compound designator ("Bldg 9 Unit 204") is TWO designator+value pairs,
// not one — the trailing `+` captures every pair in the run, not just the
// last, so the whole compound (not merely "204") is pulled out of the
// street name (primary review of PR #4840 r5 P2). A bare single pair
// ("#102") still matches as one iteration, unchanged.
const UNIT_TAIL_RE = /(?:^|\s)((?:(?:#|ste\.?|suite|unit|bldg\.?|building|space|spc\.?|bay)\s*#?\s*[\w-]+\s*)+)$/i;

// Splits "4400 Test Commons Pkwy E #102" (or "4400 Test Commons Pkwy E,
// Suite 102") into house number / street / unit. Deliberately simple — callers pass an
// already-normalized {street, unit} pair when they have one (the estimator
// engine's address-normalizer output); this is the fallback for a raw
// "Location Street Address" CSV cell, which never carries a separate unit
// column.
function parseAddressLine(line) {
  const cleaned = String(line || '').replace(/,/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return { houseNumber: null, streetName: '', unit: null };
  let rest = cleaned;
  let unit = null;
  const unitMatch = rest.match(UNIT_TAIL_RE);
  if (unitMatch) {
    unit = unitMatch[1].toUpperCase();
    rest = rest.slice(0, unitMatch.index).trim();
  }
  const houseMatch = rest.match(/^(\d+[A-Za-z]?)\s+(.*)$/);
  if (!houseMatch) return { houseNumber: null, streetName: normalizeStreetName(rest), unit };
  return {
    houseNumber: houseMatch[1].toUpperCase(),
    streetName: normalizeStreetName(houseMatch[2]),
    unit,
  };
}
// Unit key, compared on both sides (caller address and DBPR row): the
// address normalizer's canonical comparison, the same one address-compare
// uses. Dwelling spellings are equated ("Suite 102" / "Unit 102" / "Ste. 102"
// / "#102" -> "102") while STRUCTURAL designators are kept, so a building-
// level license ("Bldg 9") never matches a suite that happens to share the
// number ("Suite 9"), and "Bldg 9 Unit 204" never collides with "Bldg 92
// Unit 04".
// In a plaza, "Space 12" / "Spc 12" / "Bay 12" name the same tenant unit as
// "Suite 12" (the residential normalizer keeps Space as a lot and Bay as a
// structure), so they are spelled as Suite first; Bldg stays structural.
const COMMERCIAL_SUITE_WORD_RE = /\b(?:space|spc|bay)\b\.?/gi;

function normalizeUnitValue(value) {
  const raw = String(value || '').trim().replace(COMMERCIAL_SUITE_WORD_RE, 'Suite');
  if (!raw) return null;
  return unitLineValueKey(normalizeUnitLine(raw)) || null;
}

function normalizePhoneDigits(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : null;
}

function normalizeBusinessName(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9\s]/g, '').replace(/\s+/g, ' ').trim();
}

function businessNameMatches(candidate, hint) {
  const a = normalizeBusinessName(candidate);
  const b = normalizeBusinessName(hint);
  if (!a || !b || b.length < 3) return false;
  return a.includes(b) || b.includes(a);
}

// A single license row's location address, parsed once.
// The suite can sit in its own column ("Location Address Line 2") rather
// than the street line, so both are joined before the unit is parsed.
function rowLocation(row) {
  const street = String(row['Location Street Address'] || '').trim();
  const line2 = String(row['Location Address Line 2'] || '').trim();
  // A bare "102" in line 2 gets a "#" so the unit parser recognizes it.
  // A bare suite value in line 2 ("102", "A", "A-1") gets a "#" so the unit
  // parser recognizes it; a designator-led value ("STE 102") is left as is.
  const line2Unit = /^[A-Za-z0-9]{1,4}(?:-[A-Za-z0-9]{1,4})?$/.test(line2) ? `#${line2}` : line2;
  const parsed = parseAddressLine(line2 && !parseAddressLine(street).unit ? `${street} ${line2Unit}` : street);
  return {
    ...parsed,
    zip: String(row['Location Zip Code'] || '').trim().slice(0, 5),
  };
}

/**
 * Find the ONE DBPR row describing the target suite, or null when nothing
 * matches or more than one candidate matches with no disambiguator (the
 * spec's "skip on ambiguity" rule — a wrong match is worse than no match).
 *
 * target: { street, unit, zip } (house number is parsed out of `street`,
 * matching the estimator's normalized {street, unit} address shape),
 * phone (any format), businessNameHint (free text).
 */
function matchDbprRow(rows, { street, unit, zip, phone, businessNameHint } = {}) {
  const targetZip = String(zip || '').trim().slice(0, 5);
  if (!targetZip || !street) return null;
  const targetParsed = parseAddressLine(street);
  const targetHouse = targetParsed.houseNumber;
  const targetStreet = targetParsed.streetName;
  const targetUnit = normalizeUnitValue(unit || targetParsed.unit);
  const targetPhone = normalizePhoneDigits(phone);
  if (!targetHouse || !targetStreet) return null;

  const addressMatches = rows.filter((row) => {
    const loc = rowLocation(row);
    return loc.zip === targetZip
      && loc.houseNumber === targetHouse
      && loc.streetName === targetStreet;
  });
  if (!addressMatches.length) return null;

  // Exact-unit licenses are the candidate set whenever one exists — a
  // unitless row that only hint-matches (phone / name) must never displace
  // the license that names this very suite. Hint-only matching applies
  // only when no exact-unit license exists, and never to a row that names
  // a DIFFERENT suite (a shared owner's phone, a loose name hit).
  const exactUnit = targetUnit
    ? addressMatches.filter((row) => normalizeUnitValue(rowLocation(row).unit) === targetUnit)
    : [];
  let candidates;
  if (exactUnit.length) {
    // Two licenses on the same suite: the caller's phone or name picks one.
    candidates = exactUnit.length > 1 ? exactUnit.filter(hintMatches) : exactUnit;
  } else {
    candidates = addressMatches.filter((row) => {
      const rowUnit = normalizeUnitValue(rowLocation(row).unit);
      if (targetUnit && rowUnit && rowUnit !== targetUnit) return false;
      return hintMatches(row);
    });
  }
  if (candidates.length !== 1) return null;
  return candidates[0];

  function hintMatches(row) {
    if (targetPhone) {
      // Either license phone can be the business line — compare both.
      const rowPhones = [row['Secondary Phone Number'], row['Primary Phone Number']].map(normalizePhoneDigits);
      if (rowPhones.includes(targetPhone)) return true;
    }
    if (businessNameHint && businessNameMatches(row['Business Name'], businessNameHint)) return true;
    return false;
  }
}

// ── Fetch + cache ───────────────────────────────────────────────

const _cache = new Map(); // district -> { rows, fetchedAt }
const _inflight = new Map(); // district -> Promise
const _failedAt = new Map(); // district -> ms of last failed fetch

// A hung state server must never hang a property lookup: bound the download,
// and after a failure back off instead of re-downloading on every lookup.
// A failed refresh may keep serving the last good extract only for a
// bounded window past its TTL (stale-if-error) — never indefinitely, or a
// closed restaurant or a changed seat count would keep pricing as a current
// license through a long outage; past the window the resolver gets no rows
// and falls through to the low-confidence default.
const DBPR_FETCH_TIMEOUT_MS = 15000;
const DBPR_FAILURE_BACKOFF_MS = 10 * 60 * 1000;
const DBPR_STALE_IF_ERROR_MS = 48 * 60 * 60 * 1000;

// A download is cached only when it looks like a whole district extract: the
// columns the matcher reads are present, it carries a plausible number of
// licenses (district 7 carries ~8,000), and it has not shrunk below half of
// the last good extract. A cleanly truncated CSV or an HTTP-200 error page
// that still parses into a few rows is a failed refresh, never a new cache.
const DBPR_REQUIRED_COLUMNS = [
  'License Type Code', 'Primary Status Code', 'Rank Code', 'Business Name',
  'Location Street Address', 'Location Zip Code', 'Number of Seats or Rental Units',
];
const DBPR_MIN_EXTRACT_ROWS = 1000;
const DBPR_MIN_SHARE_OF_LAST_GOOD = 0.5;

function assertPlausibleExtract(rows, { minRows, lastGoodCount }) {
  if (!rows.length) throw new Error('empty or unparseable extract');
  const columns = new Set(Object.keys(rows[0]));
  const missing = DBPR_REQUIRED_COLUMNS.filter((c) => !columns.has(c));
  if (missing.length) throw new Error(`extract missing columns: ${missing.join(', ')}`);
  if (rows.length < minRows) throw new Error(`extract has ${rows.length} rows (< ${minRows}) — likely partial`);
  if (lastGoodCount && rows.length < lastGoodCount * DBPR_MIN_SHARE_OF_LAST_GOOD) {
    throw new Error(`extract shrank to ${rows.length} rows from ${lastGoodCount} — likely partial`);
  }
}

// A state extract is a few MB (the district 7 inspection file is about 3 MB).
// A body past this cap is refused while it downloads, so a wrong or huge
// answer cannot fill the web process's memory.
const DBPR_MAX_BYTES = 32 * 1024 * 1024;

async function defaultFetchText(url, timeoutMs = DBPR_FETCH_TIMEOUT_MS, maxBytes = DBPR_MAX_BYTES) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  // Only a whole file: a 206 (partial content) that ends on a row would pass every row check.
  if (!res || res.status !== 200) throw new Error(`HTTP ${res && res.status}`);
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body || []) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new Error('extract too large');
    chunks.push(chunk);
  }
  return new TextDecoder('latin1').decode(Buffer.concat(chunks));
}

// timeoutMs (the admin lookup's remaining budget) caps only THIS caller's
// wait, for a download it starts or joins alike. The shared download always
// runs on the full 15s timeout, so a short-budget caller never aborts a
// healthy download or trips the 10-minute backoff for every later lookup
// (Codex #4840 r9 P2).
async function loadDistrictRows(district, {
  fetchText = defaultFetchText, now = () => Date.now(), minRows = DBPR_MIN_EXTRACT_ROWS, timeoutMs,
} = {}) {
  const cached = _cache.get(district);
  if (cached && (now() - cached.fetchedAt) < DBPR_CACHE_TTL_MS) return cached.rows;
  const staleIfError = () => (cached && (now() - cached.fetchedAt) < DBPR_CACHE_TTL_MS + DBPR_STALE_IF_ERROR_MS
    ? cached.rows
    : []);
  let download = _inflight.get(district);
  if (!download) {
    const failedAt = _failedAt.get(district);
    if (failedAt != null && (now() - failedAt) < DBPR_FAILURE_BACKOFF_MS) return staleIfError();
    download = (async () => {
      try {
        const text = await fetchText(dbprExtractUrl(district), DBPR_FETCH_TIMEOUT_MS);
        // A malformed, truncated or error-page HTTP-200 body is a failed
        // refresh, not a new license list: a parse error throws, and
        // assertPlausibleExtract rejects anything that doesn't look like a
        // whole district extract. Either way it goes down the failure path
        // below — never cached, and the last good extract keeps serving
        // within the stale-if-error window.
        const rows = parseDbprCsv(text);
        assertPlausibleExtract(rows, { minRows, lastGoodCount: cached?.rows?.length || 0 });
        _cache.set(district, { rows, fetchedAt: now() });
        _failedAt.delete(district);
        return rows;
      } catch (err) {
        _failedAt.set(district, now());
        logger.warn(`[commercial-suite-size] DBPR extract fetch failed for district ${district}: ${err.message}`);
        return staleIfError();
      } finally {
        _inflight.delete(district);
      }
    })();
    _inflight.set(district, download);
  }
  if (!(timeoutMs > 0)) return download;
  let timer;
  const expired = new Promise((resolve) => { timer = setTimeout(() => resolve(staleIfError()), timeoutMs); });
  try {
    return await Promise.race([download, expired]);
  } finally {
    clearTimeout(timer);
  }
}

// Test-only: clear the module cache so suites don't leak state across files.
function _resetCacheForTests() {
  _cache.clear();
  _inflight.clear();
  _failedAt.clear();
}

// Synchronous, zero-I/O peek for the admin lookup's cache-hit path: the warm
// rows for a district, or null when the in-process cache is cold/expired.
// Never triggers a fetch — a cache-hit property lookup must never await a
// download.
function peekDistrictRows(district, { now = () => Date.now() } = {}) {
  const cached = _cache.get(district);
  if (cached && (now() - cached.fetchedAt) < DBPR_CACHE_TTL_MS) return cached.rows;
  return null;
}

// Fire-and-forget warm-up for a cold district, so a LATER lookup finds the
// cache warm; loadDistrictRows never throws, and this guards once more so a
// background task can never surface as an unhandled rejection.
function warmDistrictRowsInBackground(district, opts = {}) {
  Promise.resolve(loadDistrictRows(district, opts)).catch(() => {});
}

// Only an ACTIVE PERMANENT food-service license sizes a suite. The extract
// also carries mobile food units (2014), caterers (2013), vending (2015) and
// temporary events (2016) — none of them occupy the bay — plus inactive
// licenses a prior tenant left behind (primary status other than 20).
// Seats must be a clean integer: a seated place (rank SEAT) needs at least
// one, a takeout-only place (rank NOST) legitimately has zero.
const DBPR_PERMANENT_FOOD_SERVICE = '2010';
const DBPR_ACTIVE_STATUS = '20';

function isEligibleDineInLicense(row) {
  if (!row) return false;
  if (String(row['License Type Code'] || '').trim() !== DBPR_PERMANENT_FOOD_SERVICE) return false;
  if (String(row['Primary Status Code'] || '').trim() !== DBPR_ACTIVE_STATUS) return false;
  const seatsRaw = String(row['Number of Seats or Rental Units'] || '').trim();
  if (!/^\d+$/.test(seatsRaw)) return false;
  const rank = String(row['Rank Code'] || '').trim().toUpperCase();
  if (rank === 'NOST') return true;
  return rank === 'SEAT' && Number(seatsRaw) > 0;
}

/**
 * Resolve a suite's size from an active DBPR food-service license, or null.
 * Fail-open: any fetch/parse error resolves null, never throws.
 */
async function resolveViaDbprLicense({ address = {}, phone = null, businessNameHint = null } = {}, opts = {}) {
  try {
    const districts = opts.districts || DBPR_FOOD_LICENSE_DISTRICTS;
    let rows = [];
    for (const district of districts) {
      if (opts.requireWarmCache) {
        // The admin lookup's cache-hit path: warm rows only, never a download.
        const warm = peekDistrictRows(district, opts);
        if (warm == null) {
          warmDistrictRowsInBackground(district, opts);
          return null;
        }
        rows = rows.concat(warm);
      } else {
        rows = rows.concat(await loadDistrictRows(district, opts));
      }
    }
    rows = rows.filter(isEligibleDineInLicense);
    // A caller that must tell "no license here" from "the extract did not
    // load" (an outage, a timeout, a cold cache) passes opts.diag: the match
    // ran against real rows only when extractLoaded is true.
    if (opts.diag && typeof opts.diag === 'object') opts.diag.extractLoaded = rows.length > 0;
    if (!rows.length) return null;
    const row = matchDbprRow(rows, {
      street: address.street,
      unit: address.unit,
      zip: address.zip,
      phone,
      businessNameHint,
    });
    if (!row) return null;
    const seats = Number(row['Number of Seats or Rental Units']);
    const value = seatsToSqft(seats);
    const businessName = String(row['Business Name'] || '').trim() || null;
    const locationAddress = String(row['Location Street Address'] || '').trim();
    return {
      value,
      businessName,
      seats: Number.isFinite(seats) ? seats : 0,
      evidence: [{
        source: 'license_seats',
        detail: `Florida DBPR food-service license (${row['License Number'] || 'active'}) at ${locationAddress || 'this suite'} — ${Number.isFinite(seats) ? seats : 0} seats → ${value.toLocaleString()} sq ft`,
      }],
    };
  } catch (err) {
    logger.warn(`[commercial-suite-size] DBPR resolve failed: ${err.message}`);
    return null;
  }
}

module.exports = {
  DBPR_FOOD_LICENSE_DISTRICTS,
  dbprExtractUrl,
  parseDbprCsv,
  eachDbprCsvRow,
  normalizeStreetName,
  parseAddressLine,
  matchDbprRow,
  normalizeUnitValue,
  seatsToSqft,
  resolveViaDbprLicense,
  loadDistrictRows,
  defaultFetchText,
  isEligibleDineInLicense,
  peekDistrictRows,
  warmDistrictRowsInBackground,
  _resetCacheForTests,
};
