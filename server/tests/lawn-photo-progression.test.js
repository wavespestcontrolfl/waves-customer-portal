'use strict';

const prog = require('../services/lawn-photo-progression');

describe('lawn-photo-progression helpers', () => {
  test('preferredPhotoS3Key prefers display_s3_key over s3_key and skips pending/', () => {
    expect(prog.preferredPhotoS3Key({ s3_key: 'a/old.jpg', display_s3_key: 'lawn-display/a/new.jpg' })).toBe('lawn-display/a/new.jpg');
    expect(prog.preferredPhotoS3Key({ s3_key: 'a/old.jpg', display_s3_key: null })).toBe('a/old.jpg');
    expect(prog.preferredPhotoS3Key({ s3_key: 'pending/a/x.jpg', display_s3_key: null })).toBeNull();
  });

  test('lightMatchedPhotoS3Key only emits when gate is live', () => {
    const row = { light_matched_s3_key: 'lawn-light-matched/a/p_display.jpg' };
    expect(prog.lightMatchedPhotoS3Key(row, false)).toBeNull();
    expect(prog.lightMatchedPhotoS3Key(row, true)).toBe('lawn-light-matched/a/p_display.jpg');
  });

  test('pickBaselineFrontPhoto prefers front, falls back to overview, and skips detail shots', () => {
    expect(prog.pickBaselineFrontPhoto([
      { id: '1', zone: 'close_up', s3_key: 'c.jpg' },
      { id: '2', zone: 'back', s3_key: 'b.jpg' },
      { id: '3', zone: 'front', s3_key: 'f.jpg' },
    ])?.id).toBe('3');

    expect(prog.pickBaselineFrontPhoto([
      { id: '1', zone: 'close_up', s3_key: 'c.jpg' },
      { id: '2', zone: 'trouble', s3_key: 't.jpg' },
      { id: '3', zone: 'blade_crown', s3_key: 'bc.jpg' },
    ])).toBeNull();
  });

  test('formatPhotoTimeEt formats timestamps in America/New_York regardless of server TZ', () => {
    expect(prog.formatPhotoTimeEt('2026-10-24T20:11:00.000Z')).toBe('4:11 PM');
    expect(prog.formatPhotoTimeEt('2026-12-03T15:30:00.000Z')).toBe('10:30 AM');
    expect(prog.formatPhotoTimeEt('not-a-date')).toBeNull();
  });
});

