/**
 * Reads the free 2018 USGS laser height survey for one home (public, no key, no charge).
 *
 * The survey is stored as an Entwine Point Tile tree: `ept-hierarchy/*.json` lists the tiles and `ept-data/*.laz` holds
 * the points, in Web Mercator meters. Only tiles that overlap the home are read, with a byte cap and one deadline.
 */
'use strict';

const { wgs84ToFloridaWestFeet } = require('./manatee-pixel-turf-math');

const SURVEY_YEAR = 2018;
const SURVEY_ROOT = 'https://s3-us-west-2.amazonaws.com/usgs-lidar-public/FL_Peninsular_FDEM_';
const SURVEY_NAME = Object.freeze({ manatee: 'Manatee', sarasota: 'Sarasota', charlotte: 'Charlotte' });
const MAX_BYTES = 40 * 1024 * 1024;
const MAX_TILES = 60;
const MAX_TILE_SIDE_M = 1500; // A wider tile holds only a handful of points for one home.
const PARALLEL = 8;
const MERCATOR_R = 6378137;
const NOISE_CLASSES = new Set([7, 18]);

const childKeys = ([d, x, y, z]) => Array.from({ length: 8 }, (_, i) => [
  d + 1, 2 * x + (i & 1), 2 * y + ((i >> 1) & 1), 2 * z + ((i >> 2) & 1),
]);

function tileOverlaps([d, x, y], cube, box) {
  const side = (cube[3] - cube[0]) / 2 ** d;
  const minX = cube[0] + x * side;
  const minY = cube[1] + y * side;
  return minX <= box[2] && minX + side >= box[0] && minY <= box[3] && minY + side >= box[1];
}

/** The tiles that overlap `box` (Web Mercator meters). `readJson(path)` reads one file of the survey. */
async function listTiles({ cube, box, readJson }) {
  const found = [];
  let level = [{ key: [0, 0, 0, 0], page: await readJson('ept-hierarchy/0-0-0-0.json') }];
  while (level.length) {
    const next = await Promise.all(level.map(async ({ key, page }) => {
      const name = key.join('-');
      if (!page[name] || !tileOverlaps(key, cube, box)) return [];
      // -1 means the count is in a page of its own.
      const own = page[name] === -1 ? await readJson(`ept-hierarchy/${name}.json`) : page;
      if (own[name] > 0 && (cube[3] - cube[0]) / 2 ** key[0] <= MAX_TILE_SIDE_M) found.push(name);
      return childKeys(key).map((child) => ({ key: child, page: own }));
    }));
    level = next.flat();
    if (found.length > MAX_TILES) throw new Error('height_too_many_tiles');
  }
  return found;
}

/** The compressed tiles for one home. Throws on a failed read, so a half-read home is never measured. */
async function fetchHeightTiles({ county, box, fetchImpl, signal }) {
  const root = `${SURVEY_ROOT}${SURVEY_NAME[county]}_${SURVEY_YEAR}/`;
  const read = async (path, body) => {
    const res = await fetchImpl(root + path, { signal });
    if (!res.ok) throw new Error(`height_http_${res.status}`);
    return body(res);
  };
  const readJson = (path) => read(path, (res) => res.json());
  const { bounds } = await readJson('ept.json');
  const names = await listTiles({ cube: bounds, box, readJson });
  const tiles = [];
  let bytes = 0;
  const worker = async () => {
    while (names.length) {
      const tile = await read(`ept-data/${names.shift()}.laz`, (res) => res.arrayBuffer());
      bytes += tile.byteLength;
      if (bytes > MAX_BYTES) throw new Error('height_too_many_bytes');
      tiles.push(tile);
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  return tiles;
}

/** Calls `onPoint(eastFt, northFt, zMeters, classification, intensity)` for each real point of a tile inside `box`. */
function readTilePoints(laz, tile, box, onPoint) {
  const file = laz._malloc(tile.byteLength);
  const reader = new laz.LASZip();
  let point = 0;
  try {
    laz.HEAPU8.set(new Uint8Array(tile), file);
    const head = new DataView(tile);
    const scale = [131, 139, 147].map((at) => head.getFloat64(at, true));
    const offset = [155, 163, 171].map((at) => head.getFloat64(at, true));
    reader.open(file, tile.byteLength);
    const newFormat = reader.getPointFormat() >= 6;
    point = laz._malloc(reader.getPointLength());
    const count = reader.getCount();
    for (let i = 0; i < count; i += 1) {
      reader.getPoint(point);
      const view = new DataView(laz.HEAPU8.buffer, point);
      const x = view.getInt32(0, true) * scale[0] + offset[0];
      const y = view.getInt32(4, true) * scale[1] + offset[1];
      const kind = newFormat ? view.getUint8(16) : view.getUint8(15) & 31;
      if (x <= box[0] || x >= box[2] || y <= box[1] || y >= box[3] || NOISE_CLASSES.has(kind)) continue;
      const lat = (2 * Math.atan(Math.exp(y / MERCATOR_R)) - Math.PI / 2) * (180 / Math.PI);
      const [east, north] = wgs84ToFloridaWestFeet((x / MERCATOR_R) * (180 / Math.PI), lat);
      onPoint(east, north, view.getInt32(8, true) * scale[2] + offset[2], kind, view.getUint16(12, true));
    }
  } finally {
    reader.delete();
    laz._free(point);
    laz._free(file);
  }
}

module.exports = { SURVEY_YEAR, fetchHeightTiles, listTiles, readTilePoints };
