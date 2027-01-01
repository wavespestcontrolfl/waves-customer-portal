/**
 * County parcel GIS lookup (Manatee / Sarasota / Charlotte).
 *
 * The FDOR statewide cadastral layer (parcel-gis.js) is an ANNUAL vintage, so
 * brand-new plats in master-planned communities (the exact addresses Waves is
 * quoting in Lakewood Ranch / Parrish / North River Ranch) aren't in it yet.
 * Each county publishes its OWN continuously-maintained parcel polygon layer —
 * the live CAMA roll — which carries new lots months sooner AND exposes the
 * county land-use DESCRIPTION ("Half Duplex/Paired Villa", "Condominia") that
 * the conservative numeric DOR-code map can't distinguish from a detached home.
 *
 * Resolved by GEOCODED POINT (point-in-polygon), not an address string — that
 * sidesteps the PAO address-search/city-match miss that returns 0/100 on a
 * parcel that genuinely exists.
 *
 * Returns the SAME normalized parcel shape as parcel-gis.lookupParcelByPoint
 * (parcelId / paoParcelId / situs* / polygon / polygonAreaSqft / lotSqft /
 * dorUseCode / residentialUnits) plus the richer county-roll fields
 * (livingAreaSqft / yearBuilt / stories / landUseDescription / subdivision /
 * poolFlag / rollYear), so the existing orchestration consumes it unchanged.
 *
 * Live-probe findings (2026-06-21, curl-verified against each layer):
 *   - Manatee : gis.manateepao.gov .../Website/WebLayers/MapServer/0 (polygon),
 *               CUR_ROLL_YEAR=2026 live; type text in CUR_MAN_LUC_DESC.
 *   - Sarasota: ags3.scgov.net .../Hosted/Parcels/FeatureServer/0 (polygon);
 *               numeric DOR code in stcd, no stories field.
 *   - Charlotte: agis.charlottecountyfl.gov .../CCGIS_Web_Layers2022/MapServer/17
 *               (Property Ownership polygon); type text in description, usecode = DOR;
 *               no living/year/stories (those stay with the PAO scraper).
 *
 * Tunables:
 *   COUNTY_PARCEL_GIS_DISABLED=1  — kill switch (returns null)
 *   COUNTY_PARCEL_GIS_TIMEOUT_MS  — per-request timeout (default 3500)
 *
 * Fail-open: any error/timeout returns null and the caller degrades to the
 * FDOR statewide layer and then the address search. Logs are prefixed
 * `[county-parcel-gis]` and never include the parcel id or a precise address
 * (PII rule) — coordinates are coarsened to ~1km.
 */

const logger = require('../logger');
const { routeSpellingVariants } = require('./route-spellings');

const DEFAULT_TIMEOUT_MS = 3500;
const METERS_PER_DEGREE_LAT = 111320;
const SQ_METERS_TO_SQFT = 10.76391041671;

// ── Geometry (self-contained; mirrors parcel-gis.js so a jest.mock of that
// module can't break this one). WGS84 [lng, lat] rings. ──

// Signed shoelace area of one ring in sqft via an equirectangular projection at
// the ring's mean latitude — well under 1% error at parcel scale.
function ringSignedAreaSqft(ring) {
  if (!Array.isArray(ring) || ring.length < 4) return 0;
  const pts = ring.filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]));
  if (pts.length < 4) return 0;
  const meanLat = pts.reduce((sum, p) => sum + p[1], 0) / pts.length;
  const mPerLng = METERS_PER_DEGREE_LAT * Math.cos((meanLat * Math.PI) / 180);
  let doubleArea = 0;
  for (let i = 0; i < pts.length - 1; i += 1) {
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[i + 1];
    doubleArea += (x1 * mPerLng) * (y2 * METERS_PER_DEGREE_LAT) - (x2 * mPerLng) * (y1 * METERS_PER_DEGREE_LAT);
  }
  return (doubleArea / 2) * SQ_METERS_TO_SQFT;
}

// Total polygon area: holes wind opposite the outer ring, so signed-area summing
// subtracts them naturally.
function polygonAreaSqft(rings) {
  if (!Array.isArray(rings) || !rings.length) return null;
  const total = Math.abs(rings.reduce((sum, ring) => sum + ringSignedAreaSqft(ring), 0));
  return Number.isFinite(total) && total > 0 ? Math.round(total) : null;
}

