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

describe('buildProgressionFrames', () => {
  const signUrl = async (key) => `https://signed.example/${key}`;
  const visit = (date, light, photo = {}) => ({ date, light, photo: { s3_key: `${date}.jpg`, ...photo } });
  const build = (visits, options = {}) => prog.buildProgressionFrames({ visits, signUrl, ...options });
  const opensOn = (frames) => frames.find((f) => f.isDefaultBaseline)?.date;

  test('opens on the earliest earlier photo taken in similar light, with dates, times and no score', async () => {
    const frames = await build([
      visit('2026-10-12', 'overcast', { display_s3_key: 'd1.jpg', taken_at: '2026-10-12T14:00:00Z' }),
      visit('2026-10-28', 'full_sun', { taken_at: '2026-10-28T19:30:00Z' }),
      visit('2026-12-09', 'mixed_sun_shade'),
    ]);
    expect(opensOn(frames)).toBe('2026-10-28');
    expect(frames[0]).toMatchObject({ label: 'Oct 12', url: 'https://signed.example/d1.jpg', lightLabel: 'Overcast', timeEt: '10:00 AM' });
    expect(frames[2]).toMatchObject({ label: 'Dec 9', lightLabel: 'Sun & shadows', timeEt: null });
    expect(frames.some((f) => 'score' in f)).toBe(false);
  });

  test('no similar or known light: opens on the first photo', async () => {
    const dates = ['2026-10-12', '2026-10-28', '2026-12-09'];
    expect(opensOn(await build(dates.map((d, i) => visit(d, ['overcast', 'open_shade', 'full_sun'][i]))))).toBe('2026-10-12');
    expect(opensOn(await build(dates.map((d) => visit(d))))).toBe('2026-10-12');
  });

  test('light-matched links only while the switch is on', async () => {
    const visits = [visit('2026-10-12', 'overcast', { light_matched_s3_key: 'lm1.jpg' }), visit('2026-12-09', 'overcast')];
    expect((await build(visits)).some((f) => 'lightMatchedUrl' in f)).toBe(false);
    const on = await build(visits, { lightMatchLive: true });
    expect(on.map((f) => f.lightMatchedUrl)).toEqual(['https://signed.example/lm1.jpg', undefined]);
  });

  test('one visit is one photo; this visit without a photo (or a readable one) is no slider', async () => {
    const only = await build([{ date: '2026-10-28', photo: null }, visit('2026-12-09')]);
    expect(only).toHaveLength(1);
    expect(only[0].isDefaultBaseline).toBe(false);
    expect(await build([visit('2026-10-28'), { date: '2026-12-09', photo: null }])).toEqual([]);
    expect(await prog.buildProgressionFrames({ visits: [visit('2026-10-28'), visit('2026-12-09')], signUrl: async (key) => (key.startsWith('2026-12') ? null : key) })).toEqual([]);
    expect(await build([])).toEqual([]);
  });

  test('a later or same-day visit never stands in as "before", and an older year is named', async () => {
    const frames = await build([visit('2027-02-01'), visit('2027-01-10'), visit('2026-12-09'), visit('2027-01-10')]);
    expect(frames.map((f) => f.label)).toEqual(['Dec 9, 2026', 'Jan 10']);
  });
});

describe('last visit photos for the technician', () => {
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
