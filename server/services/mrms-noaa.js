/**
 * A closed day's radar rain read from NOAA's own MRMS files (owner 2026-12-31): MultiSensor QPE, 24 hours, Pass 2, the
 * gauge-corrected product the IEM relay in mrms-qpe.js passes along. The relay left 34 of 75 lookups unanswered in 34
 * hours (2026-12-30/31), so mrms-qpe.js asks here first and asks the relay only for the days this cannot answer.
 *
 * Source: NOAA's public bucket (noaa-mrms-pds), free, no key. One file is about 4 MB and holds the whole country for the
 * 24 hours that end at the hour in its name, so the file named for ET midnight is one ET day for every property. It is
 * posted about an hour after midnight. Until then the bucket answers 404 and the day is unread here.
 * On the two clock-change days the file still holds 24 hours, one more or one fewer than the ET day.
 *
 * Checked 2026-12-31 on a wet day: 2026-11-25 reads 0.58 in at the Sarasota airport (0.55 in work-hour-rain.js).
 *
 * The file is GRIB2 with its grid packed as a PNG (data template 41): 7000 x 3500 cells of 0.01 degree, row 0 at 55N,
 * column 0 at 130W, in millimeters; a negative cell is missing data or no radar coverage. Only the cells around the
 * service area are kept (about 200 KB a day). Any other layout is refused, never guessed at.
 */
const zlib = require('zlib');
const { promisify } = require('util');
const { Readable } = require('stream');
const logger = require('./logger');
const { fetchFailureReason } = require('../utils/fetch-failure');
const { addETDaysAtWallClock, etDateString, parseETDateTime } = require('../utils/datetime-et');

const gunzip = promisify(zlib.gunzip);

const PRODUCT = 'MultiSensor_QPE_24H_Pass2_00.00';
const BUCKET = `https://noaa-mrms-pds.s3.amazonaws.com/CONUS/${PRODUCT}`;
// A download takes about half a second (84 timed on 2026-12-31), and about 1 in 100 stalls, so a stalled or dropped one is
// asked once more. A refusal is an answer: 404 means the file is not posted.
const FETCH_MS = 4000;
const TRIES = 2;
// A failed day is not asked again for this long, so a sweep of many homes does not wait on it once per home.
const FAILED_HOLD_MS = 60 * 1000;
const KEEP_DAYS = 40;
const MM_PER_INCH = 25.4;

const WIDTH = 7000;
const HEIGHT = 3500;
// Kept cells: 26.0N to 28.5N, 83W to 81W.
const ROW_FROM = 2650;
const ROW_TO = 2900;
const COL_FROM = 4700;
const COL_TO = 4900;
const KEPT_COLS = COL_TO - COL_FROM;

// ET day -> { at, failed, grid: Promise<Float32Array of mm, or null> }
const days = new Map();

function fileUrl(day) {
  const end = addETDaysAtWallClock(parseETDateTime(`${day}T00:00`), 1);
  const stamp = end.toISOString().replace(/[-:]/g, '');
  return `${BUCKET}/${stamp.slice(0, 8)}/MRMS_${PRODUCT}_${stamp.slice(0, 8)}-${stamp.slice(9, 15)}.grib2.gz`;
}

function gribSections(file) {
  if (file.toString('latin1', 0, 4) !== 'GRIB') throw new Error('not a GRIB file');
  const sections = {};
  let at = 16;
  while (file.toString('latin1', at, at + 4) !== '7777') {
    const length = file.readUInt32BE(at);
    if (length < 5 || at + length > file.length) throw new Error('GRIB file is cut short');
    sections[file[at + 4]] = file.subarray(at, at + length);
    at += length;
  }
  return sections;
}

// GRIB2 writes a negative number as a sign bit and a size.
function signed16(buffer, at) {
  const value = buffer.readUInt16BE(at);
  return value & 0x8000 ? -(value & 0x7fff) : value;
}

function readLayout({ 3: grid, 5: packing, 6: bitmap }) {
  const layout = [grid.readUInt32BE(30), grid.readUInt32BE(34), grid.readUInt32BE(46), grid.readUInt32BE(50), grid[71],
    packing.readUInt16BE(9), bitmap[5]];
  const expected = [WIDTH, HEIGHT, 54995000, 230005000, 0, 41, 255];
  if (layout.some((value, i) => value !== expected[i])) throw new Error(`unexpected GRIB layout ${layout.join(',')}`);
  const reference = packing.readFloatBE(11);
  const binary = 2 ** signed16(packing, 15);
  const decimal = 10 ** signed16(packing, 17);
  return (packed) => (reference + packed * binary) / decimal;
}

function pngParts(png) {
  const parts = { data: [] };
  for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at)) {
    const type = png.toString('latin1', at + 4, at + 8);
    const body = png.subarray(at + 8, at + 8 + png.readUInt32BE(at));
    if (type === 'IHDR') parts.header = body;
    if (type === 'IDAT') parts.data.push(body);
  }
  const { header } = parts;
  // Gray, 8 or 16 bits a cell, not interlaced.
  if (header.readUInt32BE(0) !== WIDTH || header.readUInt32BE(4) !== HEIGHT || ![8, 16].includes(header[8]) || header[9] || header[12]) {
    throw new Error('unexpected PNG layout');
  }
  return { data: parts.data, cellBytes: header[8] / 8 };
}

