// NOAA's own radar files. The file is built here in NOAA's exact layout (checked by hand against real ones); no network.
const zlib = require('zlib');

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const logger = require('../services/logger');
const { noaaRainInches, _test } = require('../services/mrms-noaa');

const WIDTH = 7000;
const HEIGHT = 3500;
const SARASOTA = { latitude: 27.4014, longitude: -82.5586, row: 2759, col: 4744 };
const NEXT_DOOR = { latitude: 27.4014, longitude: -82.5486 };
const DAY = '2026-11-25';

const section = (number, length, write = () => {}) => {
  const buffer = Buffer.alloc(length);
  buffer.writeUInt32BE(length, 0);
  buffer[4] = number;
  write(buffer);
  return buffer;
};
const pngChunk = (type, body) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, body, Buffer.alloc(4)]);
};

function filterByte(filter, value, left, up, corner) {
  const guess = left + up - corner;
  const nearest = [left, up, corner].reduce((best, v) => (Math.abs(guess - v) < Math.abs(guess - best) ? v : best));
  return (value - [0, left, up, (left + up) >> 1, nearest][filter]) & 255;
}

// Every cell is 0 mm except rows 2750 to 2769, around Sarasota: a ramp, with each PNG filter in turn. A plain row under
// another plain one is all zero bytes under filter 2 ("same as above"), so only the rows that differ are worked out.
const RAMP_FROM = 2750;
const RAMP_TO = 2770;
function packedRow(y, cells) {
  const ramp = y >= RAMP_FROM && y < RAMP_TO;
  const row = Buffer.alloc(WIDTH * 2);
  for (let x = 0; x < WIDTH; x += 1) row.writeUInt16BE(cells[`${y}:${x}`] ?? (ramp ? 30 + ((x * 7 + y) % 900) : 30), x * 2);
  return row;
}

