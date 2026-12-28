'use strict';

// One home's photo, the question, and the answer turned into station spots. No database.
//
// The photo is the county's own aerial (public record). The spots are saved for, and shown on, that same photo: Google's
// picture sits up to 10 ft off it, and a position may not be worked out from Google's (google-maps-provider.js).
// Everything is in feet from the photo's centre: x east, y south.
const sharp = require('sharp');
const R = require('./roof-imagery-geometry');
const G = require('./station-placement-geometry');
const { FRAME: MAP, photoName, countyFrameUrl } = require('./station-map-photo');
const { MAX_ACTIVE_STATIONS } = require('./termite-stations');
const { rodentBaitBracketFor } = require('./pricing-engine/service-pricing');

const CROP_METERS = 66;
const FEET_PER_METER = 1 / 0.3048;
const VIEW_FT = 150;
const VIEW_PX = 1024;
const PIN_RADIUS = 0.035;
const HIDDEN_TENTHS = 5;
const MAX_OUTPUT_TOKENS = 4000;
// The roof read must be the booked home's: the middle of its outline (or its map point) is on that roof or this close to it.
const HOME_WITHIN_FT = 15;
const PHOTO_EDGE = 5;
const EDGE = 0.02;
const MIN_HOUSE_SQFT = 300;
// The roof-read's Sarasota source covers only the city; the county's own covers all of it.
const SARASOTA_COUNTY = Object.freeze({ source: 'sarasota_county_2025_3in', label: 'Sarasota County 2025 (3-inch)', resolutionM: 0.0762, exportUrl: 'https://ags3.scgov.net/agsimg/rest/services/Imagery2020s/SC2025/ImageServer/exportImage' });
const OUTLINES = Object.freeze({
  sarasota: ['https://ags3.scgov.net/server/rest/services/Hosted/BuildingFootprint/FeatureServer/0/query', 'objectid'],
  other: ['https://services2.arcgis.com/FiaPA4ga0iQKduv3/arcgis/rest/services/USA_Structures_View/FeatureServer/0/query', 'BUILD_ID'],
});

const sourceFor = (county, lat, lng) => {
  const key = R.countyKey(county);
  if (key === 'sarasota') return SARASOTA_COUNTY;
  const source = key && R.resolvePrimarySource(lat, lng, key);
  return source && !source.fallback ? source : null;
};

// ── The question ──────────────────────────────────────────────────────────

// Frozen as tested on 20 homes (2026-12-23, 17 right). Change the words only with a new test.
const withOutline = `The yellow outline is the roof edge of one home from a building file, already lined up with the photo.`;
const prompt = (outlined) => `Top-down aerial photo, north up, ${VIEW_FT} ft across. ${outlined ? withOutline : 'The home in question is the one at the centre of the photo.'}
1. "home": "one" for a stand-alone home; "attached" if this roof is shared with another home (duplex, villa, townhouse); "hidden" if trees or shadow hide much of the roof edge.
2. "roof": trace the true outer roof edge of this home yourself from the photo, 4 to 24 corner points. ${outlined ? 'The yellow line can miss a garage, porch or entry, or cut a corner: follow the roof you see, not the line.' : 'Include the garage, porches and entries.'} Leave out screened enclosures.
3. "areas": trace every one of these that touches the home or is within 6 ft of it. Give 4 to 10 corner points each. All points are x and y from 0 to 1000 (x left to right, y top to bottom), following the real edge.
 - "cage": a screened pool or patio enclosure (a grid of thin white, bronze or black beams, often over a pool). Trace the whole enclosure${outlined ? ', including any part inside the yellow outline' : ''}.
 - "patio": paving, a pool or a pool deck next to the home that is not under a cage.
 - "driveway": driveway and paved walks that touch the home. Trace only from the home to 25 ft away.
 - "water": the near edge of a pond, lake, canal or ditch within 25 ft of the home.
4. "hidden_tenths": how many tenths of this home's roof edge you cannot see because of trees or dark shadow, 0 to 10.
5. "door": one point at the front entry, or an empty list if you can't tell.
6. "cover": up to 6 points where dense shrubs touch the home or a fence meets it.
Do not trace grass, plant beds, shadows or anything of a neighbor's. An empty list is fine.`;
const POINT = { type: 'object', properties: { x: { type: 'integer' }, y: { type: 'integer' } }, required: ['x', 'y'] };
const points = (minItems, maxItems) => ({ type: 'array', ...(minItems ? { minItems } : {}), maxItems, items: POINT });
const KINDS = ['cage', 'patio', 'driveway', 'water'];
const SCHEMA = {
  type: 'object',
  properties: {
    door: points(0, 1),
    cover: points(0, 6),
    hidden_tenths: { type: 'integer' },
    home: { type: 'string', enum: ['one', 'attached', 'hidden'] },
    roof: points(4, 24),
    areas: { type: 'array', maxItems: 10, items: { type: 'object', properties: { kind: { type: 'string', enum: KINDS }, points: points(3, 10) }, required: ['kind', 'points'] } },
  },
  required: ['home', 'hidden_tenths', 'roof', 'areas', 'door', 'cover'],
};