function paeth(left, up, corner) {
  const guess = left + up - corner;
  const byLeft = Math.abs(guess - left);
  const byUp = Math.abs(guess - up);
  const byCorner = Math.abs(guess - corner);
  if (byLeft <= byUp && byLeft <= byCorner) return left;
  return byUp <= byCorner ? up : corner;
}

// One loop per PNG filter: 14,000 bytes a row, 2,900 rows a file, so a call per byte is too slow. The first cell has
// nothing to its left, which every filter reads as 0.
const PNG_FILTERS = [
  () => {},
  (row, above, step, width) => { for (let i = step; i < width; i += 1) row[i] += row[i - step]; },
  (row, above, step, width) => { for (let i = 0; i < width; i += 1) row[i] += above[i]; },
  (row, above, step, width) => {
    for (let i = 0; i < step; i += 1) row[i] += above[i] >> 1;
    for (let i = step; i < width; i += 1) row[i] += (row[i - step] + above[i]) >> 1;
  },
  (row, above, step, width) => {
    for (let i = 0; i < step; i += 1) row[i] += above[i];
    for (let i = step; i < width; i += 1) row[i] += paeth(row[i - step], above[i], above[i - step]);
  },
];

/** Undo a PNG row's filter in place. A cell depends only on those left of it and above, so columns past `width` are left. */
function unfilterRow(row, above, filter, cellBytes, width) {
  if (!PNG_FILTERS[filter]) throw new Error(`unknown PNG filter ${filter}`);
  PNG_FILTERS[filter](row, above, cellBytes, width);
}

/** The rows of the PNG in order, unfiltered as far as the kept columns. Reads as it inflates, so the server never holds 49 MB. */
async function* pngRows({ data, cellBytes }) {
  const line = Buffer.alloc(1 + WIDTH * cellBytes);
  let above = Buffer.alloc(WIDTH * cellBytes);
  let filled = 0;
  for await (const chunk of Readable.from(data).pipe(zlib.createInflate({ chunkSize: 256 * 1024 }))) {
    let used = 0;
    while (used < chunk.length) {
      const copied = chunk.copy(line, filled, used);
      used += copied;
      filled += copied;
      if (filled < line.length) break;
      const row = Buffer.from(line.subarray(1));
      unfilterRow(row, above, line[0], cellBytes, COL_TO * cellBytes);
      yield row;
      above = row;
      filled = 0;
    }
  }
}

async function readGrid(gz) {
  const sections = gribSections(await gunzip(gz));
  const millimeters = readLayout(sections);
  const png = pngParts(sections[7].subarray(5));
  const kept = new Float32Array((ROW_TO - ROW_FROM) * KEPT_COLS);
  let y = 0;
  for await (const row of pngRows(png)) {
    if (y >= ROW_FROM) {
      for (let x = COL_FROM; x < COL_TO; x += 1) {
        kept[(y - ROW_FROM) * KEPT_COLS + x - COL_FROM] = millimeters(row.readUIntBE(x * png.cellBytes, png.cellBytes));
      }
    }
    y += 1;
    if (y === ROW_TO) return kept;
  }
  throw new Error('PNG is cut short');
}

async function download(url, triesLeft = TRIES) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_MS) });
    return response.ok ? Buffer.from(await response.arrayBuffer()) : response.status;
  } catch (err) {
    if (triesLeft <= 1) throw err;
    return download(url, triesLeft - 1);
  }
}

async function loadDay(day, entry) {
  const startedAt = Date.now();
  try {
    const file = await download(fileUrl(day));
    if (!Buffer.isBuffer(file)) throw new Error(`HTTP ${file}`);
    const grid = await readGrid(file);
    logger.info(`[mrms-noaa] ${day} read in ${Date.now() - startedAt} ms`);
    return grid;
  } catch (err) {
    entry.failed = true;
    entry.at = Date.now();
    logger.warn(`[mrms-noaa] ${day} not read: ${fetchFailureReason(err)}`);
    return null;
  }
}

// One download per day, shared by every property that asks.
function gridFor(day) {
  const known = days.get(day);
  if (known && !(known.failed && Date.now() - known.at >= FAILED_HOLD_MS)) return known.grid;
  const entry = { at: Date.now(), failed: false };
  entry.grid = loadDay(day, entry);
  days.delete(day);
  days.set(day, entry);
  if (days.size > KEEP_DAYS) days.delete(days.keys().next().value);
  return entry.grid;
}

/**
 * Inches of rain on one ET day at a coordinate. null = no reading, never dry: the day is not over, the file is not
 * posted or could not be read, the radar has no value there, or the coordinate is outside the kept area.
 */
async function noaaRainInches({ latitude, longitude, day }) {
  if (!(day < etDateString(new Date()))) return null;
  // Ten-thousandths of a degree, so a float quotient cannot land in the next cell.
  const row = Math.floor((550000 - Math.round(latitude * 10000)) / 100);
  const col = Math.floor((Math.round(longitude * 10000) + 1300000) / 100);
  if (row < ROW_FROM || row >= ROW_TO || col < COL_FROM || col >= COL_TO) return null;
  const grid = await gridFor(day);
  const mm = grid ? grid[(row - ROW_FROM) * KEPT_COLS + col - COL_FROM] : -1;
  return mm >= 0 ? mm / MM_PER_INCH : null;
}

module.exports = { noaaRainInches, _test: { fileUrl, clearDays: () => days.clear() } };
