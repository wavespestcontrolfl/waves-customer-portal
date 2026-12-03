'use strict';

const util = require('util');
const zlib = require('zlib');

const deflateRawAsync = util.promisify(zlib.deflateRaw);

const LOCAL_FILE_SIG = 0x04034b50;
const CENTRAL_DIR_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const VERSION_NEEDED = 20;
const UTF8_FLAG = 0x0800;
const METHOD_DEFLATE = 8;
const DOS_DATE_1980_01_01 = 0x0021;

function localHeader(nameBuf, crc, compressedSize, uncompressedSize) {
  const buf = Buffer.alloc(30 + nameBuf.length);
  buf.writeUInt32LE(LOCAL_FILE_SIG, 0);
  buf.writeUInt16LE(VERSION_NEEDED, 4);
  buf.writeUInt16LE(UTF8_FLAG, 6);
  buf.writeUInt16LE(METHOD_DEFLATE, 8);
  buf.writeUInt16LE(0, 10);
  buf.writeUInt16LE(DOS_DATE_1980_01_01, 12);
  buf.writeUInt32LE(crc, 14);
  buf.writeUInt32LE(compressedSize, 18);
  buf.writeUInt32LE(uncompressedSize, 22);
  buf.writeUInt16LE(nameBuf.length, 26);
  buf.writeUInt16LE(0, 28);
  nameBuf.copy(buf, 30);
  return buf;
}

function centralHeader(nameBuf, crc, compressedSize, uncompressedSize, offset) {
  const buf = Buffer.alloc(46 + nameBuf.length);
  buf.writeUInt32LE(CENTRAL_DIR_SIG, 0);
  buf.writeUInt16LE(VERSION_NEEDED, 4);
  buf.writeUInt16LE(VERSION_NEEDED, 6);
  buf.writeUInt16LE(UTF8_FLAG, 8);
  buf.writeUInt16LE(METHOD_DEFLATE, 10);
  buf.writeUInt16LE(0, 12);
  buf.writeUInt16LE(DOS_DATE_1980_01_01, 14);
  buf.writeUInt32LE(crc, 16);
  buf.writeUInt32LE(compressedSize, 20);
  buf.writeUInt32LE(uncompressedSize, 24);
  buf.writeUInt16LE(nameBuf.length, 28);
  buf.writeUInt16LE(0, 30);
  buf.writeUInt16LE(0, 32);
  buf.writeUInt16LE(0, 34);
  buf.writeUInt16LE(0, 36);
  buf.writeUInt32LE(0, 38);
  buf.writeUInt32LE(offset, 42);
  nameBuf.copy(buf, 46);
  return buf;
}

function endOfCentralDir(entryCount, centralSize, centralOffset) {
  const buf = Buffer.alloc(22);
  buf.writeUInt32LE(EOCD_SIG, 0);
  buf.writeUInt16LE(0, 4);
  buf.writeUInt16LE(0, 6);
  buf.writeUInt16LE(entryCount, 8);
  buf.writeUInt16LE(entryCount, 10);
  buf.writeUInt32LE(centralSize, 12);
  buf.writeUInt32LE(centralOffset, 16);
  buf.writeUInt16LE(0, 20);
  return buf;
}

function writeChunk(writable, chunk) {
  if (writable.destroyed || writable.writableEnded) {
    return Promise.reject(new Error('ZIP stream closed before write'));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    function cleanup() {
      writable.off('drain', onDrain);
      writable.off('error', onError);
      writable.off('close', onClose);
    }
    function onDrain() {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    }
    function onError(err) {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    }
    function onClose() {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('ZIP stream closed during write'));
    }
    writable.on('error', onError);
    writable.on('close', onClose);
    const ok = writable.write(chunk);
    if (ok && !settled) {
      settled = true;
      cleanup();
      resolve();
    } else if (!ok && !settled) {
      writable.once('drain', onDrain);
    }
  });
}

function endStream(writable, tail) {
  if (writable.writableFinished) return Promise.resolve();
  return new Promise((resolve, reject) => {
    function cleanup() {
      writable.off('finish', onFinish);
      writable.off('error', onError);
      writable.off('close', onClose);
    }
    function onFinish() {
      cleanup();
      resolve();
    }
    function onError(err) {
      cleanup();
      reject(err);
    }
    function onClose() {
      cleanup();
      reject(new Error('ZIP stream closed before finish'));
    }
    writable.once('finish', onFinish);
    writable.once('error', onError);
    writable.once('close', onClose);
    writable.end(tail);
  });
}

/** Stream a PKZIP 2.0 archive asynchronously with libuv DEFLATE level 9. */
async function writeZipStream(entries, writable) {
  const centralParts = [];
  let offset = 0;
  let centralSize = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(String(entry.name), 'utf8');
    const raw = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(String(entry.content ?? ''), 'utf8');
    const crc = zlib.crc32(raw) >>> 0;
    const compressed = await deflateRawAsync(raw, { level: 9 });
    const local = localHeader(nameBuf, crc, compressed.length, raw.length);
    const central = centralHeader(nameBuf, crc, compressed.length, raw.length, offset);

    await writeChunk(writable, local);
    await writeChunk(writable, compressed);
    centralParts.push(central);
    offset += local.length + compressed.length;
    centralSize += central.length;
  }

  for (const part of centralParts) {
    await writeChunk(writable, part);
  }
  await endStream(writable, endOfCentralDir(entries.length, centralSize, offset));
}

module.exports = { writeZipStream };
