'use strict';

// Our own copy of the county photo behind a home's AI-placed station map. The county's servers can take 20 seconds and drop
// a year's photos when the next one comes, and Google's picture sits up to 10 ft off the photo the stations were placed on.
//
// A photo is named by its source and centre, `manatee_2026_rgb/27.44000,-82.46000`, and always shows the visit map's frame
// around that centre, so the name alone says what ground it covers. Stations carry the name in `ref.photo`.
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
const config = require('../config');
const R = require('./roof-imagery-geometry');
const { latLngToWebMercatorPoint } = require('./service-report/map-projection');

const FRAME = Object.freeze({ zoom: 20, width: 640, height: 340 });
const NAME = /^([a-z0-9_]{1,40})\/(-?\d{2}\.\d{5}),(-?\d{2}\.\d{5})$/;
const EARTH_AROUND_M = 2 * Math.PI * 6378137;
const s3 = new S3Client({ region: config.s3.region, credentials: { accessKeyId: config.s3.accessKeyId, secretAccessKey: config.s3.secretAccessKey } });

const isPhotoName = (value) => typeof value === 'string' && NAME.test(value);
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
  await s3.send(new PutObjectCommand({ Bucket: config.s3.bucket, Key: keyOf(name), Body: buffer, ContentType: 'image/jpeg' }));
}

module.exports = { FRAME, NAME, isPhotoName, photoName, keyOf, countyFrameUrl, saveStationPhoto };
