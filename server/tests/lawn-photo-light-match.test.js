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

    // Offset-free local capture times parse in America/New_York, never UTC.
    const naiveEdt = lightMatch.sanitizeCaptureExif({ takenAt: '2026-10-24T16:11:00' });
    expect(naiveEdt?.takenAt).toBe('2026-10-24T20:11:00.000Z');
    const naiveEst = lightMatch.sanitizeCaptureExif({ takenAt: '2026-12-03 16:11:00' });
    expect(naiveEst?.takenAt).toBe('2026-12-03T21:11:00.000Z');

    // Impossible calendar dates (Feb 30, hour 25) must be rejected instead of rolling forward.
    expect(lightMatch.sanitizeCaptureExif({ takenAt: '2026-02-30T12:00:00' })).toBeNull();
    expect(lightMatch.sanitizeCaptureExif({ takenAt: '2026-02-30T12:00:00Z' })).toBeNull();
    expect(lightMatch.sanitizeCaptureExif({ takenAt: '2026-10-24T25:00:00' })).toBeNull();

    // Preserve digitalZoom, focalLength35mm, and UUID troubleAreaId; reject out-of-range or invalid values.
    const tid = '77777777-7777-4777-8777-777777777777';
    expect(lightMatch.sanitizeCaptureExif({ digitalZoom: 1.2, focalLength35mm: 26.4 })).toEqual({
      digitalZoom: 1.2, focalLength35mm: 26, source: 'client_exif',
    });
    expect(lightMatch.sanitizeCaptureExif({ digitalZoom: 2.2, focalLength35mm: 52.4, troubleAreaId: tid })).toEqual({
      digitalZoom: 2.2, focalLength35mm: 52, troubleAreaId: tid, source: 'client_exif',
    });
    expect(lightMatch.sanitizeCaptureExif({ digitalZoom: 99, focalLength35mm: 4, troubleAreaId: 'not-a-uuid' })).toBeNull();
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
    expect(res.meta.version).toBe('method_a_v2');
    const outMeta = await sharp(res.buffer).metadata();
    expect(outMeta.format).toBe('jpeg');
    expect(outMeta.width).toBe(240);
  });

  test('clamps per-channel tint divergence tightly while preserving full exposure leveling (method_a_v2)', () => {
    const cases = [
      // Very warm sunlit concrete (previously caused -30% red / cool blue cast)
      { medLin: [0.78, 0.70, 0.45], wetGuard: false },
      // Shaded warm concrete in split light (previously caused +25% green / +45% blue shift)
      { medLin: [0.30, 0.24, 0.16], wetGuard: false },
      // Very cool blue overcast shadow
      { medLin: [0.16, 0.22, 0.32], wetGuard: false },
    ];
    for (const anchor of cases) {
      const { gR, gG, gB, expGain } = lightMatch.computeMethodAGains(anchor);
      const minG = Math.min(gR, gG, gB);
      const maxG = Math.max(gR, gG, gB);
      // Max channel spread stays <= 8.5% so grass/concrete never shift noticeably blue or fake green
      expect(maxG / minG).toBeLessThanOrEqual(1.085);
      // Green channel stays within +-3% of neutral exposure gain (never paints weak turf artificially green)
      expect(Math.abs((gG / expGain) - 1)).toBeLessThanOrEqual(0.03);
    }
    // Exposure leveling still spans the full 0.80..1.24x range across bright sun vs dark shade
    expect(lightMatch.computeMethodAGains({ medLin: [0.82, 0.80, 0.78], wetGuard: false }).expGain).toBe(0.8);
    expect(lightMatch.computeMethodAGains({ medLin: [0.18, 0.18, 0.18], wetGuard: false }).expGain).toBe(1.24);
  });

  test('abstains cleanly on pure green turf or smooth dormant tan turf with no hardscape', async () => {
    const greenBuf = await makeSyntheticImage(240, 180, () => [60, 130, 48]);
    const greenRes = await lightMatch.applyMethodAToBuffer(greenBuf);
    expect(greenRes.applied).toBe(false);
    expect(greenRes.buffer).toBeNull();
    expect(greenRes.meta.reason).toBe('no_dry_anchor');

    // Dormant winter tan/straw turf (warm yellow-tan) must NOT self-anchor as concrete.
    const dormantBuf = await makeSyntheticImage(240, 180, () => [168, 150, 108]);
    const dormantRes = await lightMatch.applyMethodAToBuffer(dormantBuf);
    expect(dormantRes.applied).toBe(false);
    expect(dormantRes.buffer).toBeNull();
    expect(dormantRes.meta.reason).toBe('no_dry_anchor');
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

  test('detects unequal bimodal split concrete (70% sun / 30% shade) and selects shaded mode for shaded turf', async () => {
    const buf = await makeSyntheticImage(240, 180, (x, y, w, h) => {
      if (y < h * 0.5) return [42, 78, 34]; // shaded dark turf (L* < 35)
      return x < w * 0.3 ? [116, 120, 128] : [218, 214, 206]; // 30% shaded (L* ~50) + 70% sunlit (L* ~85)
    });
    const res = await lightMatch.applyMethodAToBuffer(buf);
    expect(res.applied).toBe(true);
    expect(res.meta.splitDetected).toBe(true);
    expect(res.meta.reason).toBe('split_light_mode_matched');
    // Must anchor on the shaded 30% cluster (L* ~50), NOT the sunlit 70% cluster (L* ~85)
    expect(res.meta.medLab[0]).toBeLessThan(62);
  });

  test('counts unique hits (not foreground-weighted duplicates) against the 2.2% anchor threshold', () => {
    // 200x200 image with a small 1.6% concrete patch in the lower foreground (yNorm >= 0.35).
    // Weighted count would double it to ~3.2%, but true unique coverage is <2.2% so Method A must abstain.
    const w = 200, h = 200;
    const data = Buffer.alloc(w * h * 3);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 3;
        const inPatch = y >= 150 && y < 176 && x >= 80 && x < 104;
        const [r, g, b] = inPatch ? [185, 185, 185] : [60, 130, 48];
        data[i] = r; data[i + 1] = g; data[i + 2] = b;
      }
    }
    const anchor = lightMatch.analyzeHardscapeAnchor({ data, width: w, height: h });
    expect(anchor.ok).toBe(false);
    expect(anchor.reason).toBe('no_dry_anchor');
    expect(anchor.coveragePct).toBeLessThan(2.2);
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
    expect(updates[1].light_matched_s3_key).toBe('lawn-light-matched/a-1/p-1_display.jpg');
  });

  test('lightMatchAssessPhoto uses distinct _assess.jpg key and cleans up if superseded by display render', async () => {
    const buf = await makeSyntheticImage(240, 180, (_x, y, _w, h) => (
      y < h * 0.6 ? [65, 118, 52] : [132, 144, 168]
    ));
    const putPhotoBuffer = jest.fn(async (key) => key);
    const deletePhoto = jest.fn(async () => {});
    const db = jest.fn(() => {
      const chain = {
        where: jest.fn(() => chain),
        whereNull: jest.fn(() => chain),
        update: jest.fn(async () => 0), // display_s3_key already populated
      };
      return chain;
    });

    const outcome = await lightMatch.lightMatchAssessPhoto({
      photoRow: { id: 'p-1', assessment_id: 'a-1', zone: 'front' },
      buffer: buf,
      photoService: { putPhotoBuffer, deletePhoto },
      db,
    });

    expect(putPhotoBuffer).toHaveBeenCalledWith(
      'lawn-light-matched/a-1/p-1_assess.jpg',
      expect.any(Buffer),
      'image/jpeg',
      expect.objectContaining({ source: 'assess' }),
    );
    expect(deletePhoto).toHaveBeenCalledWith('lawn-light-matched/a-1/p-1_assess.jpg');
    expect(outcome.superseded).toBe(true);
  });

  test('resumes unfinished display derivation from stored original on retry when display_s3_key is missing', async () => {
    const buf = await makeSyntheticImage(240, 180, (_x, y, _w, h) => (
      y < h * 0.6 ? [65, 118, 52] : [132, 144, 168]
    ));
    const getPhotoBuffer = jest.fn(async () => ({ buffer: buf, contentType: 'image/jpeg' }));
    const putPhotoBuffer = jest.fn(async (key) => key);
    const updates = [];
    const db = jest.fn(() => {
      const chain = {
        where: jest.fn(() => chain),
        update: jest.fn(async (payload) => { updates.push(payload); return 1; }),
      };
      return chain;
    });

    const outcome = await lightMatch.processUploadedOriginal({
      photoRow: { id: 'p-1', assessment_id: 'a-1', zone: 'front', original_s3_key: 'lawn-originals/a-1/p-1_abc.jpg', display_s3_key: null },
      buffer: null,
      detected: null,
      photoService: { getPhotoBuffer, putPhotoBuffer },
      db,
    });

    expect(getPhotoBuffer).toHaveBeenCalledWith('lawn-originals/a-1/p-1_abc.jpg');
    expect(outcome).toMatchObject({ ok: true, alreadyArchived: true, resumed: true, displayDerived: true, lightMatched: true });
    expect(updates[0].display_s3_key).toBe('lawn-display/a-1/p-1.jpg');
    expect(updates[0].light_matched_s3_key).toBe('lawn-light-matched/a-1/p-1_display.jpg');
  });

  test('rejects truncated/corrupt JPEG or HEIC with 400 before uploading or claiming original_s3_key', async () => {
    const truncatedJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 10, 0x45, 0x78, 0x69, 0x66, 0, 0]);
    const truncatedHeic = Buffer.from('\x00\x00\x00\x18ftypheic\x00\x00\x00\x00', 'binary');
    const putPhotoBuffer = jest.fn(async (key) => key);
    const db = jest.fn();

    await expect(lightMatch.processUploadedOriginal({
      photoRow: { id: 'p-1', assessment_id: 'a-1', zone: 'front', original_s3_key: null },
      buffer: truncatedJpeg,
      detected: { mime: 'image/jpeg', ext: 'jpg' },
      photoService: { putPhotoBuffer },
      db,
    })).rejects.toMatchObject({ status: 400 });

    await expect(lightMatch.processUploadedOriginal({
      photoRow: { id: 'p-1', assessment_id: 'a-1', zone: 'front', original_s3_key: null },
      buffer: truncatedHeic,
      detected: { mime: 'image/heic', ext: 'heic' },
      photoService: { putPhotoBuffer },
      db,
    })).rejects.toMatchObject({ status: 400 });

    expect(putPhotoBuffer).not.toHaveBeenCalled();
    expect(db).not.toHaveBeenCalled();
  });

  test('abstaining lightMatchAssessPhoto clears stale light_matched_s3_key in the guarded update', async () => {
    const pureGrass = await makeSyntheticImage(240, 180, () => [60, 130, 48]);
    const updates = [];
    const db = jest.fn(() => {
      const chain = {
        where: jest.fn(() => chain),
        whereNull: jest.fn(() => chain),
        update: jest.fn(async (payload) => { updates.push(payload); return 1; }),
      };
      return chain;
    });
    await lightMatch.lightMatchAssessPhoto({
      photoRow: { id: 'p-1', assessment_id: 'a-1', zone: 'front' },
      buffer: pureGrass,
      photoService: { putPhotoBuffer: jest.fn() },
      db,
    });
    expect(updates[0].light_matched_s3_key).toBeNull();
  });

  test('deletes orphan S3 object and returns alreadyArchived on concurrent race loss', async () => {
    const buf = await makeSyntheticImage(120, 90, () => [60, 130, 48]);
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

  test('deletes staged S3 object and rejects with 404 if assertAuthorized fails during claim transaction', async () => {
    const buf = await makeSyntheticImage(120, 90, () => [60, 130, 48]);
    const putPhotoBuffer = jest.fn(async (key) => key);
    const deletePhoto = jest.fn(async () => {});
    const update = jest.fn();
    const db = jest.fn(() => ({ where: jest.fn(() => ({ whereNull: jest.fn(() => ({ update })) })) }));
    db.transaction = jest.fn(async (cb) => cb(db));

    await expect(lightMatch.processUploadedOriginal({
      photoRow: { id: 'p-1', assessment_id: 'a-1', zone: 'front', original_s3_key: null },
      buffer: buf,
      detected: { mime: 'image/jpeg', ext: 'jpg' },
      photoService: { putPhotoBuffer, deletePhoto },
      db,
      assertAuthorized: async () => false,
    })).rejects.toMatchObject({ status: 404 });

    expect(putPhotoBuffer).toHaveBeenCalledTimes(1);
    expect(deletePhoto).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
  });

  test('deletes superseded _assess.jpg derivative after display update commits', async () => {
    const buf = await makeSyntheticImage(240, 180, (_x, y, _w, h) => (
      y < h * 0.6 ? [65, 118, 52] : [132, 144, 168]
    ));
    const putPhotoBuffer = jest.fn(async (key) => key);
    const deletePhoto = jest.fn(async () => {});
    const db = jest.fn(() => {
      const chain = {
        where: jest.fn(() => chain),
        whereNull: jest.fn(() => chain),
        first: jest.fn(async () => ({ light_matched_s3_key: 'lawn-light-matched/a-1/p-1_assess.jpg' })),
        update: jest.fn(() => ({ returning: jest.fn(async () => [{ id: 'p-1' }]) })),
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

    expect(outcome.displayDerived).toBe(true);
    expect(deletePhoto).toHaveBeenCalledWith('lawn-light-matched/a-1/p-1_assess.jpg');
  });

  test('keeps S3 object when claim transaction throws a lost-commit error and DB cannot confirm rollback', async () => {
    const buf = await makeSyntheticImage(120, 90, () => [60, 130, 48]);
    const putPhotoBuffer = jest.fn(async (key) => key);
    const deletePhoto = jest.fn(async () => {});
    const db = jest.fn(() => ({
      where: jest.fn(() => ({ first: jest.fn(async () => { throw new Error('db unreachable'); }) })),
    }));
    db.transaction = jest.fn(async () => { throw new Error('connection reset'); });

    await expect(lightMatch.processUploadedOriginal({
      photoRow: { id: 'p-1', assessment_id: 'a-1', zone: 'front', original_s3_key: null },
      buffer: buf,
      detected: { mime: 'image/jpeg', ext: 'jpg' },
      photoService: { putPhotoBuffer, deletePhoto },
      db,
    })).rejects.toThrow('connection reset');

    expect(deletePhoto).not.toHaveBeenCalled();
  });
});
