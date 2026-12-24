'use strict';

// Our own copy of the county photo behind a home's AI-placed station map. The county's servers can take 20 seconds and drop
// a year's photos when the next one comes, and Google's picture sits up to 10 ft off the photo the stations were placed on.
//
// A photo is named by its source and centre, `manatee_2026_rgb/27.44000,-82.46000`, and always shows the visit map's frame
// around that centre, so the name alone says what ground it covers. Stations carry the name in `ref.photo`.
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
const config = require('../config');
const R = require('./roof-imagery-geometry');
const { haversineMeters } = require('./bouncie-payload');
const { latLngToWebMercatorPoint } = require('./service-report/map-projection');

const FRAME = Object.freeze({ zoom: 20, width: 640, height: 340 });
const NAME = /^([a-z0-9_]{1,40})\/(-?\d{2}\.\d{5}),(-?\d{2}\.\d{5})$/;
const EARTH_AROUND_M = 2 * Math.PI * 6378137;

const isPhotoName = (value) => typeof value === 'string' && NAME.test(value);
const shapeOf = (row) => { try { return typeof row.geometry_image === 'string' ? JSON.parse(row.geometry_image) : row.geometry_image; } catch { return null; } };
/** The part of a pin's `ref` that names its photo, for a saved shape: { photo }, or {} on any other picture. */
const photoRef = (ref) => (isPhotoName(ref.photo) ? { photo: ref.photo } : {});
const photoName = (source, { lat, lng }) => `${source.source}/${lat.toFixed(5)},${lng.toFixed(5)}`;
const keyOf = (name) => `station-maps/${name}.jpg`;

/** The county's export address for exactly the map's frame around a point. */
function countyFrameUrl(source, { lat, lng }) {
  const metersPerPixel = EARTH_AROUND_M / (256 * (2 ** FRAME.zoom));
  const p = latLngToWebMercatorPoint(lat, lng);
  const [x, y] = [(p.x - 0.5) * EARTH_AROUND_M, (0.5 - p.y) * EARTH_AROUND_M];
  const [dx, dy] = [(FRAME.width / 2) * metersPerPixel, (FRAME.height / 2) * metersPerPixel];
  return R.exportRequestUrlForExtent(source, { xmin: x - dx, ymin: y - dy, xmax: x + dx, ymax: y + dy }, FRAME.width * 2, FRAME.height * 2);
}

async function saveStationPhoto(name, buffer) {
  const s3 = new S3Client({ region: config.s3.region, credentials: { accessKeyId: config.s3.accessKeyId, secretAccessKey: config.s3.secretAccessKey } });
  await s3.send(new PutObjectCommand({ Bucket: config.s3.bucket, Key: keyOf(name), Body: buffer, ContentType: 'image/jpeg' }));
}

/**
 * The photo a set of pins was placed on, as the map picture it is ({ photo, url, center, zoom, width, height,
 * attributionText }), or null when they stand on Google's.
 */
async function photoBehind(shapes) {
  const name = shapes.map((shape) => shape?.ref?.photo).find(isPhotoName);
  if (!name) return null;
  const [, sourceId, lat, lng] = NAME.exec(name);
  const source = require('./station-placement-read').sourceById(sourceId);
  if (!source) return null;
  const PhotoService = require('./photos');
  const url = await PhotoService.getViewUrl(keyOf(name), PhotoService.CUSTOMER_DWELL_TTL_SECONDS);
  return { ...FRAME, photo: name, url, center: { lat: Number(lat), lng: Number(lng) }, attributionText: `Photo © ${source.label}` };
}

// A photo is the picture of one home. The map asked for has to be that home's (its centre can sit a little off the house), or
// the pins of a former address, or of the house next door, would show as this one's.
const SAME_HOME_M = 18;
function photoHere(photo, map) {
  if (!photo) return null;
  const metres = haversineMeters(photo.center.lat, photo.center.lng, Number(map?.center?.lat), Number(map?.center?.lng));
  return metres <= SAME_HOME_M ? photo : null;
}

/** The rows a map can show: a pin placed on a photo is shown on that photo or not at all, never moved to another picture. */
const rowsShownOn = (photo, rows) => (photo ? rows : rows.filter((row) => !isPhotoName(shapeOf(row)?.ref?.photo)));

/** The same for a customer's station rows, one per program: { termite, rodent }. A photo that can't be signed is left out. */
async function photosByProgram(rows) {
  const programs = [...new Set(rows.map((row) => row.program || 'termite'))];
  const photos = await Promise.all(programs.map((program) => photoBehind(rows.filter((row) => (row.program || 'termite') === program).map(shapeOf)).catch(() => null)));
  return Object.fromEntries(programs.map((program, i) => [program, photos[i]]));
}

module.exports = { photoRef, photoBehind, photoHere, rowsShownOn, photosByProgram, FRAME, NAME, isPhotoName, photoName, keyOf, countyFrameUrl, saveStationPhoto };
