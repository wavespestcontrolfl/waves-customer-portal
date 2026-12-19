jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const sharp = require('sharp');
const {
  buildFieldFindingPhotoKey,
  safeFieldFindingPhotoKey,
  uploadFieldFindingPhotoBuffer,
  verifyFieldFindingPhotoExists,
  fieldFindingForEditSource,
  fieldFindingFromLeadActivities,
  seedFieldFindingFromLead,
  preserveServerOwnedFieldFinding,
} = require('../services/field-finding-photo');

const PHOTO_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

describe('field-finding-photo service', () => {
  test('builds and validates strict service-scoped keys and blocks traversal or cross-visit mismatches', () => {
    const key = buildFieldFindingPhotoKey('svc-100', PHOTO_ID);
    expect(key).toBe(`service-photos/field-findings/svc-100/${PHOTO_ID}.jpg`);
    expect(safeFieldFindingPhotoKey(key, 'svc-100')).toBe(key);
    expect(safeFieldFindingPhotoKey(key, 'svc-other')).toBeNull();
    expect(buildFieldFindingPhotoKey('../etc/passwd', PHOTO_ID)).toBeNull();
    expect(buildFieldFindingPhotoKey('svc-100', 'not-a-uuid')).toBeNull();
    expect(safeFieldFindingPhotoKey('service-photos/exclusion-studio/1/2.jpg')).toBeNull();
  });

  test('strips camera EXIF metadata, caps dimensions at 1600px, and stores under dedicated field-findings S3 prefix', async () => {
    const inputJpeg = await sharp({
      create: { width: 2000, height: 1000, channels: 3, background: { r: 60, g: 130, b: 60 } },
    })
      .withMetadata({ exif: { IFD0: { Make: 'TestPhone', GPSInfo: '27.3364,-82.5307' } } })
      .jpeg()
      .toBuffer();
    const beforeMeta = await sharp(inputJpeg).metadata();
    expect(beforeMeta.exif).toBeTruthy();

    let uploadedCmd = null;
    const fakeS3 = { send: jest.fn(async (cmd) => { uploadedCmd = cmd; return {}; }) };
    const signUrl = jest.fn(async () => 'https://signed.example/preview.jpg');

    const res = await uploadFieldFindingPhotoBuffer({
      serviceId: 'svc-exif-1',
      buffer: inputJpeg,
      s3Client: fakeS3,
      bucket: 'waves-test-bucket',
      signUrl,
    });

    expect(res.photoId).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.photoKey).toBe(`service-photos/field-findings/svc-exif-1/${res.photoId}.jpg`);
    expect(res.photoUrl).toBe('https://signed.example/preview.jpg');
    expect(uploadedCmd.input.Bucket).toBe('waves-test-bucket');
    expect(uploadedCmd.input.Key).toBe(res.photoKey);
    expect(uploadedCmd.input.ContentType).toBe('image/jpeg');

    const afterMeta = await sharp(uploadedCmd.input.Body).metadata();
    expect(afterMeta.width).toBeLessThanOrEqual(1600);
    expect(afterMeta.exif).toBeUndefined();
  });

  test('verifyFieldFindingPhotoExists fails closed on missing S3 object or invalid key', async () => {
    const okS3 = { send: jest.fn(async () => ({})) };
    const missS3 = { send: jest.fn(async () => { throw Object.assign(new Error('NotFound'), { name: 'NotFound' }); }) };
    const key = buildFieldFindingPhotoKey('svc-1', PHOTO_ID);
    expect(await verifyFieldFindingPhotoExists(key, { s3Client: okS3, bucket: 'b' })).toBe(true);
    expect(await verifyFieldFindingPhotoExists(key, { s3Client: missS3, bucket: 'b' })).toBe(false);
    expect(await verifyFieldFindingPhotoExists('bad/key.jpg', { s3Client: okS3, bucket: 'b' })).toBe(false);
  });

  test('preserveServerOwnedFieldFinding strips browser-forged finding/photo keys and restores stored server metadata', () => {
    const stored = {
      fieldSpotFlag: {
        leadId: 'lead-1',
        serviceId: 'svc-1',
        serviceKey: 'lawn_care',
        photoKey: buildFieldFindingPhotoKey('svc-1', PHOTO_ID),
        showPhotoToCustomer: false,
      },
      fieldFindingPhotoFrozen: { deliveredAt: '2026-12-18T14:00:00Z' },
    };
    const forged = {
      inputs: { homeSqFt: 2100 },
      fieldSpotFlag: { serviceKey: 'lawn_care', photoKey: 'service-photos/field-findings/other/evil.jpg', showPhotoToCustomer: true },
      fieldFindingPhotoFrozen: { deliveredAt: '2020-01-01T00:00:00Z' },
    };

    preserveServerOwnedFieldFinding(forged, stored);
    expect(forged.fieldSpotFlag).toEqual(stored.fieldSpotFlag);
    expect(forged.fieldFindingPhotoFrozen).toEqual(stored.fieldFindingPhotoFrozen);

    const brandNewForged = { fieldSpotFlag: { photoKey: 'fake', showPhotoToCustomer: true } };
    preserveServerOwnedFieldFinding(brandNewForged, null);
    expect(brandNewForged.fieldSpotFlag).toBeUndefined();
    expect(brandNewForged.fieldFindingPhotoFrozen).toBeUndefined();
  });

  test('formats signed admin previews for edit-source and office-scoping leads without leaking raw S3 keys', async () => {
    const key = buildFieldFindingPhotoKey('svc-1', PHOTO_ID);
    const signPhotoKey = jest.fn(async (k) => `https://signed.example/${encodeURIComponent(k)}`);

    const editPreview = await fieldFindingForEditSource({
      fieldSpotFlag: {
        leadId: 'lead-1',
        serviceId: 'svc-1',
        serviceDate: '2026-12-18',
        serviceKey: 'lawn_care',
        observationKey: 'thin_brown_turf',
        grassType: 'st_augustine',
        note: 'Dry patch near fence',
        spottedBy: 'Adam',
        photoId: PHOTO_ID,
        photoKey: key,
        showPhotoToCustomer: false,
      },
    }, { signPhotoKey });
    expect(editPreview).toEqual({
      leadId: 'lead-1',
      serviceId: 'svc-1',
      serviceDate: '2026-12-18',
      serviceKey: 'lawn_care',
      serviceLabel: 'Lawn Care',
      observationKey: 'thin_brown_turf',
      observationLabel: 'Thin or brown lawn areas',
      grassType: 'st_augustine',
      grassLabel: 'St. Augustine',
      note: 'Dry patch near fence',
      spottedBy: 'Adam',
      hasPhoto: true,
      photoId: PHOTO_ID,
      photoUrl: expect.stringContaining('https://signed.example/'),
      showPhotoToCustomer: false,
      photoRemoved: false,
      gateMode: 'off',
    });
    expect(editPreview.photoKey).toBeUndefined();

    const leadPreview = await fieldFindingFromLeadActivities(
      { id: 'lead-2', lead_type: 'tech_spot_flag', service_interest: 'Rodent Control' },
      [{
        activity_type: 'created',
        performed_by: 'Adam',
        metadata: JSON.stringify({
          source: 'field_spot_flag',
          serviceId: 'svc-1',
          serviceKey: 'rodent',
          observationKey: 'entry_gap',
          photoId: PHOTO_ID,
          photoKey: key,
          notes: 'Gap under garage corner',
        }),
      }],
      { signPhotoKey },
    );
    expect(leadPreview.serviceKey).toBe('rodent');
    expect(leadPreview.observationLabel).toBe('Gap or entry point spotted');
    expect(leadPreview.hasPhoto).toBe(true);
    expect(leadPreview.photoUrl).toContain('https://signed.example/');
  });

  test('seedFieldFindingFromLead seeds office-scoping lead onto new estimate and rejects cross-customer mismatch', async () => {
    const key = buildFieldFindingPhotoKey('svc-1', PHOTO_ID);
    const makeKnex = (leadRow) => jest.fn((table) => {
      const chain = {
        where: jest.fn(() => chain),
        whereNull: jest.fn(() => chain),
        orderBy: jest.fn(() => chain),
        limit: jest.fn(async () => [{
          activity_type: 'created',
          performed_by: 'Adam',
          metadata: JSON.stringify({ source: 'field_spot_flag', serviceId: 'svc-1', serviceKey: 'rodent', photoId: PHOTO_ID, photoKey: key }),
        }]),
        first: jest.fn(async () => (table === 'leads' ? leadRow : null)),
      };
      return chain;
    });

    const lead = { id: 'lead-9', customer_id: 'cust-1', lead_type: 'tech_spot_flag', service_interest: 'Rodent Control' };
    const seeded = await seedFieldFindingFromLead(makeKnex(lead), 'lead-9', { expectedCustomerId: 'cust-1' });
    expect(seeded).toMatchObject({ leadId: 'lead-9', serviceKey: 'rodent', photoKey: key, showPhotoToCustomer: false });

    const crossCust = await seedFieldFindingFromLead(makeKnex(lead), 'lead-9', { expectedCustomerId: 'cust-other' });
    expect(crossCust).toBeNull();
  });
});
