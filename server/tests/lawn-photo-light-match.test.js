'use strict';

const sharp = require('sharp');
const lightMatch = require('../services/lawn-photo-light-match');
const featureGates = require('../config/feature-gates');

async function makeSyntheticImage(width, height, pixelFn) {
  const buf = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixelFn(x, y, width, height);
      const i = (y * width + x) * 3;
      buf[i] = r;
      buf[i + 1] = g;
      buf[i + 2] = b;
    }
  }
  return sharp(buf, { raw: { width, height, channels: 3 } }).jpeg({ quality: 95 }).toBuffer();
}

describe('GATE_LAWN_PHOTO_LIGHT_MATCH', () => {
  const prev = process.env.GATE_LAWN_PHOTO_LIGHT_MATCH;
  afterEach(() => {
    if (prev === undefined) delete process.env.GATE_LAWN_PHOTO_LIGHT_MATCH;
    else process.env.GATE_LAWN_PHOTO_LIGHT_MATCH = prev;
  });

  test('ships dark and requires strict === "true"', () => {
    delete process.env.GATE_LAWN_PHOTO_LIGHT_MATCH;
    expect(featureGates.lawnPhotoLightMatchLive()).toBe(false);
    process.env.GATE_LAWN_PHOTO_LIGHT_MATCH = '1';
    expect(featureGates.lawnPhotoLightMatchLive()).toBe(false);
    process.env.GATE_LAWN_PHOTO_LIGHT_MATCH = 'true';
    expect(featureGates.lawnPhotoLightMatchLive()).toBe(true);
  });
});

describe('lawn-photo-light-match helpers', () => {
  test('classifies overview vs detail zones via canonical shot list', () => {
    expect(lightMatch.isOverviewLightMatchZone('front')).toBe(true);
    expect(lightMatch.isOverviewLightMatchZone('back')).toBe(true);
    expect(lightMatch.isOverviewLightMatchZone('side')).toBe(true);
    expect(lightMatch.isOverviewLightMatchZone(null)).toBe(true);
    expect(lightMatch.isOverviewLightMatchZone('close_up')).toBe(false);
    expect(lightMatch.isOverviewLightMatchZone('blade_crown')).toBe(false);
    expect(lightMatch.isOverviewLightMatchZone('trouble')).toBe(false);
  });

  test('detects image MIME strictly from magic bytes', () => {
    expect(lightMatch.detectImageMimeFromMagicBytes(Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 0, 0, 0, 0, 0, 0, 0]))).toEqual({ mime: 'image/jpeg', ext: 'jpg' });
    expect(lightMatch.detectImageMimeFromMagicBytes(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]))).toEqual({ mime: 'image/png', ext: 'png' });
    expect(lightMatch.detectImageMimeFromMagicBytes(Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'binary'))).toEqual({ mime: 'image/webp', ext: 'webp' });
    expect(lightMatch.detectImageMimeFromMagicBytes(Buffer.from('\x00\x00\x00\x18ftypheic', 'binary'))).toEqual({ mime: 'image/heic', ext: 'heic' });
    expect(lightMatch.detectImageMimeFromMagicBytes(Buffer.from('%PDF-1.7 hello world'))).toBeNull();
    expect(lightMatch.detectImageMimeFromMagicBytes(Buffer.from('short'))).toBeNull();
  });

  test('sanitizes EXIF fields and falls back cleanly on invalid dates', () => {
    const valid = lightMatch.sanitizeCaptureExif({
      takenAt: '2026-10-24T16:11:00.000Z',
      exposureTime: 0.004,
      fNumber: 1.78,
      iso: 64,
      exposureBias: -0.33,
      focalLength: 6.86,
      orientation: 1,
      make: 'Apple\u0000',
      model: 'iPhone 16 Pro',
      source: 'jpeg_exif',
    });
    expect(valid).toEqual({
      takenAt: '2026-10-24T16:11:00.000Z',
      exposureTime: 0.004,
      fNumber: 1.78,
      iso: 64,
      exposureBias: -0.33,
      focalLength: 6.86,
      orientation: 1,
      make: 'Apple',
      model: 'iPhone 16 Pro',
      source: 'jpeg_exif',
    });
    expect(lightMatch.resolveTakenAt(valid).toISOString()).toBe('2026-10-24T16:11:00.000Z');

    const garbage = lightMatch.sanitizeCaptureExif({ takenAt: '2099-01-01T00:00:00Z', iso: -5, fNumber: 999 });
    expect(garbage).toBeNull();
    const fallback = new Date('2026-12-03T12:00:00Z');
    expect(lightMatch.resolveTakenAt(garbage, fallback)).toBe(fallback);
  });
});