// ── The photo ─────────────────────────────────────────────────────────────

async function fetchPhoto(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`county photo ${res.status}`);
  const buffer = Buffer.from(await res.arrayBuffer());
  const check = await R.inspectAerialBuffer(buffer);
  if (!check.usable) throw new Error(`county photo ${check.reason}`);
  return buffer;
}

// Building outlines near the home, in feet. None is fine: the question is then asked without one.
async function fetchOutlines(county, lat, lng) {
  const [endpoint, idField] = OUTLINES[R.countyKey(county)] || OUTLINES.other;
  const url = `${endpoint}?${new URLSearchParams({
    geometry: [lng - 0.0005, lat - 0.00045, lng + 0.0005, lat + 0.00045].join(), geometryType: 'esriGeometryEnvelope', inSR: '4326',
    spatialRel: 'esriSpatialRelIntersects', outFields: idField, returnGeometry: 'true', outSR: '4326', f: 'json',
  })}`;
  try {
    const { features = [] } = await (await fetch(url, { signal: AbortSignal.timeout(15000) })).json();
    const centre = R.latLngToMercator(lat, lng);
    const scale = Math.cos((lat * Math.PI) / 180) * FEET_PER_METER;
    return features.map((f) => f?.geometry?.rings?.[0]).filter((ring) => ring?.length > 3).map((ring) => ring.slice(0, -1).map(([lo, la]) => {
      const m = R.latLngToMercator(la, lo);
      return { x: (m.x - centre.x) * scale, y: (centre.y - m.y) * scale };
    }));
  } catch { return []; }
}

const middle = (values) => (Math.min(...values) + Math.max(...values)) / 2;

// The home's own outline, slid onto its roof in the photo, or null.
async function homeOutline(photo, feetPerPixel, rings) {
  if (!rings.length) return null;
  const { data, info } = await sharp(photo).removeAlpha().blur(1.2).raw().toBuffer({ resolveWithObject: true });
  const shifts = G.alignRings(rings, G.edgeField({ data, ...info }), feetPerPixel);
  return rings.map((ring, i) => G.slide(ring, shifts[i])).find((ring) => G.pointInPolygon({ x: 0, y: 0 }, ring)) || null;
}