function pointInRing(ring, x, y) {
  if (!Array.isArray(ring) || ring.length < 4) return false;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const [xi, yi] = ring[i] || [];
    const [xj, yj] = ring[j] || [];
    if (!Number.isFinite(xi) || !Number.isFinite(yi) || !Number.isFinite(xj) || !Number.isFinite(yj)) continue;
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function polygonContainsPoint(rings, lng, lat) {
  return Array.isArray(rings) && rings.some((ring) => pointInRing(ring, lng, lat));
}

// Smallest polygon actually containing the point = the unit's own parcel, not a
// master/common-area parcel. Identical-footprint candidates (stacked units) are
// indistinguishable by area — return null so the caller falls back rather than
// picking an arbitrary unit.
function pickParcelFeature(features, lng, lat) {
  const scored = features
    .map((feature) => ({
      feature,
      rings: feature?.geometry?.rings || null,
      areaSqft: polygonAreaSqft(feature?.geometry?.rings) ?? Number.POSITIVE_INFINITY,
    }))
    .sort((a, b) => a.areaSqft - b.areaSqft);
  const containing = scored.filter((item) => item.rings && polygonContainsPoint(item.rings, lng, lat));
  const pool = containing.length ? containing : scored;
  if (pool.length >= 2 && Math.abs(pool[0].areaSqft - pool[1].areaSqft) < 1) return null;
  return pool[0]?.feature || null;
}

// ── Stacked-parcel condo/HOA association aggregation ─────────────────────
// A condo association returns DOZENS of unit "parcels" stacked on one shared
// polygon (each unit owns no land — live probe: 1555 Tarpon Center Dr, Venice
// = 118 unit parcels + common elements, 151 stacked at one point). The picker
// can't choose a unit, so these lookups used to defer and the panel came back
// empty even though the roll knows everything. When the stack is clearly an
// association, aggregate it instead: total units, summed living sqft, the
// shared polygon (or roll figure) for land, a building count from distinct
// unit street numbers, and an explicit multifamily land-use so the profile
// routes COMMERCIAL. Small stacks (a paired villa's 2 identical rows) stay on
// the old defer path — aggregating a duplex would misprice it.
const AGGREGATE_MIN_UNITS = 5;

function modalValue(values) {
  const counts = new Map();
  let best = null;
  let bestCount = 0;
  for (const value of values) {
    if (value == null || value === '') continue;
    const count = (counts.get(value) || 0) + 1;
    counts.set(value, count);
    if (count > bestCount) { best = value; bestCount = count; }
  }
  return best;
}

// Labeled secondary-unit designators on a situs line. County rows label units
// as "APT 101" / "UNIT B4" / "# 12" (and some layers emit a bare trailing
// number instead). Left in place, the designator word survives the bare-
// number strip ("13510 LUXE AVE APT") and the situs guard reads it as a
// different street, dropping the whole association back to the empty
// address-search path (codex P2 #2721). The designator set mirrors
// stripUnitDesignators in ai-property-lookup.js.
const SITUS_UNIT_DESIGNATOR_RE = /\s+(?:APT|APARTMENT|UNIT|STE|SUITE|BLDG|BUILDING|LOT|TRLR|RM|FL|#)\s*#?\s*[A-Z0-9-]*\s*$/i;

function stripSitusDesignators(situs) {
  let s = String(situs || '').split(',')[0].replace(/\s+/g, ' ').trim().toUpperCase();
  // Peel repeatedly — "STE 200 BLDG C" carries two designators.
  for (let i = 0; i < 3; i += 1) {
    const next = s.replace(SITUS_UNIT_DESIGNATOR_RE, '').trim();
    if (next === s) break;
    s = next;
  }
  return s;
}

// Split a designator-stripped situs into its base line and any BARE trailing
// number. Whether that number is a UNIT number (strip it) or part of a
// numbered route's street name ("123 US 41" — keep it) is decided by
// cross-row evidence in buildStackedAggregate, not here (codex P2 #2721).
function splitSitusTrailingNumber(situs) {
  const m = stripSitusDesignators(situs).match(/^(\d+\s+\S[^,]*?)(?:\s+(\d+))?$/);
  return m ? { base: m[1].trim(), trailing: m[2] || null } : null;
}

// A unit id compares as the resident would type it: no '#', hyphen, or
// space ("A-101" = "A101"), and a purely numeric id without leading zeros
// ("0201" = "201"). Returns null for an empty id.
function normalizeUnitId(value) {
  const id = String(value || '').toUpperCase().replace(/[#\s-]+/g, '');
  if (!id) return null;
  return /^\d+$/.test(id) ? (id.replace(/^0+(?=\d)/, '')) : id;
}

const SITUS_DWELLING_UNIT_RE = /(?:\b(?:APT|APARTMENT|UNIT)\b\.?\s*#?\s*|#\s*)([A-Z0-9-]+)\s*$/i;
const SITUS_BUILDING_RE = /\b(?:BLDG|BUILDING)\.?\s*#?\s*([A-Z0-9-]+)/i;
const SITUS_SUITE_RE = /\b(?:STE|SUITE)\b/i;

// { line, unit, building } for a county unit row's situs, or null when the
// row names no dwelling unit of its own. `line` is the resolved "NUMBER
// STREET" (buildStackedAggregate's resolveSitusLine, so a numbered route's
// "US 41" is never read as a unit number).
function situsUnitDesignator(situs, resolveSitusLine) {
  const head = String(situs || '').split(',')[0].replace(/\s+/g, ' ').trim().toUpperCase();
  if (!head || SITUS_SUITE_RE.test(head)) return null;
  const line = resolveSitusLine(situs);
  if (!line) return null;
  const bldg = head.match(SITUS_BUILDING_RE);
  const building = bldg ? normalizeUnitId(bldg[1]) : null;
  // Labeled designator, read off the line with the BLDG designator removed
  // wherever it sits ("UNIT 4 BLDG C", "BLDG C UNIT 4" and "BLDG #2 UNIT 4"
  // all name unit 4).
  const labeled = head.replace(new RegExp(SITUS_BUILDING_RE.source, 'gi'), ' ').replace(/\s+/g, ' ').trim()
    .match(SITUS_DWELLING_UNIT_RE);
  if (labeled) {
    const unit = normalizeUnitId(labeled[1]);
    return unit ? { line, unit, building } : null;
  }
  // Bare trailing number the cross-row evidence stripped as a unit number.
  const parts = splitSitusTrailingNumber(situs);
  if (parts?.trailing && line === parts.base) {
    const unit = normalizeUnitId(parts.trailing);
    return unit ? { line, unit, building } : null;
  }
  return null;
}

function buildStackedAggregate(county, layer, features, lng, lat) {
  const rows = [];
  for (const feature of features) {
    const rings = feature?.geometry?.rings || null;
    if (!rings || !polygonContainsPoint(rings, lng, lat)) continue;
    rows.push({ parsed: layer.parse(ciAttr(feature.attributes || {})), rings });
  }
  if (rows.length < AGGREGATE_MIN_UNITS) return null;

  const unitRows = rows.filter((row) => (row.parsed.residentialUnits || 0) > 0
    || (row.parsed.livingAreaSqft || 0) > 0);
  // A unit row with living area but no explicit livunits still IS a unit —
  // counting it as zero would reject a valid association whose layer omits
  // the unit-count column on most rows (codex P2 #2721).
  const units = unitRows.reduce(
    (sum, row) => sum + Math.max(row.parsed.residentialUnits || 0, (row.parsed.livingAreaSqft || 0) > 0 ? 1 : 0),
    0,
  );
  if (units < AGGREGATE_MIN_UNITS) return null;

  const livingAreaSqft = unitRows.reduce((sum, row) => sum + (row.parsed.livingAreaSqft || 0), 0);
  const groundAreaSqft = unitRows.reduce((sum, row) => sum + (row.parsed.groundAreaSqft || 0), 0);

  // Distinct leading street numbers among the unit situs addresses — the
  // roll's only building signal ("1535 / 1555 / 1575 Tarpon Center Dr" = 3
  // buildings). Single shared number → 1; satellite vision refines later.
  const streetNumbers = new Set();
  // Building identity also honors an explicit BLDG token: "100 MAIN ST
  // BLDG A/B/C" is 3 buildings under one street number, and collapsing them
  // to 1 would underestimate the multi-building perimeter (codex P2 #2721).
  const buildingKeys = new Set();
  // Cross-row evidence for the bare-trailing-number strip: unit numbers VARY
  // across a base line (or the base also appears bare), while a numbered
  // route's number ("123 US 41") is identical on every row — stripping it
  // would make the situs guard reject the association as a wrong street
  // (codex P2 #2721).
  const baseVariants = new Map();
  for (const row of unitRows) {
    const situs = String(row.parsed.situsAddress || '');
    const m = situs.match(/^(\d+)\s/);
    if (m) streetNumbers.add(m[1]);
    if (m) {
      const bldg = situs.split(',')[0].match(/\b(?:BLDG|BUILDING)\.?\s*#?\s*([A-Z0-9-]+)/i);
      buildingKeys.add(`${m[1]}|${bldg ? bldg[1].toUpperCase() : ''}`);
    }
    const parts = splitSitusTrailingNumber(situs);
    if (!parts) continue;
    const entry = baseVariants.get(parts.base) || { numbers: new Set(), bare: false, rows: 0 };
    entry.rows += 1;
    if (parts.trailing) entry.numbers.add(parts.trailing); else entry.bare = true;
    baseVariants.set(parts.base, entry);
  }
  // Resolved "NUMBER STREET" line for a situs — the base with the trailing
  // number stripped when the evidence says it's a unit number, the full line
  // when a shared single number reads as part of the street name. The situs
  // guard needs street identity, not just the number: "1555 Harbor Dr" must
  // not ride a 1555 that only exists on Tarpon Center Dr (codex P2 r4).
  const resolveSitusLine = (situs) => {
    const parts = splitSitusTrailingNumber(situs);
    if (!parts) return null;
    if (!parts.trailing) return parts.base;
    const entry = baseVariants.get(parts.base);
    const routeNumber = entry && !entry.bare && entry.numbers.size === 1 && entry.rows >= 2;
    return routeNumber ? `${parts.base} ${parts.trailing}` : parts.base;
  };
  const situsLines = new Set();
  for (const row of unitRows) {
    const line = resolveSitusLine(row.parsed.situsAddress);
    if (line) situsLines.add(line);
  }
  const buildingCount = Math.max(1, buildingKeys.size);

  // House numbers that identify exactly ONE unit row. In a paired-villa /
  // townhome association every home carries its own street number while
  // the county still stacks all of them on the shared polygon, so a typed
  // number singles out that unit the way a Unit/Apt token does in a
  // single-number building. Only those numbers are keyed (a building
  // number shared by dozens of "NUMBER STREET 101" units stays out), and
  // ONLY when the row positively attests ONE dwelling (residentialUnits
  // === 1): a uniquely-numbered row is not proof of a single home — a
  // multi-unit building with its own street number, or a layer that omits
  // the unit count (Charlotte), must keep the aggregate rather than price
  // a whole building's dimensions as one residence (codex P0). The parsed
  // roll row rides along so the caller can resolve the unit's own parcel
  // without a second GIS round-trip. Rings are NOT copied — the shared
  // polygon is the association's land, never the unit's lot.
  const rowsByHouseNumber = new Map();
  for (const row of unitRows) {
    const m = String(row.parsed.situsAddress || '').match(/^(\d+)\s/);
    if (!m) continue;
    const list = rowsByHouseNumber.get(m[1]) || [];
    list.push(row.parsed);
    rowsByHouseNumber.set(m[1], list);
  }
  const soleUnitRows = {};
  for (const [number, list] of rowsByHouseNumber) {
    if (list.length === 1 && list[0].parcelId && list[0].residentialUnits === 1) {
      soleUnitRows[number] = list[0];
    }
  }

  // Every unit row that names its OWN unit — a labeled dwelling designator
  // ("UNIT 301" / "APT 706" / "# 12", the Manatee form) or a bare trailing
  // number the cross-row evidence reads as a unit number ("1555 TARPON
  // CENTER DR 201", the Sarasota form). The caller matches a typed Apt/Unit
  // against these to resolve the unit's own folio (unit-scope ruling #8):
  // it needs the full list, not a unique-key map, because "exactly one
  // match" is its verdict to reach — repeated unit numbers across BLDG A/B
  // under one street number must read as ambiguous, never as a pick.
  // Suites are left out (a commercial suite is not a dwelling unit), and
  // rings are never copied (the shared polygon is the association's land).
  const unitDesignatorRows = [];
  for (const row of unitRows) {
    const designated = situsUnitDesignator(row.parsed.situsAddress, resolveSitusLine);
    if (designated) unitDesignatorRows.push({ ...designated, row: row.parsed });
  }

  // Land: a stacked master/common row carrying a roll land figure wins; else
  // the shared polygon's own area (units all carry lsqft 0 by design). Only a
  // GENUINE common row may key PAO detail fetches — advertising an arbitrary
  // unit's parcel id would let a by-parcel unit record collapse the aggregate
  // back to single-unit dimensions on merge ties (codex P2 #2721).
  // A common row must carry NO unit/living facts at all — a living-only
  // unit row with a land figure must never become the "master" and expose
  // its unit parcel id to the by-parcel PAO lookup (codex P2 r2 #2721).
  const isCommonRow = (row) => !(row.parsed.residentialUnits > 0)
    && !((row.parsed.livingAreaSqft || 0) > 0);
  const commonRow = rows.find((row) => isCommonRow(row) && (row.parsed.lotSqft || 0) > 0)
    || rows.find(isCommonRow)
    || null;
  const masterRow = commonRow || rows[0];
  const polyArea = polygonAreaSqft(masterRow.rings);
  const lotSqft = masterRow.parsed.lotSqft || polyArea;

  const yearBuilt = modalValue(unitRows.map((row) => row.parsed.yearBuilt));
  const stories = unitRows.reduce((max, row) => Math.max(max, row.parsed.stories || 0), 0) || null;
  // Situs without the trailing unit designator — the modal "NUMBER STREET".
  const situsAddress = modalValue(unitRows.map(
    (row) => resolveSitusLine(row.parsed.situsAddress) || row.parsed.situsAddress,
  )) || masterRow.parsed.situsAddress || null;

  return {
    parcelId: masterRow.parsed.parcelId || unitRows[0]?.parsed.parcelId || null,
    masterIsCommon: Boolean(commonRow),
    // The common row's OWN parcel id, or nothing — parcelId above falls back
    // to a unit id when the common row's id is blank, and keying PAO detail
    // off that unit id would let a single-unit record collapse the aggregate
    // on merge ties (codex P2 #2721).
    masterParcelId: commonRow?.parsed.parcelId || null,
    situsLines: [...situsLines].sort(),
    // Every building number in the association — the situs-mismatch guard
    // must accept a lookup for ANY of them, not just the modal one
    // (codex P2 #2721: entering 1575 in a 1535/1555/1575 association).
    situsHouseNumbers: [...streetNumbers].sort(),
    situsAddress,
    situsCity: modalValue(rows.map((row) => row.parsed.situsCity)),
    situsZip: modalValue(rows.map((row) => row.parsed.situsZip)),
    lotSqft,
    livingAreaSqft: livingAreaSqft > 0 ? livingAreaSqft : null,
    groundAreaSqft: groundAreaSqft > 0 ? groundAreaSqft : null,
    stories,
    yearBuilt,
    residentialUnits: units,
    dorUseCode: modalValue(unitRows.map((row) => row.parsed.dorUseCode)),
    // Human-readable AND machine-routing: "multifamily" is the token
    // detectCategory/commercialSignalText key on. buildCadastralRecord
    // branches on `aggregated` for the propertyType, so the word
    // "condominium" here can never trip the residential Condo mapping.
    landUseDescription: `Multifamily condo/HOA association — ${units} units, ${buildingCount} building${buildingCount === 1 ? '' : 's'} (county aggregate)`,
    subdivision: modalValue(rows.map((row) => row.parsed.subdivision)),
    poolFlag: rows.some((row) => row.parsed.poolFlag === true) ? true : null,
    rollYear: modalValue(rows.map((row) => row.parsed.rollYear)),
    imperviousAreaSf: masterRow.parsed.imperviousAreaSf ?? null,
    aggregated: true,
    aggregateUnitParcels: unitRows.length,
    buildingCount,
    soleUnitRows,
    unitDesignatorRows,
    _masterRings: masterRow.rings,
    _polyArea: polyArea,
  };
}

// ArcGIS servers can return attribute keys in a different case than the field
// definitions / requested outFields (hosted FeatureServers especially), and a
// silent case mismatch would zero out a whole county's parse and quietly fall
// back to FDOR. `parse` receives a case-INSENSITIVE getter g(name) so a casing
// quirk can never disable a county. Geometry-derived lotSqft is filled by the
// caller when the roll's own land figure is absent.
function ciAttr(attrs) {
  const map = {};
  for (const [k, v] of Object.entries(attrs || {})) map[k.toLowerCase()] = v;
  return (name) => map[String(name).toLowerCase()];
}

// Manatee's three newest permits. The appraiser closes one (PAOSTATUS C) once the parcel's record is up to date, so an
// open pool, cage or screen room permit means the building drawing may not show it yet (probed 2026-12-24).
const MANATEE_PERMIT_SLOTS = ['PERMIT1', 'PERMIT2', 'PERMIT3'];
const POOL_OR_SCREEN_PERMIT = /POOL|SCREEN|ALUMINUM STRUCTURE/;
const hasOpenPoolPermit = (g) => MANATEE_PERMIT_SLOTS.some((slot) => cleanStr(g(`${slot}_PAOSTATUS`)) === 'O'
  && POOL_OR_SCREEN_PERMIT.test(cleanStr(g(`${slot}_TYPE_DESC`)) || ''));

const COUNTY_LAYERS = {
  Manatee: {
    url: 'https://gis.manateepao.gov/arcgis/rest/services/Website/WebLayers/MapServer/0/query',
    outFields: [
      'PARID', 'SITUS_ADDRESS', 'SITUS_POSTAL_CITY', 'SITUS_POSTAL_ZIP',
      'LAND_SQFT_CAMA', 'BLDGS_SQFT_LIVING', 'BLDG_R1_STORIES', 'BLDG_R1_YRBUILT',
      'BLDG_C1_SQFTLIVNG', 'BLDG_C1_STORIES', 'BLDG_C1_YRBUILT',
      'BLDGS_LIVINGUNITS', 'CUR_DOR_LUC_CODE', 'CUR_MAN_LUC_DESC',
      'PAR_SUBDIV_NAME', 'PAR_SWIMPOOL_FLAG', 'CUR_ROLL_YEAR', 'FEATS_SQFT_IMPERV', 'BLDG_R1_SQFT1STFL',
      ...MANATEE_PERMIT_SLOTS.flatMap((slot) => [`${slot}_TYPE_DESC`, `${slot}_PAOSTATUS`]),
    ],
    parse: (g) => ({
      parcelId: cleanStr(g('PARID')),
      situsAddress: cleanStr(g('SITUS_ADDRESS')),
      situsCity: cleanStr(g('SITUS_POSTAL_CITY')),
      situsZip: zip5(g('SITUS_POSTAL_ZIP')),
      lotSqft: positiveOrNull(g('LAND_SQFT_CAMA')),
      livingAreaSqft: positiveOrNull(g('BLDGS_SQFT_LIVING')) ?? positiveOrNull(g('BLDG_C1_SQFTLIVNG')),
      // Manatee splits building facts into residential (BLDG_R1_*) and
      // commercial (BLDG_C1_*) blocks; a pure-commercial parcel (warehouse,
      // office) carries only the C1 block, so R1-only reads left stories /
      // year built empty on every commercial lookup.
      stories: positiveOrNull(g('BLDG_R1_STORIES')) ?? positiveOrNull(g('BLDG_C1_STORIES')),
      yearBuilt: positiveOrNull(g('BLDG_R1_YRBUILT')) ?? positiveOrNull(g('BLDG_C1_YRBUILT')),
      residentialUnits: positiveOrNull(g('BLDGS_LIVINGUNITS')),
      dorUseCode: cleanStr(g('CUR_DOR_LUC_CODE')),
      landUseDescription: cleanStr(g('CUR_MAN_LUC_DESC')),
      subdivision: cleanStr(g('PAR_SUBDIV_NAME')),
      poolFlag: yesNoFlag(g('PAR_SWIMPOOL_FLAG')),
      openPoolPermit: hasOpenPoolPermit(g),
      firstFloorUnderRoofSqft: positiveOrNull(g('BLDG_R1_SQFT1STFL')), // with the garage and porches; checks county-first-floor.js
      rollYear: positiveOrNull(g('CUR_ROLL_YEAR')),
      // Assessed impervious sqft (driveways, pool decks) — feeds the shadow
      // footprint-turf computation when the GIS layer is the only county hit
      // (new construction). 0 on the roll means not-yet-assessed, not "no
      // hardscape" (live probe: a just-sold 2024 build carried 0) → null.
      imperviousAreaSf: positiveOrNull(g('FEATS_SQFT_IMPERV')),
    }),
    // Owner fields are requested ONLY for an `includeOwners` lookup (the call
    // last-name suggestion) — never part of outFields, so every other lookup path
    // asks for, receives and caches exactly what it did before.
    ownerFields: ['PAR_OWNER_NAME1', 'PAR_OWNER_NAME2'],
    parseOwners: (g) => [g('PAR_OWNER_NAME1'), g('PAR_OWNER_NAME2')],
  },
  Sarasota: {
    url: 'https://ags3.scgov.net/server/rest/services/Hosted/Parcels/FeatureServer/0/query',
    outFields: [
      'account', 'id', 'fulladdress', 'loccity', 'loczip', 'subd',
      'pool', 'grnd_area', 'living', 'livunits', 'yrbl', 'lsqft', 'stcd',
    ],
    parse: (g) => ({
      // PAO detail (/propertysearch/parcel/details) keys on the digit id.
      parcelId: cleanStr(g('id')) || cleanStr(g('account')),
      situsAddress: cleanStr(g('fulladdress')),
      situsCity: cleanStr(g('loccity')),
      situsZip: zip5(g('loczip')),
      lotSqft: positiveOrNull(g('lsqft')),
      livingAreaSqft: positiveOrNull(g('living')),
      // Per-unit built ground area (includes lanai/garage) — summed by the
      // stacked-parcel aggregate as a footprint signal for associations.
      groundAreaSqft: positiveOrNull(g('grnd_area')),
      stories: null, // not in the Sarasota layer
      yearBuilt: positiveOrNull(g('yrbl')),
      residentialUnits: positiveOrNull(g('livunits')),
      dorUseCode: cleanStr(g('stcd')),
      landUseDescription: null, // Sarasota carries the numeric code only
      subdivision: cleanStr(g('subd')),
      poolFlag: yesNoFlag(g('pool')),
      rollYear: null,
      imperviousAreaSf: null, // not in the Sarasota layer
    }),
    // name_add2 is sometimes a second owner and sometimes an address line; the
    // owner-name parser rejects anything that is not a plain personal name.
    ownerFields: ['name1', 'name_add2'],
    parseOwners: (g) => [g('name1'), g('name_add2')],
  },
  Charlotte: {
    url: 'https://agis.charlottecountyfl.gov/arcgis/rest/services/Essentials/CCGIS_Web_Layers2022/MapServer/17/query',
    outFields: [
      'ACCOUNT', 'FullPropertyAddress', 'propertyaddress',
      'usecode', 'description', 'landuse', 'subneighborhood', 'CONDOID',
    ],
    // The layer's city / zipcode belong to the owner's MAILING address
    // (live 10-02) — never the parcel's. No situs city/ZIP here; the PAO
    // record page's "Property City & Zip" supplies them downstream.
    parse: (g) => ({
      parcelId: cleanStr(g('ACCOUNT')),
      situsAddress: cleanStr(g('FullPropertyAddress')) || cleanStr(g('propertyaddress')),
      situsCity: null,
      situsZip: null,
      lotSqft: null, // no land figure in the ownership layer — use polygon area
      livingAreaSqft: null,
      stories: null,
      yearBuilt: null,
      residentialUnits: null,
      dorUseCode: cleanStr(g('usecode')),
      landUseDescription: cleanStr(g('description')) || cleanStr(g('landuse')),
      subdivision: cleanStr(g('subneighborhood')),
      poolFlag: null,
      rollYear: null,
      imperviousAreaSf: null, // not in the Charlotte ownership layer
    }),
    ownerFields: ['ownersname'],
    parseOwners: (g) => [g('ownersname')],
  },
};

/** The public lot layer of a county ('manatee', 'sarasota' or 'charlotte'). */
const countyParcelLayerUrl = (county) => COUNTY_LAYERS[county[0].toUpperCase() + county.slice(1)].url;

function cleanStr(value) {
  const text = String(value ?? '').trim();
  return text || null;
}

// Raw owner strings off a layer row: trimmed, whitespace collapsed, de-duplicated.
function ownerNamesFrom(values) {
  const names = (values || []).map((v) => String(v ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean);
  return [...new Set(names)];
}

// Owner columns ride along ONLY for an includeOwners lookup (the call
// last-name suggestion): the default request and result stay exactly as they were,
// so no owner name can reach a lookup cache or log.
function layerOutFields(layer, includeOwners) {
  return includeOwners ? [...layer.outFields, ...layer.ownerFields] : layer.outFields;
}

// `{ ownerNames }` for an includeOwners lookup, else nothing. A stacked
// association (attrs null) shares one polygon among many units: no single owner.
function ownerNamesPatch(includeOwners, layer, attrs) {
  if (!includeOwners) return {};
  return { ownerNames: attrs ? ownerNamesFrom(layer.parseOwners(attrs)) : [] };
}

function positiveOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function zip5(value) {
  const digits = String(value ?? '').replace(/\.0+$/, '').trim().slice(0, 5);
  return /^\d{5}$/.test(digits) ? digits : null;
}

function yesNoFlag(value) {
  const s = String(value ?? '').trim().toUpperCase();
  if (['Y', 'YES', 'TRUE', '1'].includes(s)) return true;
  if (['N', 'NO', 'FALSE', '0'].includes(s)) return false;
  return null;
}

function coarseCoord(value) {
  return Number.isFinite(value) ? Number(value.toFixed(2)) : null;
}

// Normalize a Google-geocoder county ("Manatee County") to our config key.
function normalizeCountyName(county) {
  const s = String(county || '').trim().replace(/\s+county$/i, '').toLowerCase();
  if (s === 'manatee') return 'Manatee';
  if (s === 'sarasota') return 'Sarasota';
  if (s === 'charlotte') return 'Charlotte';
  // Hillsborough has no COUNTY_LAYERS entry (point-in-polygon degrades to the
  // FDOR statewide layer) but the key routes its street-situs queries below.
  if (s === 'hillsborough') return 'Hillsborough';
  return null;
}

// County land-use DESCRIPTION → estimator property type. Each county words
// attached/condo product differently (Manatee never says "townhouse": paired
// homes are "Half Duplex/Paired Villa", stacked are "Condominia"). Returns a
// string the pricing normalizer tokenizes (townhome_end / townhome_interior /
// condo_*), or null for non-residential / vacant / ambiguous so other sources
// and the commercial path decide. Numeric-only codes return null here — the
// DOR-code map handles those.
// FL DOR property-use codes: the major land-use category is the leading two
// digits. FDOR statewide returns a 3-digit form (001) and Manatee a 2-digit
// form (01) that dorUcPropertyType already maps via padStart; Sarasota/Charlotte
// return a 4-digit COUNTY code (0100 SFR, 0405 condo, 0800 multifamily) whose
// trailing sub-class digits would otherwise miss the map — and Sarasota has no
// land-use description to fall back on, so a condo/multifamily would price as a
// detached home. Collapse ONLY the 4-digit form to its 2-digit category so it
// lands on the existing map; shorter codes pass through unchanged (preserving
// the FDOR 3-digit contract, e.g. 011 -> null). (codex P2)
function dorMajorCategory(code) {
  const digits = String(code ?? '').replace(/\D/g, '');
  return digits.length === 4 ? digits.slice(0, 2) : String(code ?? '');
}

function countyUseDescToPropertyType(description) {
  const s = String(description || '').toLowerCase();
  if (!s) return null;
  if (/vacant|common area|municipal|right of way|agricultur|utility|institution/.test(s)) return null;
  if (/condominia|condominium|\bcondo\b/.test(s)) return 'Condo';
  if (/interior\s+(town|row)/.test(s)) return 'Interior Townhome';
  if (/town\s*h(ome|ouse)|row\s*h(ome|ouse)/.test(s)) return 'Townhome';
  if (/paired\s+villa|half\s+duplex|attached\s+villa|villa/.test(s)) return 'Townhome';
  if (/duplex|two\s+family/.test(s)) return 'Duplex';
  if (/triplex|quadr|multi\s*family|multifamily|apartment/.test(s)) return 'Multifamily';
  if (/single\s+family|sfr\b|single-family/.test(s)) return 'Single Family';
  return null;
}

function timeoutMsFor(options) {
  if (Number.isFinite(options?.timeoutMs) && options.timeoutMs > 0) return Math.floor(options.timeoutMs);
  const n = Number(process.env.COUNTY_PARCEL_GIS_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_TIMEOUT_MS;
}

function isDisabled() {
  return process.env.COUNTY_PARCEL_GIS_DISABLED === '1'
    || process.env.COUNTY_PARCEL_GIS_DISABLED === 'true';
}

// A digit-only parcel id is what every county's PAO detail fetch keys on; a
// non-numeric id (rare condo/legacy formats) fails closed to the address search
// rather than building a wrong by-parcel URL.
function paoParcelIdFrom(parcelId) {
  const raw = String(parcelId || '').trim();
  return /^\d+$/.test(raw) ? raw : null;
}

function arcgisErrorMessage(data) {
  if (data?.error) {
    return data.error.message || (data.error.code != null ? String(data.error.code) : 'ArcGIS error');
  }
  if (data?.status === 'error') {
    const msg = Array.isArray(data.messages) ? data.messages.filter(Boolean).join('; ') : '';
    return msg || 'ArcGIS server error';
  }
  return null;
}

function recordGisDiagError(diag, county, err, aborted) {
  if (!diag) return;
  if (!Array.isArray(diag.errors)) diag.errors = [];
  diag.errors.push({ county, aborted, error: err?.message || String(err) });
}

// `diag` is an optional out-param ({ errors: [] }) for read-only tooling
// (scripts/property-lookup-replay.js): every failure mode here returns null,
// the same as "no parcel at this point", so without it a replay cannot tell a
// county outage / WAF rejection from a genuine roll miss. Never read by the
// live lookup.
async function queryCountyLayer(county, lat, lng, timeoutMs, diag = null, includeOwners) {
  const layer = COUNTY_LAYERS[county];
  if (!layer) return null;

  const params = new URLSearchParams({
    f: 'json',
    geometry: JSON.stringify({ x: lng, y: lat, spatialReference: { wkid: 4326 } }),
    geometryType: 'esriGeometryPoint',
    inSR: '4326',
    spatialRel: 'esriSpatialRelIntersects',
    outFields: layerOutFields(layer, includeOwners).join(','),
    returnGeometry: 'true',
    outSR: '4326',
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const t0 = Date.now();
  try {
    const resp = await fetch(`${layer.url}?${params.toString()}`, { signal: controller.signal });
    if (!resp.ok) throw new Error(`${county} parcel GIS ${resp.status}`);
    const data = await resp.json();
    const gisErr = arcgisErrorMessage(data);
    if (gisErr) throw new Error(`${county} parcel GIS error: ${gisErr}`);

    const features = Array.isArray(data?.features) ? data.features : [];
    if (!features.length) return null;

    // Smallest containing polygon = the unit's own parcel, not a master/common
    // parcel. Identical stacked footprints: an association-sized stack
    // aggregates (units/sqft/land summed); a small stack (paired villa)
    // still returns null and defers to the address search.
    const feature = pickParcelFeature(features, lng, lat);
    if (!feature) {
      // A page-capped response is a PARTIAL stack — summing it would
      // understate the association's units/sqft and underprice the job.
      // Defer to the address search instead (codex P2 r3 #2721).
      const truncated = !!data?.exceededTransferLimit;
      const aggregate = truncated ? null : buildStackedAggregate(county, layer, features, lng, lat);
      if (truncated) {
        logger.info('[county-parcel-gis] stacked parcels truncated by page cap — deferring aggregation', {
          county, count: features.length, elapsedMs: Date.now() - t0,
        });
      }
      if (aggregate && aggregate.parcelId) {
        const parcel = {
          ...aggregate,
          county,
          paoParcelId: aggregate.masterParcelId ? paoParcelIdFrom(aggregate.masterParcelId) : null,
          polygon: aggregate._masterRings,
          polygonAreaSqft: aggregate._polyArea,
          assessmentYear: aggregate.rollYear || null,
          sourceUrl: layer.url.replace(/\/query\/?$/, ''),
          gisProvider: `${county.toLowerCase()}_gis`,
          ...ownerNamesPatch(includeOwners, layer, null),
        };
        delete parcel._masterRings;
        delete parcel._polyArea;
        logger.info('[county-parcel-gis] aggregated stacked association', {
          county,
          stacked: features.length,
          units: parcel.residentialUnits,
          buildings: parcel.buildingCount,
          lotSqft: parcel.lotSqft,
          elapsedMs: Date.now() - t0,
        });
        return parcel;
      }
      logger.info('[county-parcel-gis] ambiguous stacked parcels at point — deferring', {
        county, count: features.length, elapsedMs: Date.now() - t0,
      });
      return null;
    }

    const polygon = Array.isArray(feature?.geometry?.rings) && feature.geometry.rings.length
      ? feature.geometry.rings
      : null;
    const attrs = ciAttr(feature.attributes || {});
    const parsed = layer.parse(attrs);
    if (!parsed.parcelId) return null;

    const polyArea = polygonAreaSqft(polygon);
    const parcel = {
      ...parsed,
      county,
      paoParcelId: paoParcelIdFrom(parsed.parcelId),
      // Roll land figure when present (more accurate than the drawn polygon),
      // else the geometry area so new lots without a land record still price.
      lotSqft: parsed.lotSqft || polyArea,
      polygon,
      polygonAreaSqft: polyArea,
      assessmentYear: parsed.rollYear || null, // attachParcelMeta reads `vintage`
      sourceUrl: layer.url.replace(/\/query\/?$/, ''),
      gisProvider: `${county.toLowerCase()}_gis`,
      ...ownerNamesPatch(includeOwners, layer, attrs),
    };

    logger.info('[county-parcel-gis] matched parcel', {
      county,
      lotSqft: parcel.lotSqft,
      hasType: Boolean(parcel.landUseDescription || parcel.dorUseCode),
      elapsedMs: Date.now() - t0,
    });
    return parcel;
  } catch (err) {
    const aborted = err?.name === 'AbortError' || err?.code === 'ABORT_ERR';
    recordGisDiagError(diag, county, err, aborted);
    logger.warn('[county-parcel-gis] lookup failed', {
      county,
      latApprox: coarseCoord(lat),
      lngApprox: coarseCoord(lng),
      aborted,
      error: err?.message || String(err),
      elapsedMs: Date.now() - t0,
    });
    return null; // fail-open: caller degrades to FDOR statewide + address search
  } finally {
    clearTimeout(timer);
  }
}

// The ONE unit an association aggregate stacks under a typed house number,
// as a single-parcel shape (same contract as the matched-parcel path above)
// so by-parcel PAO detail, buildCadastralRecord, and attachParcelMeta consume
// it unchanged. The unit's own roll facts (living area, stories, year built,
// land-use description, unit count) replace the association sums; land and
// polygon are deliberately NULL — a stacked unit owns no land, the shared
// polygon is the association's common ground, and carrying it would put the
// whole complex's acreage (and parcel outline) on one villa. The association
// totals ride on `association` so the profile can explain the context and
// the operator can still quote the HOA when the association IS the client.
// Returns null when the aggregate has no sole unit row for that number.
function unitParcelFromAggregate(aggregate, houseNumber) {
  const row = aggregate?.aggregated === true
    ? aggregate.soleUnitRows?.[String(houseNumber || '').trim()]
    : null;
  return unitParcelFromAggregateRow(aggregate, row);
}

// Same single-parcel shape for a unit row the caller already picked (the
// typed Apt/Unit match against unitDesignatorRows).
function unitParcelFromAggregateRow(aggregate, row) {
  if (aggregate?.aggregated !== true || !row || !row.parcelId) return null;
  return {
    ...row,
    county: aggregate.county,
    paoParcelId: paoParcelIdFrom(row.parcelId),
    lotSqft: null,
    polygon: null,
    polygonAreaSqft: null,
    assessmentYear: row.rollYear || aggregate.assessmentYear || null,
    sourceUrl: aggregate.sourceUrl,
    gisProvider: aggregate.gisProvider,
    association: {
      residentialUnits: aggregate.residentialUnits ?? null,
      buildingCount: aggregate.buildingCount ?? null,
      livingAreaSqft: aggregate.livingAreaSqft ?? null,
      lotSqft: aggregate.lotSqft ?? null,
      aggregateUnitParcels: aggregate.aggregateUnitParcels ?? null,
    },
  };
}

// Don't start a county query with less than this much budget left — too little
// time to land a result, and the caller needs the remainder for the FDOR
// statewide layer and the PAO address search.
const MIN_COUNTY_GIS_QUERY_MS = 500;

// Resolve a geocoded point to a county parcel. With a county hint (from the
// geocoder) only that county's layer is queried; without one, the three
// serviced counties are tried in order until one matches — but the WHOLE loop
// shares a single deadline (timeoutMs total, not per county) so a missing
// county hint can't spend 3x the GIS budget and starve the FDOR/PAO fallbacks.
// `options.includeOwners: true` also asks the layer for the owner fields and adds
// `ownerNames: string[]` (raw strings; [] for a stacked association) — used only
// by the call last-name suggestion, never cached or logged.
async function lookupCountyParcelByPoint(lat, lng, options = {}) {
  if (isDisabled()) {
    logger.info('[county-parcel-gis] skipped — COUNTY_PARCEL_GIS_DISABLED');
    return null;
  }
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;

  const hinted = normalizeCountyName(options.county);
  const order = hinted ? [hinted] : ['Manatee', 'Sarasota', 'Charlotte'];
  const deadline = Date.now() + timeoutMsFor(options);

  for (const county of order) {
    const remainingMs = deadline - Date.now();
    if (remainingMs < MIN_COUNTY_GIS_QUERY_MS) {
      logger.info('[county-parcel-gis] budget exhausted before all counties tried — degrading', {
        remainingMs,
      });
      // Untried counties are no evidence of a miss: tell a diag reader (the
      // replay harness) so a partial search reads as an outage, not "none".
      recordGisDiagError(options.diag, county, new Error('point query budget exhausted before this county'), true);
      break;
    }
    const parcel = await queryCountyLayer(county, lat, lng, remainingMs, options.diag, options.includeOwners === true).catch(() => null);
    if (parcel) return parcel;
  }
  return null;
}

// Sarasota's parcel layer names a plat by its NUMBER ("3491"); the plat's name
// lives on the county's PlatBoundary layer, keyed by the same number in
// max_sub_id. One number can span every phase of a community (Gran Paradiso:
// 18 phase rows under 3072), so the answer is a list of plat names. The id
// lookup is used rather than a point-in-polygon query because the parcel the
// caller already matched carries the exact number, while a stored pin can
// fall on a neighbouring plat. Resolves to the sorted, de-duplicated names
// ([] = the layer has no plat under that number) and THROWS when the layer
// cannot answer, so a caller never reads an outage as "no name". Names are
// cached for the life of the process (a plat number never changes name).
const SARASOTA_PLAT_URL = 'https://ags3.scgov.net/server/rest/services/Hosted/PlatBoundary/FeatureServer/0/query';
const platNameCache = new Map();
async function lookupSarasotaPlatNames(platNumber, options = {}) {
  const id = String(platNumber || '').trim();
  if (!/^\d{1,6}$/.test(id)) return [];
  if (isDisabled()) throw new Error('county parcel GIS disabled');
  if (platNameCache.has(id)) return platNameCache.get(id);
  const params = new URLSearchParams({
    f: 'json', where: `max_sub_id='${id}'`, outFields: 'sub_name', returnGeometry: 'false',
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMsFor(options));
  try {
    const resp = await fetch(`${SARASOTA_PLAT_URL}?${params.toString()}`, { signal: controller.signal });
    if (!resp.ok) throw new Error(`Sarasota plat GIS ${resp.status}`);
    const data = await resp.json();
    const gisErr = arcgisErrorMessage(data);
    if (gisErr) throw new Error(`Sarasota plat GIS error: ${gisErr}`);
    const names = [...new Set((data?.features || []).map((f) => cleanStr(f?.attributes?.sub_name)).filter(Boolean))].sort();
    if (names.length) platNameCache.set(id, names);
    return names;
  } finally {
    clearTimeout(timer);
  }
}

// Situs-address field(s) per county for street-level roll queries (the
// house-number audit in ai-property-lookup). Same layers as the
// point-in-polygon path above, so availability and casing stay in lockstep.
// Charlotte populates either FullPropertyAddress or the lowercase fallback —
// mirror the parser's dual-field read or fallback-only parcels vanish.
const SITUS_QUERY_FIELDS = {
  Manatee: ['SITUS_ADDRESS'],
  Sarasota: ['fulladdress'],
  Charlotte: ['FullPropertyAddress', 'propertyaddress'],
  // "STREET, CITY" strings — the audit normalizes each piece through
  // normalizeCountyStreetLine, which drops the post-comma city.
  Hillsborough: ['FullAddress'],
};

// Hillsborough has no COUNTY_LAYERS entry — the HCPA WebParcels layer carries
// no roll attributes for the point-in-polygon path — but its NonConfidential
// parcel layer (live-probed 2026-08-05) serves the street-situs queries.
const SITUS_ONLY_LAYER_URLS = {
  Hillsborough: 'https://gis.hcpafl.org/arcgis/rest/services/Webmaps/HillsboroughFL_WebParcels/MapServer/0/query',
};

// Situs ZIP per county, returned alongside each situs string so the audit can
// scope its verdict to the typed ZIP — SWFL grid streets repeat across cities
// ("51ST AVE E" exists in both Bradenton 34203 and Palmetto 34221), so a
// county-wide house-number hit can validate the wrong city's address.
const SITUS_ZIP_FIELDS = {
  Manatee: 'SITUS_POSTAL_ZIP',
  Sarasota: 'loczip',
  // Charlotte: none. The layer's `zipcode` belongs to the MAILING address
  // group (mailingaddress / mailingaddress2 / city / zipcode — live 10-02),
  // so an absentee owner's home ZIP was read as the parcel's and a real
  // number was flagged "only in ZIP <owner's>". No situs ZIP field exists;
  // unknown = in scope (the audit's fail-open rule).
  Hillsborough: 'SiteZip',
};

// Parcel-ID field per county layer (mirrors each parse function's getter).
const PARCEL_ID_QUERY_FIELDS = {
  Manatee: 'PARID',
  Sarasota: 'id',
  Charlotte: 'ACCOUNT',
};

// Roll attributes for ONE known parcel (no geometry) — parcel-level
// evidence (DOR use code, land-use description, living units) for callers
// that already hold a parcel id from another lane, e.g. the multi-situs
// master-parcel classifier deciding park-vs-shopping-center. Fail-open
// null on error/timeout/miss; the id is stripped to [A-Za-z0-9-] before
// interpolation, so no quoting is reachable.
async function lookupCountyParcelAttributesById(county, parcelId, options = {}) {
  if (isDisabled()) return null;
  const layer = COUNTY_LAYERS[county];
  const idField = PARCEL_ID_QUERY_FIELDS[county];
  const id = String(parcelId || '').trim().replace(/[^A-Za-z0-9-]/g, '');
  if (!layer || !idField || !id) return null;

  const params = new URLSearchParams({
    f: 'json',
    where: `${idField} = '${id}'`,
    outFields: layer.outFields.join(','),
    returnGeometry: 'false',
    resultRecordCount: '1',
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMsFor(options));
  const t0 = Date.now();
  try {
    const resp = await fetch(`${layer.url}?${params.toString()}`, { signal: controller.signal });
    if (!resp.ok) throw new Error(`${county} parcel-id GIS ${resp.status}`);
    const data = await resp.json();
    const gisErr = arcgisErrorMessage(data);
    if (gisErr) throw new Error(`${county} parcel-id GIS error: ${gisErr}`);
    const attrs = data?.features?.[0]?.attributes;
    if (!attrs) return null;
    const parsed = layer.parse(ciAttr(attrs));
    logger.info('[county-parcel-gis] parcel-id attribute query', {
      county, elapsedMs: Date.now() - t0,
    });
    return parsed;
  } catch (err) {
    logger.warn('[county-parcel-gis] parcel-id attribute query failed', {
      county, elapsedMs: Date.now() - t0, error: err.message,
    });
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// The roll's lots at one house number on one street: every parcel whose situs
// starts with the number and holds the street word ("104 %SAMPLE%"), parsed
// as a point lookup's parcel (county set, no geometry). For the neighborhood
// naming when a stored pin sits on another lot;
// the caller proves which lot is the home. One LIKE and no AND/OR (Manatee's
// WAF rejects both, live 10-02); the number is digits only and the word
// [A-Z0-9] only, so no quoting is reachable. Resolves to [] for no lot, or for
// a page-capped answer (the home's lot could be past the cap), and THROWS when
// the county cannot answer, so a caller never reads an outage as "no lot".
// options.withGeometry asks for each lot's polygon (WGS84 rings, `rings`) for
// the county-lot pin (county-lot-pin.js); unset, the request is unchanged.
function parseAddressLotsResponse(data, { layer, county, withGeometry, strictTruncated }) {
  const gisErr = arcgisErrorMessage(data);
  if (gisErr) throw new Error(`${county} address GIS error: ${gisErr}`);
  if (strictTruncated && (!data || !Array.isArray(data.features))) {
    throw new Error(`${county} address GIS malformed response`);
  }
  const truncated = Boolean(data.exceededTransferLimit);
  if (truncated && strictTruncated) throw new Error(`${county} address GIS truncated`);
  const parsedLots = truncated ? [] : (data.features || []).map((f) => ({
    ...layer.parse(ciAttr(f?.attributes || {})),
    county,
    ...(withGeometry ? { rings: f?.geometry?.rings || null } : {}),
  }));
  if (strictTruncated && parsedLots.some((lot) => !lot.parcelId || !String(lot.situsAddress || '').trim() || !String(lot.situsZip || '').trim())) {
    throw new Error(`${county} address GIS malformed feature`);
  }
  return { lots: parsedLots.filter((lot) => lot.parcelId), truncated };
}

const ADDRESS_LOTS_PAGE = 200;
async function lookupCountyParcelsByAddress(county, { houseNumber, streetWord }, options) {
  if (isDisabled()) throw new Error('county parcel GIS disabled');
  const layer = COUNTY_LAYERS[county];
  const number = String(houseNumber);
  const word = String(streetWord || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!layer || !/^\d{1,7}$/.test(number) || word.length < 2) return [];
  const [field] = SITUS_QUERY_FIELDS[county];

  const withGeometry = options?.withGeometry === true;
  const params = new URLSearchParams({
    f: 'json',
    where: `UPPER(${field}) LIKE '${number} %${word}%'`,
    outFields: layer.outFields.join(','),
    returnGeometry: withGeometry ? 'true' : 'false',
    resultRecordCount: String(ADDRESS_LOTS_PAGE),
  });
  if (withGeometry) params.set('outSR', '4326');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMsFor(options));
  const t0 = Date.now();
  try {
    const resp = await fetch(`${layer.url}?${params.toString()}`, { signal: controller.signal });
    if (!resp.ok) throw new Error(`${county} address GIS ${resp.status}`);
    // An answer that is not an ArcGIS object throws here too: an outage.
    const data = await resp.json();
    const { lots, truncated } = parseAddressLotsResponse(data, {
      layer, county, withGeometry, strictTruncated: Boolean(options?.strictTruncated),
    });
    // County + counts only — no address values in logs (PII rule).
    logger.info('[county-parcel-gis] address lots query', { county, lots: lots.length, truncated, elapsedMs: Date.now() - t0 });
    return lots;
  } catch (err) {
    logger.warn('[county-parcel-gis] address lots query failed', {
      county, aborted: err.name === 'AbortError', error: err.message, elapsedMs: Date.now() - t0,
    });
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// All situs strings on the county roll whose address contains the given
// street text ("TOBERMORY" → every parcel on Tobermory Way, including
// multi-situs paired-villa rows). Returns { situs, zips, truncated } — zips
// is index-parallel to situs (roll ZIP or null) for ZIP scoping; truncated
// mirrors the ArcGIS exceededTransferLimit flag so the caller knows a "number
// missing" verdict could be an artifact of the page cap on a long street.
// Fail-open null on error/timeout — the audit is a diagnostic hint, never
// worth sinking a lookup for. The street text is stripped to [A-Z0-9 ] before
// interpolation, so no quoting is reachable.
//
// A numbered route ("SR 70") is queried under EVERY spelling the rolls use
// (routeSpellingVariants), one request per spelling, and the rows merged:
// Manatee's WAF rejects ANY "… OR …" where-clause ("Request Rejected", live
// 10-02), so the variants cannot ride one OR'd query, and stopping at the
// first non-empty spelling would hide a number listed only under another one
// (the audit would then call a real address missing). Any failed request is
// a null (no signal), never a partial answer.
async function queryStreetSitusAddresses(county, streetText, options = {}) {
  if (isDisabled()) return null;
  const layerUrl = COUNTY_LAYERS[county]?.url || SITUS_ONLY_LAYER_URLS[county];
  const fields = SITUS_QUERY_FIELDS[county];
  const text = String(streetText || '').toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!layerUrl || !fields || text.length < 3) return null;
  // options.houseNumber (the audit's targeted query): "<number> %<street>" —
  // one LIKE with a mid-pattern wildcard reaches any direction or spelling
  // between the number and the street ("123 NE US 41", "123 N MAIN ST")
  // without listing them, and needs no AND/OR (Manatee's WAF rejects both,
  // live 10-02). The number is digits only, so no quoting is reachable.
  const numberPrefix = /^\d{1,7}$/.test(String(options.houseNumber ?? '')) ? `${options.houseNumber} %` : '';
  // One deadline across the spellings: the variants run in series (the WAF
  // forbids OR), and a fresh timer per request would stretch the leg's bound
  // ~3x on a slow-but-answering county. Out of time = no signal (null).
  const deadline = Date.now() + timeoutMsFor(options);
  const merged = { situs: [], zips: [], truncated: false };
  for (const variant of routeSpellingVariants(text)) {
    const result = await querySitusLike(county, layerUrl, fields, `${numberPrefix}${variant}`, deadline - Date.now(), options.diag);
    if (result === null) return null;
    merged.situs.push(...result.situs);
    merged.zips.push(...result.zips);
    merged.truncated = merged.truncated || result.truncated;
  }
  return merged;
}

// One situs LIKE request. Null on any failure, including a spent budget;
// `diag` (the replay harness's out-param) records why, so an outage is never
// read as a roll miss.
async function querySitusLike(county, layerUrl, fields, likeBody, timeoutMs, diag) {
  if (timeoutMs <= 0) {
    recordGisDiagError(diag, county, new Error(`${county} street GIS budget spent`), true);
    return null;
  }
  const zipField = SITUS_ZIP_FIELDS[county];
  const params = new URLSearchParams({
    f: 'json',
    where: fields.map((f) => `UPPER(${f}) LIKE '%${likeBody}%'`).join(' OR '),
    outFields: [...fields, zipField].filter(Boolean).join(','),
    returnGeometry: 'false',
    resultRecordCount: '2000',
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const t0 = Date.now();
  try {
    const resp = await fetch(`${layerUrl}?${params.toString()}`, { signal: controller.signal });
    if (!resp.ok) throw new Error(`${county} street GIS ${resp.status}`);
    const data = await resp.json();
    const gisErr = arcgisErrorMessage(data);
    if (gisErr) throw new Error(`${county} street GIS error: ${gisErr}`);
    const situs = [];
    const zips = [];
    for (const f of data?.features || []) {
      const g = ciAttr(f.attributes);
      const line = fields.map((field) => cleanStr(g(field))).filter(Boolean).join(';');
      if (!line) continue;
      situs.push(line);
      // Parallel array: zips[i] is the roll ZIP for situs[i] (null when the
      // layer/row has none — the audit treats unknown as in-scope, fail-open).
      zips.push(zip5(g(zipField)));
    }
    const truncated = !!data?.exceededTransferLimit;
    logger.info('[county-parcel-gis] street situs query', {
      county, matches: situs.length, truncated, elapsedMs: Date.now() - t0,
    });
    return { situs, zips, truncated };
  } catch (err) {
    const aborted = err?.name === 'AbortError';
    recordGisDiagError(diag, county, err, aborted);
    // County + error only — no street/address values in logs (PII rule).
    logger.warn('[county-parcel-gis] street situs query failed', {
      county, aborted, error: err?.message || String(err), elapsedMs: Date.now() - t0,
    });
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ── Subdivision living-sqft median (estimator engine, new-construction) ──
// When the annual roll shows a parcel as vacant/unassessed but the caller
// lives there (new construction), the already-assessed neighbors in the same
// recorded subdivision are the best sourceable size signal. Positive-only,
// fail-open: any miss returns null and the caller falls to its next source.
// Charlotte's ownership layer carries no living-area figure — unsupported.
// The base-plat name match: the base itself, or the base and a space, so
// "FOO PH I" never absorbs "FOO PH II" (Codex r6 P2). `serverBase` asks it of
// the layer in one WHERE. Manatee cannot: its firewall answers an HTML
// "Request Rejected" page for two UPPER() calls joined by AND or OR
// (measured 2026-11-22). So Manatee asks ONE prefix test (`prefixBase`), and
// `baseNameKeeps` applies the delimiter rule to the names it returns.
// Sarasota keeps the server-side form, so a longer plat that only shares the
// prefix never uses up its page cap.
// Each match is { clause(field, upper), keeps(name, upper) }: the WHERE part
// and the check on a returned row's name.
const keepEvery = () => true;
const EXACT_NAME = { clause: (field, upper) => `UPPER(${field}) = '${upper}'`, keeps: keepEvery };
const SERVER_BASE = { clause: (field, upper) => `(UPPER(${field}) = '${upper}' OR UPPER(${field}) LIKE '${upper} %')`, keeps: keepEvery };
const PREFIX_BASE = {
  clause: (field, upper) => `UPPER(${field}) LIKE '${upper}%'`,
  keeps: (name, upper) => {
    const n = String(name ?? '').toUpperCase();
    return n === upper || n.startsWith(`${upper} `);
  },
};
const SUBDIVISION_MEDIAN_FIELDS = {
  Manatee: { nameField: 'PAR_SUBDIV_NAME', livingField: 'BLDGS_SQFT_LIVING', lotField: 'LAND_SQFT_CAMA', base: PREFIX_BASE },
  Sarasota: { nameField: 'subd', livingField: 'living', lotField: 'lsqft', base: SERVER_BASE },
};
const SUBDIVISION_MEDIAN_MIN_SAMPLES = 8;
// Plats mix lot series (40'/52'/62' frontages), each with its own plans, so
// the whole-plat range runs wide. When the subject parcel's lot area is
// known, neighbors within this tolerance of it are the better sample —
// used only when they clear the same floor; otherwise the whole plat.
const SUBDIVISION_LOT_BAND_TOLERANCE = 0.10;

// Recorded plat names carry phase/unit suffixes ("PARRISH LAKES PH IIE
// PB81/164"); when the exact phase has too few assessed homes the query
// widens to the base plat name.
function subdivisionBaseName(name) {
  return String(name || '')
    .replace(/\s+(PH|PHASE|UNIT|SEC|SECTION|PB)\b.*$/i, '')
    .trim();
}

// ArcGIS pages at resultRecordCount and flags a cut-off page with
// exceededTransferLimit; a first page is an UNORDERED sample, so its median
// and extrema describe nothing. Follow the pages (a base plat can exceed
// 1,000 assessed homes) up to this cap; still truncated → no estimate.
const SUBDIVISION_PAGE_SIZE = 1000;
const SUBDIVISION_MAX_PAGES = 5;
// A widened (base-plat) query needs at least this much of the shared
// deadline left to be worth sending.
const SUBDIVISION_MIN_QUERY_MS = 250;

// Rows: [{ living, lot }] sorted by living area. `exact` matches the
// recorded plat name as-is (the subject's own phase); otherwise the name is
// a BASE plat and the match is delimiter-aware — the base itself or the
// base followed by a space — so "FOO PH I" can never absorb "FOO PH II"
// (a trailing-wildcard prefix did exactly that; Codex r6 P2).
async function querySubdivisionLivingSqft(county, whereName, deadlineMs, { exact = false } = {}) {
  const cfg = SUBDIVISION_MEDIAN_FIELDS[county];
  // Injection guard: plat names are alnum/space/slash/dash/&/' — drop quotes
  // entirely rather than escaping (ArcGIS string WHERE, county-hosted layers).
  const safe = String(whereName || '').replace(/'/g, '').trim();
  if (!cfg || !safe) return null;
  const upper = safe.toUpperCase();
  // The base-plat form and its name check are the county's own (see
  // SUBDIVISION_MEDIAN_FIELDS); the exact phase is one comparison everywhere.
  const match = exact ? EXACT_NAME : cfg.base;
  const nameClause = match.clause(cfg.nameField, upper);
  const values = [];
  // Offset advances by the rows the server actually RETURNED (a cut-off
  // page can be shorter than the page size), never by the page size.
  let offset = 0;
  for (let page = 0; page < SUBDIVISION_MAX_PAGES; page += 1) {
    const params = new URLSearchParams({
      f: 'json',
      where: `${nameClause} AND ${cfg.livingField} > 0`,
      outFields: [cfg.livingField, cfg.lotField, cfg.nameField].filter(Boolean).join(','),
      returnGeometry: 'false',
      resultRecordCount: String(SUBDIVISION_PAGE_SIZE),
      // A stable sort makes resultOffset pages disjoint (ArcGIS gives no
      // order guarantee without one); the living-area field exists on every
      // supported layer, and ties carry identical values anyway.
      orderByFields: cfg.livingField,
      ...(offset > 0 ? { resultOffset: String(offset) } : {}),
    });
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) throw new Error('subdivision layer deadline exhausted');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remainingMs);
    let data;
    try {
      const resp = await fetch(`${COUNTY_LAYERS[county].url}?${params.toString()}`, { signal: controller.signal });
      if (!resp.ok) throw new Error(`subdivision layer ${resp.status}`);
      data = await resp.json();
    } finally {
      clearTimeout(timer);
    }
    const gisErr = arcgisErrorMessage(data);
    if (gisErr) throw new Error(`subdivision layer error: ${gisErr}`);
    const features = Array.isArray(data?.features) ? data.features : [];
    for (const f of features) {
      const attrs = ciAttr(f?.attributes || {});
      const living = positiveOrNull(attrs(cfg.livingField));
      if (living && match.keeps(attrs(cfg.nameField), upper)) values.push({ living, lot: cfg.lotField ? positiveOrNull(attrs(cfg.lotField)) : null });
    }
    // No rows with the limit flag set would loop on the same offset forever.
    if (data?.exceededTransferLimit !== true || features.length === 0) return values.sort((a, b) => a.living - b.living);
    offset += features.length;
  }
  // Still truncated after the page cap: an incomplete, unordered population.
  logger.warn('[county-parcel-gis] subdivision sample truncated past the page cap', { county, pages: SUBDIVISION_MAX_PAGES });
  return null;
}

// Returns { medianSqft, sampleCount, minSqft, maxSqft, p25, p75,
// subdivisionQueried, lotBanded, platSampleCount } or null (unsupported
// county, no subdivision, too few samples, provider failure). min/max are
// the assessed neighbors' range — the admin lookup shows it beside the
// median so an operator can judge how tight the plat's plans run before
// confirming a size with the customer. With `lotSqft`, the sample narrows
// to neighbors on similar-size lots when enough of them exist (lotBanded);
// platSampleCount is the whole plat's count either way.
// options.timeoutMs is ONE deadline shared by the exact-phase query, its
// widened base-plat retry, and any pagination — never a per-request
// allowance, so the caller's budget holds. options.diag (optional object)
// gets `failed: true` when the layer errored/timed out, so a caller can
// tell "the county answered and the sample was too thin" (a settled
// negative) from "the county never answered" (worth retrying later).
async function lookupSubdivisionMedianLivingSqft({ county, subdivision, lotSqft = null } = {}, options = {}) {
  if (isDisabled()) {
    // Kill switch: nothing was attempted — never a settled negative.
    if (options.diag && typeof options.diag === 'object') options.diag.skipped = true;
    return null;
  }
  const key = normalizeCountyName(county);
  if (!SUBDIVISION_MEDIAN_FIELDS[key] || !String(subdivision || '').trim()) return null;
  const timeoutMs = timeoutMsFor(options);
  const t0 = Date.now();
  const deadlineMs = t0 + timeoutMs;
  try {
    let queried = String(subdivision).trim();
    let rows = await querySubdivisionLivingSqft(key, queried, deadlineMs, { exact: true });
    // null = the exact phase was TRUNCATED past the page cap (a huge
    // population) — widening could only be bigger, so stop here.
    if (rows === null) return null;
    if (rows.length < SUBDIVISION_MEDIAN_MIN_SAMPLES) {
      // Widen to the base plat with the delimiter-aware match. This runs
      // even when the recorded name IS the base (no phase/unit suffix):
      // the exact query above matched only rows stored under that bare
      // string, while the phases ("BASE PH I", "BASE UNIT 2") sit behind
      // the `LIKE 'BASE %'` arm (Codex r1 P2 on #4639).
      const base = subdivisionBaseName(queried) || queried;
      if (deadlineMs - Date.now() >= SUBDIVISION_MIN_QUERY_MS) {
        queried = base;
        rows = await querySubdivisionLivingSqft(key, base, deadlineMs);
      } else if (options.diag && typeof options.diag === 'object') {
        // The broader population was never asked — not a settled negative.
        options.diag.incomplete = true;
      }
    }
    if (!rows || rows.length < SUBDIVISION_MEDIAN_MIN_SAMPLES) return null;
    // Lot-series band: neighbors within the tolerance of the subject's lot
    // area, when enough of them clear the floor on their own.
    let lotBanded = false;
    let sample = rows;
    const lot = Number(lotSqft);
    if (Number.isFinite(lot) && lot > 0) {
      const lo = lot * (1 - SUBDIVISION_LOT_BAND_TOLERANCE);
      const hi = lot * (1 + SUBDIVISION_LOT_BAND_TOLERANCE);
      const banded = rows.filter((r) => r.lot && r.lot >= lo && r.lot <= hi);
      if (banded.length >= SUBDIVISION_MEDIAN_MIN_SAMPLES) {
        sample = banded;
        lotBanded = true;
      }
    }
    const values = sample.map((r) => r.living);
    const mid = Math.floor(values.length / 2);
    const median = values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
    logger.info('[county-parcel-gis] subdivision median resolved', {
      county: key, samples: values.length, platSamples: rows.length, lotBanded, elapsedMs: Date.now() - t0,
    });
    return {
      medianSqft: Math.round(median),
      sampleCount: values.length,
      minSqft: values[0],
      maxSqft: values[values.length - 1],
      p25: values[Math.floor(values.length / 4)],
      p75: values[Math.floor((values.length * 3) / 4)],
      subdivisionQueried: queried,
      lotBanded,
      platSampleCount: rows.length,
    };
  } catch (err) {
    if (options.diag && typeof options.diag === 'object') options.diag.failed = true;
    // Subdivision names never appear in logs (PII-adjacent parcel data rule).
    logger.warn('[county-parcel-gis] subdivision median lookup failed', {
      county: key || null, error: err?.message || String(err), elapsedMs: Date.now() - t0,
    });
    return null;
  }
}

module.exports = {
  countyParcelLayerUrl,
  lookupCountyParcelByPoint,
  lookupSarasotaPlatNames,
  lookupCountyParcelsByAddress,
  // The kill switch, so the neighborhood pass can tell "GIS off" from a miss.
  countyParcelGisDisabled: isDisabled,
  unitParcelFromAggregate,
  unitParcelFromAggregateRow,
  normalizeUnitId,
  lookupCountyParcelAttributesById,
  queryStreetSitusAddresses,
  countyUseDescToPropertyType,
  dorMajorCategory,
  normalizeCountyName,
  lookupSubdivisionMedianLivingSqft,
  SUBDIVISION_MEDIAN_MIN_SAMPLES,
  // Also the first step of the neighborhood directory's community name
  // (services/neighborhood-access.js), which then collapses further.
  subdivisionBaseName,
  _private: {
    COUNTY_LAYERS,
    queryCountyLayer,
    paoParcelIdFrom,
    zip5,
    yesNoFlag,
    subdivisionBaseName,
  },
};