describe('Method A concrete-anchor light match', () => {
  test('neutralizes cool-shaded concrete while preserving turf structure', async () => {
    // Top 60% green turf, bottom 40% cool blue-shaded concrete sidewalk
    const buf = await makeSyntheticImage(240, 180, (_x, y, _w, h) => (
      y < h * 0.6 ? [65, 118, 52] : [132, 144, 168]
    ));

    const res = await lightMatch.applyMethodAToBuffer(buf);
    expect(res.applied).toBe(true);
    expect(res.buffer).toBeInstanceOf(Buffer);
    expect(res.meta.reason).toBe('clean_anchor');
    expect(res.meta.coveragePct).toBeGreaterThan(20);
    // Cool blue sidewalk needs higher R gain than B gain to warm back to daylight
    expect(res.meta.gains[0]).toBeGreaterThan(res.meta.gains[2]);
    const outMeta = await sharp(res.buffer).metadata();
    expect(outMeta.format).toBe('jpeg');
    expect(outMeta.width).toBe(240);
  });

  test('abstains cleanly on pure green turf with no dry concrete/wall anchor', async () => {
    const buf = await makeSyntheticImage(240, 180, () => [60, 130, 48]);
    const res = await lightMatch.applyMethodAToBuffer(buf);
    expect(res.applied).toBe(false);
    expect(res.buffer).toBeNull();
    expect(res.meta.reason).toBe('no_dry_anchor');
  });

  test('clamps exposure gain to 1.0 when wet/dark concrete guard fires', async () => {
    // Bright sunlit grass (L* > 55) beside wet dark concrete (L* ~ 46)
    const buf = await makeSyntheticImage(240, 180, (_x, y, _w, h) => (
      y < h * 0.6 ? [95, 155, 62] : [108, 108, 110]
    ));
    const res = await lightMatch.applyMethodAToBuffer(buf);
    expect(res.applied).toBe(true);
    expect(res.meta.wetGuard).toBe(true);
    expect(res.meta.reason).toBe('wet_concrete_clamped');
    expect(res.meta.expGain).toBe(1);
  });

  test('detects bimodal split sun/shadow concrete and selects coherent cluster', async () => {
    const buf = await makeSyntheticImage(240, 180, (x, y, w, h) => {
      if (y < h * 0.5) return [92, 150, 62]; // sunlit turf
      return x < w * 0.5 ? [112, 118, 126] : [214, 210, 200]; // shaded + sunlit concrete
    });
    const res = await lightMatch.applyMethodAToBuffer(buf);
    expect(res.applied).toBe(true);
    expect(res.meta.splitDetected).toBe(true);
    expect(res.meta.reason).toBe('split_light_mode_matched');
  });

  test('buildDisplayBuffer caps long edge at 2400px without enlarging smaller photos', async () => {
    const large = await sharp({ create: { width: 3200, height: 2400, channels: 3, background: { r: 90, g: 130, b: 60 } } })
      .jpeg({ quality: 80 }).toBuffer();
    const outLarge = await lightMatch.buildDisplayBuffer(large);
    expect(outLarge.sourceWidth).toBe(3200);
    expect(outLarge.displayWidth).toBe(2400);
    expect(outLarge.displayHeight).toBe(1800);

    const small = await sharp({ create: { width: 800, height: 600, channels: 3, background: { r: 90, g: 130, b: 60 } } })
      .jpeg({ quality: 80 }).toBuffer();
    const outSmall = await lightMatch.buildDisplayBuffer(small);
    expect(outSmall.displayWidth).toBe(800);
    expect(outSmall.displayHeight).toBe(600);
  });
});

describe('processUploadedOriginal write-once archiving', () => {
  test('archives original, builds 2400px display + Method A, and updates photo row', async () => {
    const buf = await makeSyntheticImage(240, 180, (_x, y, _w, h) => (
      y < h * 0.6 ? [65, 118, 52] : [132, 144, 168]
    ));
    const putPhotoBuffer = jest.fn(async (key) => key);
    const deletePhoto = jest.fn(async () => {});
    const updates = [];
    const db = jest.fn(() => {
      const chain = {
        where: jest.fn(() => chain),
        whereNull: jest.fn(() => chain),
        update: jest.fn((payload) => {
          updates.push(payload);
          return { returning: jest.fn(async () => [{ id: 'p-1' }]) };
        }),
      };
      return chain;
    });

    const outcome = await lightMatch.processUploadedOriginal({
      photoRow: { id: 'p-1', assessment_id: 'a-1', zone: 'front', original_s3_key: null },
      buffer: buf,
      detected: { mime: 'image/jpeg', ext: 'jpg' },
      photoService: { putPhotoBuffer, deletePhoto },
      db,
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.alreadyArchived).toBe(false);
    expect(outcome.displayDerived).toBe(true);
    expect(outcome.lightMatched).toBe(true);
    expect(putPhotoBuffer).toHaveBeenCalledTimes(3);
    expect(deletePhoto).not.toHaveBeenCalled();
    expect(updates[0].original_s3_key).toMatch(/^lawn-originals\/a-1\/p-1_/);
    expect(updates[1].display_s3_key).toBe('lawn-display/a-1/p-1.jpg');
    expect(updates[1].light_matched_s3_key).toBe('lawn-light-matched/a-1/p-1.jpg');
  });

  test('deletes orphan S3 object and returns alreadyArchived on concurrent race loss', async () => {
    const buf = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 0, 0, 0, 0, 0, 0, 0]);
    const putPhotoBuffer = jest.fn(async (key) => key);
    const deletePhoto = jest.fn(async () => {});
    const db = jest.fn(() => {
      const chain = {
        where: jest.fn(() => chain),
        whereNull: jest.fn(() => chain),
        update: jest.fn(() => ({ returning: jest.fn(async () => []) })),
      };
      return chain;
    });

    const outcome = await lightMatch.processUploadedOriginal({
      photoRow: { id: 'p-1', assessment_id: 'a-1', zone: 'front', original_s3_key: null },
      buffer: buf,
      detected: { mime: 'image/jpeg', ext: 'jpg' },
      photoService: { putPhotoBuffer, deletePhoto },
      db,
    });

    expect(outcome).toEqual({ ok: true, alreadyArchived: true });
    expect(putPhotoBuffer).toHaveBeenCalledTimes(1);
    expect(deletePhoto).toHaveBeenCalledTimes(1);
  });
});
