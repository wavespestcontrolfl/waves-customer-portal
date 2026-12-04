import { describe, expect, it } from 'vitest';
import { extractPhotoExif, parseJpegExifBuffer } from './photo-exif';

// Build a minimal valid JPEG APP1 EXIF buffer (supports both II little-endian and MM big-endian)
function buildTestExifJpeg({ littleEndian = true, dateStr = '2026:10:24 16:11:05', offsetStr = '-04:00' } = {}) {
  const buf = new ArrayBuffer(512);
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);

  const writeAscii = (off, str) => {
    for (let i = 0; i < str.length; i++) bytes[off + i] = str.charCodeAt(i);
    bytes[off + str.length] = 0;
  };

  // SOI + APP1
  view.setUint16(0, 0xffd8, false);
  view.setUint16(2, 0xffe1, false);
  view.setUint16(4, 480, false);
  writeAscii(6, 'Exif');
  view.setUint16(10, 0x0000, false);

  const tiff = 12;
  view.setUint16(tiff, littleEndian ? 0x4949 : 0x4d4d, false);
  view.setUint16(tiff + 2, 0x002a, littleEndian);
  view.setUint32(tiff + 4, 8, littleEndian); // IFD0 at tiff + 8

  // IFD0: 3 entries (Make, Orientation, ExifIFDPointer)
  const ifd0 = tiff + 8;
  view.setUint16(ifd0, 3, littleEndian);

  let dataCursor = 160; // offset relative to tiff
  const putEntry = (base, idx, tag, type, count, valOrOff) => {
    const e = base + 2 + idx * 12;
    view.setUint16(e, tag, littleEndian);
    view.setUint16(e + 2, type, littleEndian);
    view.setUint32(e + 4, count, littleEndian);
    if (type === 3 && count === 1) view.setUint16(e + 8, valOrOff, littleEndian);
    else view.setUint32(e + 8, valOrOff, littleEndian);
  };

  const makeOff = dataCursor;
  writeAscii(tiff + makeOff, 'Apple');
  dataCursor += 8;
  putEntry(ifd0, 0, 0x010f, 2, 6, makeOff);
  putEntry(ifd0, 1, 0x0112, 3, 1, 1);

  const exifIfdRel = 64;
  putEntry(ifd0, 2, 0x8769, 4, 1, exifIfdRel);

  // Exif SubIFD: 6 entries (DateTimeOriginal, OffsetTimeOriginal, ExposureTime, FNumber, ISO, ExposureBias)
  const exifIfd = tiff + exifIfdRel;
  view.setUint16(exifIfd, 6, littleEndian);

  const dtOff = dataCursor;
  writeAscii(tiff + dtOff, dateStr);
  dataCursor += 24;
  putEntry(exifIfd, 0, 0x9003, 2, dateStr.length + 1, dtOff);

  const tzOff = dataCursor;
  writeAscii(tiff + tzOff, offsetStr);
  dataCursor += 12;
  putEntry(exifIfd, 1, 0x9011, 2, offsetStr.length + 1, tzOff);

  const expOff = dataCursor;
  view.setUint32(tiff + expOff, 1, littleEndian);
  view.setUint32(tiff + expOff + 4, 250, littleEndian); // 1/250 s = 0.004
  dataCursor += 8;
  putEntry(exifIfd, 2, 0x829a, 5, 1, expOff);

  const fnOff = dataCursor;
  view.setUint32(tiff + fnOff, 178, littleEndian);
  view.setUint32(tiff + fnOff + 4, 100, littleEndian); // f/1.78
  dataCursor += 8;
  putEntry(exifIfd, 3, 0x829d, 5, 1, fnOff);

  putEntry(exifIfd, 4, 0x8827, 3, 1, 64);

  const biasOff = dataCursor;
  view.setInt32(tiff + biasOff, -1, littleEndian);
  view.setInt32(tiff + biasOff + 4, 3, littleEndian); // -0.33 EV
  dataCursor += 8;
  putEntry(exifIfd, 5, 0x9204, 10, 1, biasOff);

  return buf;
}

describe('photo-exif parser', () => {
  it('parses little-endian (II) JPEG EXIF shutter time and exposure tags', () => {
    const parsed = parseJpegExifBuffer(buildTestExifJpeg({ littleEndian: true }));
    expect(parsed).toEqual({
      takenAt: '2026-10-24T20:11:05.000Z',
      exposureTime: 0.004,
      fNumber: 1.78,
      iso: 64,
      exposureBias: -0.33,
      orientation: 1,
      make: 'Apple',
      source: 'jpeg_exif',
    });
  });

  it('parses big-endian (MM) JPEG EXIF headers identically', () => {
    const parsed = parseJpegExifBuffer(buildTestExifJpeg({ littleEndian: false }));
    expect(parsed?.takenAt).toBe('2026-10-24T20:11:05.000Z');
    expect(parsed?.iso).toBe(64);
    expect(parsed?.fNumber).toBe(1.78);
    expect(parsed?.exposureBias).toBe(-0.33);
  });

  it('fails closed (returns null) on non-JPEG, empty, or truncated files', async () => {
    expect(parseJpegExifBuffer(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBeNull();
    expect(parseJpegExifBuffer(new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x04]))).toBeNull();
    expect(parseJpegExifBuffer(null)).toBeNull();
    const tinyFile = new File(['plain text'], 'a.jpg', { type: 'image/jpeg' });
    expect(await extractPhotoExif(tinyFile)).toBeNull();
  });

  it('rejects impossible calendar dates like Feb 30 and preserves naive timestamps when offset is absent', () => {
    const bad = parseJpegExifBuffer(buildTestExifJpeg({ dateStr: '2026:02:30 12:00:00', offsetStr: '-05:00' }));
    expect(bad?.takenAt).toBeUndefined();
    const naive = parseJpegExifBuffer(buildTestExifJpeg({ dateStr: '2026:10:24 16:11:05', offsetStr: '' }));
    expect(naive?.takenAt).toBe('2026-10-24T16:11:05');
  });

  it('reads EXIF directly from a File slice', async () => {
    const file = new File([buildTestExifJpeg()], 'IMG_1001.JPG', { type: 'image/jpeg' });
    const parsed = await extractPhotoExif(file);
    expect(parsed?.takenAt).toBe('2026-10-24T20:11:05.000Z');
    expect(parsed?.source).toBe('jpeg_exif');
  });
});
