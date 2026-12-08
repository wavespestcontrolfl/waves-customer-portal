// Zero-dependency JPEG APP1 EXIF reader (reads first 64 KB only).
// Extracts real shutter timestamp and camera exposure metadata before browser
// <canvas> resizing strips EXIF headers. Fail-closed: returns null on any
// non-JPEG, missing EXIF, or truncated/corrupt input.

const EXIF_HEADER_SLICE_BYTES = 65536;
const EXIF_DATE_RE = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;
const OFFSET_RE = /^([+-]\d{2}:\d{2})$/;

function readAscii(view, start, length) {
  if (start < 0 || length <= 0 || start + length > view.byteLength) return '';
  let out = '';
  for (let i = 0; i < length; i++) {
    const code = view.getUint8(start + i);
    if (code === 0) break;
    if (code >= 32 && code <= 126) out += String.fromCharCode(code);
  }
  return out.trim();
}

function readRational(view, offset, littleEndian, signed = false) {
  if (offset < 0 || offset + 8 > view.byteLength) return null;
  const num = signed ? view.getInt32(offset, littleEndian) : view.getUint32(offset, littleEndian);
  const den = signed ? view.getInt32(offset + 4, littleEndian) : view.getUint32(offset + 4, littleEndian);
  if (!den) return null;
  const value = num / den;
  return Number.isFinite(value) ? value : null;
}

function findExifTiffStart(view) {
  if (view.byteLength < 14 || view.getUint16(0, false) !== 0xffd8) return null;
  let offset = 2;
  while (offset + 4 <= view.byteLength) {
    if (view.getUint8(offset) !== 0xff) break;
    const marker = view.getUint8(offset + 1);
    if (marker === 0xda || marker === 0xd9) break; // SOS / EOI
    const segLen = view.getUint16(offset + 2, false);
    if (segLen < 2 || offset + 2 + segLen > view.byteLength) break;
    if (marker === 0xe1 && segLen >= 16 && readAscii(view, offset + 4, 4) === 'Exif'
      && view.getUint16(offset + 8, false) === 0x0000) {
      return offset + 10;
    }
    offset += 2 + segLen;
  }
  return null;
}

function readIfdTags(view, tiffStart, ifdOffset, littleEndian) {
  const dirStart = tiffStart + ifdOffset;
  if (ifdOffset < 0 || dirStart + 2 > view.byteLength) return {};
  const count = view.getUint16(dirStart, littleEndian);
  const tags = {};
  for (let i = 0; i < count; i++) {
    const entry = dirStart + 2 + i * 12;
    if (entry + 12 > view.byteLength) break;
    const tag = view.getUint16(entry, littleEndian);
    const type = view.getUint16(entry + 2, littleEndian);
    const num = view.getUint32(entry + 4, littleEndian);
    const valueField = entry + 8;
    const valueOffset = tiffStart + view.getUint32(valueField, littleEndian);

    if (type === 2 && num > 0 && num <= 128) {
      tags[tag] = readAscii(view, num <= 4 ? valueField : valueOffset, num);
    } else if (type === 3 && num >= 1) {
      tags[tag] = view.getUint16(valueField, littleEndian);
    } else if (type === 4 && num === 1) {
      tags[tag] = view.getUint32(valueField, littleEndian);
    } else if (type === 5 && num >= 1) {
      tags[tag] = readRational(view, valueOffset, littleEndian, false);
    } else if (type === 10 && num >= 1) {
      tags[tag] = readRational(view, valueOffset, littleEndian, true);
    }
  }
  return tags;
}

function parseExifTimestamp(rawDate, rawOffset) {
  if (typeof rawDate !== 'string') return null;
  const m = EXIF_DATE_RE.exec(rawDate.trim());
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m;
  const yi = Number(y), moi = Number(mo), di = Number(d), hi = Number(h), mii = Number(mi), si = Number(s);
  if (moi < 1 || moi > 12 || di < 1 || di > 31 || hi > 23 || mii > 59 || si > 59) return null;
  const check = new Date(Date.UTC(yi, moi - 1, di));
  if (check.getUTCFullYear() !== yi || check.getUTCMonth() !== moi - 1 || check.getUTCDate() !== di) return null;

  const offsetMatch = typeof rawOffset === 'string' ? OFFSET_RE.exec(rawOffset.trim()) : null;
  if (!offsetMatch) return `${y}-${mo}-${d}T${h}:${mi}:${s}`;
  const date = new Date(`${y}-${mo}-${d}T${h}:${mi}:${s}${offsetMatch[1]}`);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function toDataView(buffer) {
  if (!buffer) return null;
  if (buffer instanceof DataView) return buffer;
  if (ArrayBuffer.isView(buffer)) return new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  return new DataView(buffer);
}

function extractExifFields(ifd0, exif) {
  const out = {};
  const takenAt = parseExifTimestamp(exif[0x9003] || ifd0[0x0132], exif[0x9011]);
  if (takenAt) out.takenAt = takenAt;
  const numericTags = [
    [exif[0x829a], 'exposureTime', 6],
    [exif[0x829d], 'fNumber', 2],
    [exif[0x8827], 'iso', 0],
    [exif[0x9204], 'exposureBias', 2],
    [exif[0x920a], 'focalLength', 2],
    [exif[0xa404], 'digitalZoom', 2],
    [exif[0xa405], 'focalLength35mm', 0],
    [ifd0[0x0112], 'orientation', 0],
  ];
  for (const [val, key, decimals] of numericTags) {
    if (typeof val === 'number') out[key] = decimals === 0 ? Math.round(val) : +val.toFixed(decimals);
  }
  if (ifd0[0x010f]) out.make = ifd0[0x010f].slice(0, 64);
  if (ifd0[0x0110]) out.model = ifd0[0x0110].slice(0, 64);
  return Object.keys(out).length ? { ...out, source: 'jpeg_exif' } : null;
}

export function parseJpegExifBuffer(buffer) {
  try {
    const view = toDataView(buffer);
    if (!view) return null;
    const tiffStart = findExifTiffStart(view);
    if (tiffStart == null || tiffStart + 8 > view.byteLength) return null;

    const order = view.getUint16(tiffStart, false);
    if (order !== 0x4949 && order !== 0x4d4d) return null;
    const littleEndian = order === 0x4949;
    if (view.getUint16(tiffStart + 2, littleEndian) !== 0x002a) return null;

    const ifd0Offset = view.getUint32(tiffStart + 4, littleEndian);
    const ifd0 = readIfdTags(view, tiffStart, ifd0Offset, littleEndian);
    const exif = typeof ifd0[0x8769] === 'number'
      ? readIfdTags(view, tiffStart, ifd0[0x8769], littleEndian)
      : {};
    return extractExifFields(ifd0, exif);
  } catch {
    return null;
  }
}

export function isCurbZoomSuspected(exif) {
  if (!exif || typeof exif !== 'object') return false;
  const zoom = Number(exif.digitalZoom);
  const eq35 = Number(exif.focalLength35mm);
  return (Number.isFinite(zoom) && zoom > 1.5) || (Number.isFinite(eq35) && eq35 >= 48);
}

export async function extractPhotoExif(file) {
  try {
    if (!file || typeof file.slice !== 'function') return null;
    const head = file.slice(0, EXIF_HEADER_SLICE_BYTES);
    if (typeof head.arrayBuffer !== 'function') return null;
    const buffer = await head.arrayBuffer();
    return parseJpegExifBuffer(buffer);
  } catch {
    return null;
  }
}
