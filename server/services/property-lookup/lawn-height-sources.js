/**
 * Everything the three-county lawn size reads for one home: the county photo, the lots around it and the height survey.
 * All of it is free public data. Nothing but map coordinates is sent out.
 */
'use strict';

const sharp = require('sharp');
const { COUNTY_IMAGERY, latLngToMercator } = require('../roof-imagery-geometry');
const { countyParcelLayerUrl } = require('./county-parcel-gis');
const { fetchHeightTiles } = require('./lawn-height-points');
const { wgs84ToFloridaWestFeet } = require('./manatee-pixel-turf-math');

const EDGE_FT = 52; // Room around the lot for the street strip and the road beyond it.
const SURVEY_EDGE_M = 24; // Reaches past the photo's corners on every side.
const MAX_SIDE_FT = 860;

/** The photo frame in whole feet around the lot, and the same area in the survey's own meters. Null when too large. */
function frameFor(ring) {
  const feet = ring.map(([lng, lat]) => wgs84ToFloridaWestFeet(lng, lat));
  const meters = ring.map(([lng, lat]) => latLngToMercator(lat, lng));
  const east = feet.map((p) => p[0]);
  const north = feet.map((p) => p[1]);
  const left = Math.min(...east) - EDGE_FT;
  const top = Math.max(...north) + EDGE_FT;
  const w = Math.ceil(Math.max(...east) + EDGE_FT - left);
  const h = Math.ceil(top - Math.min(...north) + EDGE_FT);
  if (!(w <= MAX_SIDE_FT && h <= MAX_SIDE_FT)) return null;
  const edge = SURVEY_EDGE_M / Math.cos((ring[0][1] * Math.PI) / 180);
  const xs = meters.map((p) => p.x);
  const ys = meters.map((p) => p.y);
  return {
    left, top, w, h,
    lot: feet.map(([x, y]) => [x - left, top - y]),
    surveyBox: [Math.min(...xs) - edge, Math.min(...ys) - edge, Math.max(...xs) + edge, Math.max(...ys) + edge],
  };
}

async function read(url, { fetchImpl, signal }) {
  const res = await fetchImpl(url, { signal });
  if (!res.ok) throw new Error(`http_${res.status}`);
  return res;
}

/** The county photo at half a foot per pixel, as red, green, blue bytes. */
async function fetchPhoto(county, { left, top, w, h }, io) {
  const query = new URLSearchParams({
    bbox: [left, top - h, left + w, top].join(','),
    bboxSR: '2237', imageSR: '2237', size: `${w * 2},${h * 2}`, format: 'png', f: 'image',
    // Charlotte's photo is a map service, which takes neither of these.
    ...(county === 'charlotte' ? {} : { bandIds: '0,1,2', interpolation: 'RSP_BilinearInterpolation' }),
  });
  const res = await read(`${COUNTY_IMAGERY[county].exportUrl}?${query}`, io);
  const { data, info } = await sharp(Buffer.from(await res.arrayBuffer())).removeAlpha().toColourspace('srgb').raw()
    .toBuffer({ resolveWithObject: true });
  if (info.width !== w * 2 || info.height !== h * 2 || info.channels !== 3) throw new Error('photo_wrong_size');
  return new Uint8Array(data);
}

/** The outlines of every county lot that touches the frame, in frame feet. */
async function fetchLots(county, { left, top, w, h }, io) {
  const query = new URLSearchParams({
    f: 'json', geometry: [left, top - h, left + w, top].join(','), geometryType: 'esriGeometryEnvelope',
    inSR: '2237', outSR: '2237', spatialRel: 'esriSpatialRelIntersects', returnGeometry: 'true', outFields: '',
  });
  const body = await (await read(`${countyParcelLayerUrl(county)}?${query}`, io)).json();
  if (!Array.isArray(body.features) || body.exceededTransferLimit) throw new Error('lots_unreadable');
  return body.features.map(({ geometry }) => (geometry?.rings || []).map((ring) => ring.map(([x, y]) => [x - left, top - y])));
}

/** Reads all three sources at once. Any failure throws, so a home is measured from everything or not at all. */
async function readLawnSources({ county, frame, fetchImpl, signal }) {
  const io = { fetchImpl, signal };
  const [rgb, lots, tiles] = await Promise.all([
    fetchPhoto(county, frame, io),
    fetchLots(county, frame, io),
    fetchHeightTiles({ county, box: frame.surveyBox, fetchImpl, signal }),
  ]);
  return { rgb, lots, tiles };
}

module.exports = { frameFor, readLawnSources };
