'use strict';

const { PassThrough } = require('stream');
const zlib = require('zlib');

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

function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(String(entry.name), 'utf8');
    const raw = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(String(entry.content ?? ''), 'utf8');
    const compressed = zlib.deflateRawSync(raw, { level: 9 });
    const crc = zlib.crc32(raw) >>> 0;
    const local = localHeader(nameBuf, crc, compressed.length, raw.length);

    localParts.push(local, compressed);
    centralParts.push(centralHeader(nameBuf, crc, compressed.length, raw.length, offset));
    offset += local.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  return Buffer.concat([...localParts, centralDir, endOfCentralDir(entries.length, centralDir.length, offset)]);
}

/** Test-only CommonJS stand-in for ESM archiver's ZipArchive in Jest 30 CJS mode. */
class ZipArchive extends PassThrough {
  constructor(_opts) {
    super();
    this._entries = [];
  }

  append(content, { name }) {
    this._entries.push({ name: String(name), content });
  }

  finalize() {
    return new Promise((resolve, reject) => {
      this.once('error', reject);
      this.once('finish', resolve);
      try {
        this.end(buildZipBuffer(this._entries));
      } catch (err) {
        reject(err);
      }
    });
  }
}

module.exports = { ZipArchive };