/** What to send for one home: { frame, request } and the picture its map will show (mapPhoto), or null when there is no county photo to read. Throws when a fetch fails. */
async function buildRead({ lat: rawLat, lng: rawLng, county }) {
  const [lat, lng] = [R.roundCentre(rawLat), R.roundCentre(rawLng)];
  const source = sourceFor(county, lat, lng);
  if (!source) return null;
  const [photo, mapPhoto, rings] = await Promise.all([
    fetchPhoto(R.exportRequestUrl(source, lat, lng, { cropMeters: CROP_METERS })), fetchPhoto(countyFrameUrl(source, { lat, lng })), fetchOutlines(county, lat, lng),
  ]);
  const { width } = await sharp(photo).metadata();
  const feetPerPixel = (CROP_METERS * FEET_PER_METER) / width;
  const outline = await homeOutline(photo, feetPerPixel, rings);
  const centre = outline ? { x: middle(outline.map((p) => p.x)), y: middle(outline.map((p) => p.y)) } : { x: 0, y: 0 };
  const half = Math.ceil(VIEW_FT / 2 / feetPerPixel);
  const padded = await sharp(photo).extend({ top: half, bottom: half, left: half, right: half, background: '#000' }).toBuffer();
  const view = await sharp(padded).extract({
    left: Math.round(width / 2 + centre.x / feetPerPixel), top: Math.round(width / 2 + centre.y / feetPerPixel), width: 2 * half, height: 2 * half,
  }).resize(VIEW_PX, VIEW_PX).toBuffer();
  const at = (p) => `${VIEW_PX / 2 + ((p.x - centre.x) * VIEW_PX) / VIEW_FT},${VIEW_PX / 2 + ((p.y - centre.y) * VIEW_PX) / VIEW_FT}`;
  const line = outline ? `<polygon points="${outline.map(at).join(' ')}" fill="none" stroke="#ff0" stroke-width="3"/>` : '';
  const image = await sharp(view).composite([{ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${VIEW_PX}" height="${VIEW_PX}">${line}</svg>`) }]).jpeg({ quality: 88 }).toBuffer();
  return {
    frame: { lat, lng, photo: photoName(source, { lat, lng }), x: centre.x, y: centre.y },
    mapPhoto,
    request: {
      contents: [{ role: 'user', parts: [{ inline_data: { mime_type: 'image/jpeg', data: image.toString('base64') } }, { text: prompt(!!outline) }] }],
      generationConfig: { responseMimeType: 'application/json', responseSchema: SCHEMA, maxOutputTokens: MAX_OUTPUT_TOKENS, thinkingConfig: { thinkingLevel: 'LOW' } },
    },
  };
}

// ── The answer ────────────────────────────────────────────────────────────

const validPoints = (list, min, max) => Array.isArray(list) && list.length >= min && list.length <= max
  && list.every((p) => [p?.x, p?.y].every((n) => Number.isFinite(n) && n >= 0 && n <= 1000));

function validAnswer(a) {
  return !!a && ['one', 'attached', 'hidden'].includes(a.home) && Number.isFinite(a.hidden_tenths) && validPoints(a.roof, 4, 24)
    && validPoints(a.door, 0, 1) && validPoints(a.cover, 0, 6)
    && Array.isArray(a.areas) && a.areas.every((area) => KINDS.includes(area?.kind) && validPoints(area.points, 3, 10));
}

// A spot in feet as a pin on the visit map's picture, in the saved station's own shape.
function pinAt(frame, spot) {
  const world = 256 * (2 ** MAP.zoom);
  const metersPerPixel = (2 * Math.PI * 6378137 * Math.cos((frame.lat * Math.PI) / 180)) / world;
  const feetPerPixel = metersPerPixel * FEET_PER_METER;
  return {
    type: 'circle',
    cx: 0.5 + spot.x / feetPerPixel / MAP.width,
    cy: 0.5 + spot.y / feetPerPixel / MAP.height,
    r: PIN_RADIUS,
    ref: { lat: frame.lat, lng: frame.lng, ...MAP, photo: frame.photo },
  };
}

// { points, gap }: `gap` is a paved stretch of over 30 ft with no soil for a termite station, { feet, side }, for the office.
const DRILL_FT = 30;
const sideOf = (p, house) => {
  const [dx, dy] = [p.x - middle(house.map((q) => q.x)), p.y - middle(house.map((q) => q.y))];
  return Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'east' : 'west') : (dy > 0 ? 'south' : 'north');
};
function spotsFor(program, { house, by, door, cover, count, quoted }) {
  const [cages, patios, paved, water] = ['cage', 'patio', 'driveway', 'water'].map(by);
  if (program === 'termite') {
    const route = G.routeAround(house, cages, G.TERMITE_OFFSET_FT, { patios, water });
    const hard = [...paved, ...patios];
    const spots = G.placeTermite(route, house, hard, quoted);
    const gap = G.longestPaved(route, hard);
    return { points: spots.map((d) => G.pointAt(route, d)), gap: gap?.feet > DRILL_FT ? { feet: gap.feet, side: sideOf(gap.mid, house) } : null };
  }
  const wall = G.routeAround(house, [], G.RODENT_OFFSET_FT, { water });
  const outside = G.routeAround(house, cages, G.RODENT_OFFSET_FT, { patios, water });
  return { points: G.placeRodent(wall, house, count, { outside, blocked: [...cages, ...patios], paved, cover, door }).map((d) => G.pointAt(wall, d)), gap: null };
}

// A shape that runs to the photo's edge goes on past it, nobody knows how far.
const cutOff = (points) => points.some((p) => Math.min(p.x, p.y) < PHOTO_EDGE || Math.max(p.x, p.y) > 1000 - PHOTO_EDGE);

// The booked home's roof in feet, or why there is none to trust: a bad answer, a shared roof, one under trees or another home's.
function houseIn(answer, frame, feet) {
  if (!validAnswer(answer)) return { blank: 'bad_answer' };
  const unread = answer.hidden_tenths >= HIDDEN_TENTHS ? 'roof_hidden' : { attached: 'shared_roof', hidden: 'roof_hidden' }[answer.home];
  if (unread) return { blank: unread };
  if ([answer.roof, ...answer.areas.filter((area) => area.kind === 'cage').map((area) => area.points)].some(cutOff)) return { blank: 'off_the_map' };
  const house = answer.roof.map(feet);
  // Crossed walls or a sliver is not a house: spots around it would be nonsense.
  if (G.polygonArea(house) < MIN_HOUSE_SQFT || !G.isSimplePolygon(house)) return { blank: 'bad_answer' };
  const target = { x: frame.x, y: frame.y };
  if (!G.pointInPolygon(target, house) && G.distanceToPolygonEdge(target, house) > HOME_WITHIN_FT) return { blank: 'other_roof' };
  return { house };
}

/**
 * The model's answer as { spots } or { blank: reason }. Never a guess: a roof that can't be trusted or a home that does not
 * fit the map gives a blank map. `quoted` is the number on the estimate, or null.
 */
function readSpots(answer, { frame, program, quoted = null }) {
  const feet = (p) => ({ x: (p.x / 1000 - 0.5) * VIEW_FT + frame.x, y: (p.y / 1000 - 0.5) * VIEW_FT + frame.y });
  const { house, blank } = houseIn(answer, frame, feet);
  if (blank) return { blank };
  const count = quoted || rodentBaitBracketFor(G.polygonArea(house)).stations;
  const by = (kind) => answer.areas.filter((area) => area.kind === kind).map((area) => area.points.map(feet));
  if ([house, ...by('cage')].flat().some((p) => Math.max(Math.abs(p.x), Math.abs(p.y)) > G.ROOM_FT)) return { blank: 'off_the_map' };
  const { points, gap } = spotsFor(program, { house, by, count, quoted, door: answer.door.map(feet), cover: answer.cover.map(feet) });
  const spots = points.map((point) => pinAt(frame, point));
  if (!spots.length || (program === 'rodent' && spots.length < count)) return { blank: 'no_room' };
  if (spots.length > MAX_ACTIVE_STATIONS) return { blank: 'too_many' };
  if (spots.some((pin) => Math.min(pin.cx, pin.cy) < EDGE || Math.max(pin.cx, pin.cy) > 1 - EDGE)) return { blank: 'off_the_map' };
  return { spots, gap };
}

/** The county's photo of a home, exactly as its visit map shows it: { name, buffer }, or null when there is none. */
async function countyMapPhoto({ lat: rawLat, lng: rawLng, county }) {
  const home = { lat: R.roundCentre(rawLat), lng: R.roundCentre(rawLng) };
  const source = sourceFor(county, home.lat, home.lng);
  return source ? { name: photoName(source, home), buffer: await fetchPhoto(countyFrameUrl(source, home)) } : null;
}

const sourceById = (id) => (id === SARASOTA_COUNTY.source ? SARASOTA_COUNTY : R.findSourceById(id));

module.exports = { sourceById, countyMapPhoto, buildRead, readSpots, MAX_OUTPUT_TOKENS };