function noaaFile({ width = WIDTH, cells = {}, rows = HEIGHT } = {}) {
  const raw = Buffer.alloc((1 + WIDTH * 2) * rows);
  for (let y = 0; y < rows; y += 1) raw[y * (1 + WIDTH * 2)] = 2;
  let above = Buffer.alloc(WIDTH * 2);
  for (const y of [0, ...Array.from({ length: RAMP_TO - RAMP_FROM + 1 }, (_, i) => RAMP_FROM + i)]) {
    if (y === RAMP_FROM) above = packedRow(y - 1, cells);
    const plain = packedRow(y, cells);
    const at = y * (1 + WIDTH * 2);
    const filter = y >= RAMP_FROM && y < RAMP_TO ? y % 5 : 2;
    raw[at] = filter;
    for (let i = 0; i < plain.length; i += 1) {
      raw[at + 1 + i] = filterByte(filter, plain[i], i < 2 ? 0 : plain[i - 2], above[i], i < 2 ? 0 : above[i - 2]);
    }
    above = plain;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(WIDTH, 0);
  header.writeUInt32BE(HEIGHT, 4);
  header[8] = 16;
  const png = Buffer.concat([Buffer.alloc(8), pngChunk('IHDR', header), pngChunk('IDAT', zlib.deflateSync(raw, { level: 1 })), pngChunk('IEND', Buffer.alloc(0))]);
  const start = Buffer.alloc(16);
  start.write('GRIB', 0, 'latin1');
  return zlib.gzipSync(Buffer.concat([
    start,
    section(1, 21),
    section(3, 72, (b) => { b.writeUInt32BE(width, 30); b.writeUInt32BE(HEIGHT, 34); b.writeUInt32BE(54995000, 46); b.writeUInt32BE(230005000, 50); }),
    // Millimeters = (packed - 30) / 10, as NOAA writes it.
    section(5, 21, (b) => { b.writeUInt16BE(41, 9); b.writeFloatBE(-30, 11); b.writeUInt16BE(1, 17); b[19] = 16; }),
    section(6, 6, (b) => { b[5] = 255; }),
    section(7, 5 + png.length, (b) => png.copy(b, 5)),
    Buffer.from('7777', 'latin1'),
  ]), { level: 1 });
}

const answer = (file) => ({ ok: true, status: 200, arrayBuffer: async () => file.buffer.slice(file.byteOffset, file.byteOffset + file.length) });

const realFetch = global.fetch;
beforeEach(() => { _test.clearDays(); jest.clearAllMocks(); });
afterEach(() => { global.fetch = realFetch; jest.useRealTimers(); });

test('one download gives each home the rain at its own cell, through every PNG filter', async () => {
  global.fetch = jest.fn(async () => answer(noaaFile()));
  const homes = Array.from({ length: 10 }, (_, i) => ({ row: 2755 + i, col: 4744 + i, latitude: 27.445 - i / 100, longitude: -82.555 + i / 100 }));
  const read = await Promise.all(homes.map((home) => noaaRainInches({ ...home, day: DAY })));
  expect(read.map((n) => Math.round(n * 254))).toEqual(homes.map(({ row, col }) => (col * 7 + row) % 900));
  expect(global.fetch).toHaveBeenCalledTimes(1);
});

test('missing data and no coverage are unread; a measured 0 is a dry day', async () => {
  const cells = { [`${SARASOTA.row}:${SARASOTA.col}`]: 20, [`${SARASOTA.row}:${SARASOTA.col + 1}`]: 30 };
  global.fetch = jest.fn(async () => answer(noaaFile({ cells })));
  expect(await noaaRainInches({ ...SARASOTA, day: DAY })).toBeNull();
  expect(await noaaRainInches({ ...NEXT_DOOR, day: DAY })).toBe(0);
});

test('a day that is not over, or a place outside the kept area, asks nothing', async () => {
  jest.useFakeTimers({ now: new Date('2026-11-26T04:30:00Z') }); // 11:30 PM ET on the 25th
  global.fetch = jest.fn();
  expect(await noaaRainInches({ ...SARASOTA, day: DAY })).toBeNull();
  expect(await noaaRainInches({ latitude: 25.76, longitude: -80.19, day: '2026-11-24' })).toBeNull();
  expect(global.fetch).not.toHaveBeenCalled();
});

test('the file is the one that ends at ET midnight, summer and winter', () => {
  expect(_test.fileUrl('2026-11-25')).toMatch(/\/20261126\/MRMS_MultiSensor_QPE_24H_Pass2_00\.00_20261126-050000\.grib2\.gz$/);
  expect(_test.fileUrl('2026-07-31')).toMatch(/\/20260801\/MRMS_MultiSensor_QPE_24H_Pass2_00\.00_20260801-040000\.grib2\.gz$/);
});

test('a failed day is held for a minute, then asked again', async () => {
  jest.useFakeTimers({ now: new Date('2026-11-27T12:00:00Z'), doNotFake: ['setImmediate', 'nextTick'] });
  global.fetch = jest.fn(async () => ({ ok: false, status: 404 }));
  expect(await noaaRainInches({ ...SARASOTA, day: DAY })).toBeNull();
  expect(await noaaRainInches({ ...NEXT_DOOR, day: DAY })).toBeNull();
  expect(global.fetch).toHaveBeenCalledTimes(1);
  expect(logger.warn).toHaveBeenCalledWith('[mrms-noaa] 2026-11-25 not read: HTTP 404');
  jest.setSystemTime(new Date('2026-11-27T12:01:00Z'));
  await noaaRainInches({ ...SARASOTA, day: DAY });
  expect(global.fetch).toHaveBeenCalledTimes(2);
});

test('a stalled download is asked once more; two in a row leave the day unread', async () => {
  const stalled = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  global.fetch = jest.fn().mockRejectedValueOnce(stalled).mockResolvedValue(answer(noaaFile()));
  expect(await noaaRainInches({ ...SARASOTA, day: DAY })).toBeGreaterThan(0);
  expect(global.fetch).toHaveBeenCalledTimes(2);
  _test.clearDays();
  global.fetch = jest.fn().mockRejectedValue(stalled);
  expect(await noaaRainInches({ ...SARASOTA, day: DAY })).toBeNull();
  expect(global.fetch).toHaveBeenCalledTimes(2);
});

test.each([
  ['another grid', () => noaaFile({ width: 6999 }), /unexpected GRIB layout/],
  ['a picture cut short', () => noaaFile({ rows: 2800 }), /cut short/],
  ['a page that is not the file', () => zlib.gzipSync('<html>busy</html>'), /not a GRIB file/],
  ['half a download', () => noaaFile().subarray(0, 5000), /./],
])('%s is unread, never dry', async (_name, file, reason) => {
  global.fetch = jest.fn(async () => answer(file()));
  expect(await noaaRainInches({ ...SARASOTA, day: DAY })).toBeNull();
  expect(logger.warn.mock.calls[0][0]).toMatch(reason);
});