describe('buildProgressionFrames smart same-light baseline and gating', () => {
  const signUrl = async (key) => `https://signed.example/${key}`;
  const historyRows = [
    { id: 'a1', service_date: '2026-08-10', score: 62 },
    { id: 'a2', service_date: '2026-09-14', score: 71 },
    { id: 'a3', service_date: '2026-10-24', score: 84 },
  ];
  const photosByAssessment = new Map([
    ['a1', [{ id: 'p1', zone: 'front', s3_key: 'k1.jpg', display_s3_key: 'd1.jpg', light_matched_s3_key: 'lm1.jpg', taken_at: '2026-08-10T14:00:00Z' }]],
    ['a2', [{ id: 'p2', zone: 'front', s3_key: 'k2.jpg', display_s3_key: null, light_matched_s3_key: 'lm2.jpg', taken_at: '2026-09-14T19:30:00Z' }]],
    ['a3', [{ id: 'p3', zone: 'front', s3_key: 'k3.jpg', display_s3_key: 'd3.jpg', light_matched_s3_key: null, taken_at: '2026-10-24T20:11:00Z' }]],
  ]);

  test('picks earliest compatible-light visit when 3+ visits exist and keeps lightMatchedUrl dark when gate is off', async () => {
    const lights = new Map([['a1', 'overcast'], ['a2', 'full_sun'], ['a3', 'mixed_sun_shade']]);
    const res = await prog.buildProgressionFrames({
      historyRows,
      photosByAssessment,
      lightsByAssessment: lights,
      currentAssessment: historyRows[2],
      scoreOf: (r) => r.score,
      dateOf: (r) => r.service_date,
      signUrl,
      lightMatchLive: false,
    });

    expect(res.defaultBeforeIndex).toBe(1); // Visit 2 (full_sun) matches Visit 3 (mixed_sun_shade)
    expect(res.smartBaselineMatched).toBe(true);
    expect(res.frames).toHaveLength(3);
    expect(res.frames[0]).toMatchObject({ url: 'https://signed.example/d1.jpg', lightLabel: 'Overcast', timeEt: '10:00 AM', isDefaultBaseline: false });
    expect(res.frames[1]).toMatchObject({ url: 'https://signed.example/k2.jpg', lightLabel: 'Full sun', timeEt: '3:30 PM', isDefaultBaseline: true });
    expect(res.frames[2]).toMatchObject({ url: 'https://signed.example/d3.jpg', lightLabel: 'Sun & shadows', timeEt: '4:11 PM' });
    expect(res.frames.every((f) => f.lightMatchedUrl === undefined)).toBe(true);
  });

  test('emits lightMatchedUrl only when gate is live and falls back to Visit 1 if no prior light matches', async () => {
    const lights = new Map([['a1', 'overcast'], ['a2', 'open_shade'], ['a3', 'full_sun']]);
    const res = await prog.buildProgressionFrames({
      historyRows,
      photosByAssessment,
      lightsByAssessment: lights,
      currentAssessment: historyRows[2],
      scoreOf: (r) => r.score,
      dateOf: (r) => r.service_date,
      signUrl,
      lightMatchLive: true,
    });

    expect(res.defaultBeforeIndex).toBe(0);
    expect(res.smartBaselineMatched).toBe(false);
    expect(res.frames[0].lightMatchedUrl).toBe('https://signed.example/lm1.jpg');
    expect(res.frames[1].lightMatchedUrl).toBe('https://signed.example/lm2.jpg');
    expect(res.frames[2].lightMatchedUrl).toBeUndefined(); // p3 abstained (null light_matched_s3_key)
  });

  test('keeps all frames anchored to the same spot and prioritizes front pairs even when back ranks higher', async () => {
    // Visit 1..3 each have a higher-ranked back photo AND a front photo; front must still win!
    const dualZonePhotos = new Map([
      ['a1', [{ id: 'p1b', zone: 'back', s3_key: 'b1.jpg' }, { id: 'p1f', zone: 'front', s3_key: 'f1.jpg' }]],
      ['a2', [{ id: 'p2b', zone: 'back', s3_key: 'b2.jpg' }, { id: 'p2f', zone: 'front', s3_key: 'f2.jpg' }]],
      ['a3', [{ id: 'p3b', zone: 'back', s3_key: 'b3.jpg' }, { id: 'p3f', zone: 'front', s3_key: 'f3.jpg' }]],
    ]);
    const frontWin = await prog.buildProgressionFrames({
      historyRows,
      photosByAssessment: dualZonePhotos,
      lightsByAssessment: new Map(),
      currentAssessment: historyRows[2],
      scoreOf: (r) => r.score,
      dateOf: (r) => r.service_date,
      signUrl,
      lightMatchLive: false,
    });
    expect(frontWin.frames.map((f) => f.url)).toEqual([
      'https://signed.example/f1.jpg',
      'https://signed.example/f2.jpg',
      'https://signed.example/f3.jpg',
    ]);

    // When Visit 1 only has back and Visit 3 has both front & back, preserve Visit-1 coverage (back)
    // and formatReportV2Progression refuses to mislabel a Visit-2-only progression as "First visit".
    const mixedZonePhotos = new Map([
      ['a1', [{ id: 'p1b', zone: 'back', s3_key: 'b1.jpg' }]],
      ['a2', [{ id: 'p2f', zone: 'front', s3_key: 'f2.jpg' }]],
      ['a3', [{ id: 'p3f', zone: 'front', s3_key: 'f3.jpg' }]],
    ]);
    const noInitRes = await prog.buildProgressionFrames({
      historyRows,
      photosByAssessment: mixedZonePhotos,
      lightsByAssessment: new Map(),
      currentAssessment: historyRows[2],
      scoreOf: (r) => r.score,
      dateOf: (r) => r.service_date,
      signUrl,
      lightMatchLive: false,
    });
    expect(noInitRes.frames.map((f) => f.url)).toEqual([
      'https://signed.example/f2.jpg',
      'https://signed.example/f3.jpg',
    ]);
    const v2Fallback = prog.formatReportV2Progression(noInitRes.frames, null, {
      monthLabel: (d) => d,
      num: (v) => v,
      baselineDate: '2026-08-10',
    });
    expect(v2Fallback).toBeNull();
  });

  test('ignores future visits, sorts priors chronologically, and omits fake upload created_at timeEt', async () => {
    const unsortedRows = [
      { id: 'a4', service_date: '2026-11-28', score: 90 },
      { id: 'a2', service_date: '2026-09-14', score: 71 },
      { id: 'a1', service_date: '2026-08-10', score: 62 },
      { id: 'a3', service_date: '2026-10-24', score: 84 },
    ];
    const photos = new Map([
      ['a1', [{ id: 'p1', zone: 'front', s3_key: 'k1.jpg', taken_at: null, created_at: '2026-08-10T23:00:00Z' }]],
      ['a2', [{ id: 'p2', zone: 'front', s3_key: 'k2.jpg', taken_at: '2026-09-14T19:30:00Z' }]],
      ['a3', [{ id: 'p3', zone: 'front', s3_key: 'k3.jpg', taken_at: '2026-10-24T20:11:00Z' }]],
      ['a4', [{ id: 'p4', zone: 'front', s3_key: 'k4.jpg', taken_at: '2026-11-28T15:00:00Z' }]],
    ]);
    const res = await prog.buildProgressionFrames({
      historyRows: unsortedRows,
      photosByAssessment: photos,
      lightsByAssessment: new Map(),
      currentAssessment: unsortedRows[3],
      scoreOf: (r) => r.score,
      dateOf: (r) => r.service_date,
      signUrl,
      lightMatchLive: false,
    });
    expect(res.frames.map((f) => f.date)).toEqual(['2026-08-10', '2026-09-14', '2026-10-24']);
    expect(res.frames[0].timeEt).toBeNull(); // never falls back to created_at upload timestamp
  });

  test('loadLastVisitPhotosField returns previous visit photos (preferring light_matched_s3_key when enabled) and fails soft', async () => {
    const prevRow = { id: 'a-prev', service_id: 'svc-prev', service_date: '2026-11-12', appointment_date: '2026-11-12', created_at: '2026-11-12T15:00:00Z' };
    const photoRows = [
      { id: 'p-1', zone: 'front', s3_key: 'orig-front.jpg', display_s3_key: 'disp-front.jpg', light_matched_s3_key: 'lm-front.jpg', photo_order: 0 },
      { id: 'p-2', zone: 'close_up', s3_key: 'orig-close.jpg', display_s3_key: null, light_matched_s3_key: null, photo_order: 1 },
    ];
    const knex = (table) => {
      if (table.startsWith('lawn_assessments')) {
        const q = { leftJoin: () => q, select: () => q, where: () => q, orderBy: () => q, then: (r) => Promise.resolve([prevRow]).then(r) };
        return q;
      }
      const q = { where: () => q, orderBy: () => q, limit: () => Promise.resolve(photoRows) };
      return q;
    };
    const photoService = { CUSTOMER_DWELL_TTL_SECONDS: 3600, getViewUrl: async (key) => `https://signed.example/${key}` };
    const visit = { id: 'svc-now', customer_id: 'cust-1', scheduled_date: '2026-12-18' };

    const lmOn = await prog.loadLastVisitPhotosField(visit, null, { knex, photoService, propertyHistoryEnabled: false, lightMatchLive: true });
    expect(lmOn.lastVisitPhotos).toEqual([
      { id: 'p-1', url: 'https://signed.example/lm-front.jpg', zone: 'front', label: 'Front', date: '2026-11-12' },
      { id: 'p-2', url: 'https://signed.example/orig-close.jpg', zone: 'close_up', label: 'Close-up', date: '2026-11-12' },
    ]);

    const lmOff = await prog.loadLastVisitPhotosField(visit, null, { knex, photoService, propertyHistoryEnabled: false, lightMatchLive: false });
    expect(lmOff.lastVisitPhotos[0].url).toBe('https://signed.example/disp-front.jpg');

    const onError = jest.fn();
    const broken = await prog.loadLastVisitPhotosField(visit, null, { knex: () => { throw new Error('db down'); }, photoService, propertyHistoryEnabled: false, onError });
    expect(broken).toEqual({});
    expect(onError).toHaveBeenCalledTimes(1);
  });

  test('loadLastVisitPhotosField selects by appointment date so a late-entered older assessment never beats a newer visit', async () => {
    const lateNovRow = { id: 'a-nov', service_id: 'svc-nov', service_date: '2026-12-15', appointment_date: '2026-11-12', created_at: '2026-12-15T15:00:00Z' };
    const decRow = { id: 'a-dec', service_id: 'svc-dec', service_date: '2026-12-01', appointment_date: '2026-12-01', created_at: '2026-12-01T15:00:00Z' };
    const knex = (table) => {
      if (table.startsWith('lawn_assessments')) {
        const q = { leftJoin: () => q, select: () => q, where: () => q, orderBy: () => q, then: (r) => Promise.resolve([lateNovRow, decRow]).then(r) };
        return q;
      }
      let whereClause = {};
      const q = {
        where: (w) => { whereClause = w; return q; },
        orderBy: () => q,
        limit: () => Promise.resolve(whereClause.assessment_id === 'a-dec'
          ? [{ id: 'p-dec', zone: 'front', s3_key: 'dec-front.jpg', photo_order: 0 }]
          : [{ id: 'p-nov', zone: 'front', s3_key: 'nov-front.jpg', photo_order: 0 }]),
      };
      return q;
    };
    const photoService = { CUSTOMER_DWELL_TTL_SECONDS: 3600, getViewUrl: async (key) => `https://signed.example/${key}` };
    const visit = { id: 'svc-now', customer_id: 'cust-1', scheduled_date: '2026-12-18' };

    const res = await prog.loadLastVisitPhotosField(visit, null, { knex, photoService, propertyHistoryEnabled: false, lightMatchLive: false });
    expect(res.lastVisitPhotos).toEqual([
      { id: 'p-dec', url: 'https://signed.example/dec-front.jpg', zone: 'front', label: 'Front', date: '2026-12-01' },
    ]);
  });

  test('loadLastVisitComparisonImagesForVisit picks up to 2 prior photos (Front + Close-up first), prefers light-matched key, and fails soft', async () => {
    const prevRow = { id: 'a-prev', service_id: 'svc-prev', service_date: '2026-11-12', appointment_date: '2026-11-12', created_at: '2026-11-12T15:00:00Z' };
    const photoRows = [
      { id: 'p-t', zone: 'trouble', s3_key: 'trouble.jpg', display_s3_key: null, light_matched_s3_key: null, photo_order: 0 },
      { id: 'p-c', zone: 'close_up', s3_key: 'close.jpg', display_s3_key: 'close-disp.jpg', light_matched_s3_key: 'close-lm.jpg', photo_order: 1 },
      { id: 'p-f', zone: 'front', s3_key: 'front.jpg', display_s3_key: 'front-disp.jpg', light_matched_s3_key: 'front-lm.jpg', photo_order: 2 },
    ];
    const knex = (table) => {
      if (table.startsWith('lawn_assessments')) {
        const q = { leftJoin: () => q, select: () => q, where: () => q, orderBy: () => q, then: (r) => Promise.resolve([prevRow]).then(r) };
        return q;
      }
      const q = { where: () => q, orderBy: () => q, limit: () => Promise.resolve(photoRows) };
      return q;
    };
    const fetchedKeys = [];
    const photoService = {
      getPhotoBase64: async (key) => {
        fetchedKeys.push(key);
        return { data: Buffer.from(key).toString('base64'), mimeType: 'image/jpeg' };
      },
    };
    const visit = { id: 'svc-now', customer_id: 'cust-1', scheduled_date: '2026-12-18' };
    const imgs = await prog.loadLastVisitComparisonImagesForVisit(visit, { knex, photoService, propertyHistoryEnabled: false, lightMatchLive: true });
    expect(fetchedKeys).toEqual(['front-lm.jpg', 'close-lm.jpg']);
    expect(imgs.map(({ zone, label, date, lightMatched }) => ({ zone, label, date, lightMatched }))).toEqual([
      { zone: 'front', label: 'Front', date: '2026-11-12', lightMatched: true },
      { zone: 'close_up', label: 'Close-up', date: '2026-11-12', lightMatched: true },
    ]);

    const onError = jest.fn();
    const broken = await prog.loadLastVisitComparisonImagesForVisit(visit, {
      knex: () => { throw new Error('s3 timeout'); },
      photoService,
      onError,
    });
    expect(broken).toEqual([]);
    expect(onError).toHaveBeenCalledTimes(1);
  });
});
