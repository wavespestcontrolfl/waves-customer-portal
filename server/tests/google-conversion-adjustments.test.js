jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const mockGetCustomer = jest.fn();
jest.mock('../services/ads/google-ads', () => ({
  getCustomer: (...args) => mockGetCustomer(...args),
}));

const featureGates = require('../config/feature-gates');
const adjustments = require('../services/ads/google-conversion-adjustments');

const ORIG_ENV = { ...process.env };

function setConfiguredEnv() {
  process.env.GOOGLE_ADS_DEVELOPER_TOKEN = 'dev-tok';
  process.env.GOOGLE_ADS_CLIENT_ID = 'client-id';
  process.env.GOOGLE_ADS_CLIENT_SECRET = 'client-secret';
  process.env.GOOGLE_ADS_REFRESH_TOKEN = 'refresh-tok';
  process.env.GOOGLE_ADS_CUSTOMER_ID = '123-456-7890';
  process.env.GOOGLE_ADS_DM_COMPLETED_JOB_CONVERSION_ACTION_ID = '987654321';
}

function clearAdsEnv() {
  delete process.env.GOOGLE_ADS_DEVELOPER_TOKEN;
  delete process.env.GOOGLE_ADS_CLIENT_ID;
  delete process.env.GOOGLE_ADS_CLIENT_SECRET;
  delete process.env.GOOGLE_ADS_REFRESH_TOKEN;
  delete process.env.GOOGLE_ADS_CUSTOMER_ID;
  delete process.env.GOOGLE_ADS_DATA_MANAGER_CUSTOMER_ID;
  delete process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID;
  delete process.env.GOOGLE_ADS_DATA_MANAGER_LOGIN_CUSTOMER_ID;
  delete process.env.GOOGLE_ADS_DM_COMPLETED_JOB_CONVERSION_ACTION_ID;
  delete process.env.GOOGLE_ADS_DATA_MANAGER_COMPLETED_JOB_CONVERSION_ACTION_ID;
  delete process.env.GOOGLE_ADS_CONVERSION_ACTION_ID;
  delete process.env.GATE_GOOGLE_ADS_CONVERSION_ADJUSTMENTS;
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env = { ...ORIG_ENV };
  clearAdsEnv();
});

afterAll(() => {
  process.env = ORIG_ENV;
});

describe('google-conversion-adjustments', () => {
  test('GATE_GOOGLE_ADS_CONVERSION_ADJUSTMENTS defaults dark (false) and reads live at call time', () => {
    expect(featureGates.isGoogleAdsConversionAdjustmentsLive()).toBe(false);
    expect(adjustments.isLive()).toBe(false);

    process.env.GATE_GOOGLE_ADS_CONVERSION_ADJUSTMENTS = 'true';
    expect(featureGates.isGoogleAdsConversionAdjustmentsLive()).toBe(true);
    expect(adjustments.isLive()).toBe(true);

    process.env.GATE_GOOGLE_ADS_CONVERSION_ADJUSTMENTS = 'false';
    expect(featureGates.isGoogleAdsConversionAdjustmentsLive()).toBe(false);
  });

  test('returns dry-run preview payload without calling Google Ads when gate is OFF', async () => {
    setConfiguredEnv();

    const out = await adjustments.retractConversion({
      orderId: 'waves_completed_job:sr-101',
      adjustmentDateTime: '2026-11-28T15:30:00Z',
    });

    expect(out.uploaded).toBe(false);
    expect(out.dryRun).toBe(true);
    expect(out.reason).toBe('gate_off');
    expect(out.gateLive).toBe(false);
    expect(out.count).toBe(1);
    expect(out.payload).toEqual({
      customer_id: '1234567890',
      partial_failure: true,
      validate_only: false,
      conversion_adjustments: [
        {
          conversion_action: 'customers/1234567890/conversionActions/987654321',
          adjustment_type: 'RETRACTION',
          adjustment_date_time: '2026-11-28 15:30:00+00:00',
          order_id: 'waves_completed_job:sr-101',
        },
      ],
    });
    expect(mockGetCustomer).not.toHaveBeenCalled();
  });

  test('respects explicit dryRun=true even when gate is ON', async () => {
    setConfiguredEnv();
    process.env.GATE_GOOGLE_ADS_CONVERSION_ADJUSTMENTS = 'true';

    const out = await adjustments.restateConversion({
      orderId: 'waves_completed_job:sr-202',
      adjustedValue: 780.5,
      adjustmentDateTime: '2026-11-28 16:00:00-05:00',
      dryRun: true,
    });

    expect(out.uploaded).toBe(false);
    expect(out.dryRun).toBe(true);
    expect(out.reason).toBe('dry_run_requested');
    expect(out.gateLive).toBe(true);
    expect(out.payload.conversion_adjustments[0]).toEqual({
      conversion_action: 'customers/1234567890/conversionActions/987654321',
      adjustment_type: 'RESTATEMENT',
      adjustment_date_time: '2026-11-28 16:00:00-05:00',
      order_id: 'waves_completed_job:sr-202',
      restatement_value: {
        adjusted_value: 780.5,
        currency_code: 'USD',
      },
    });
    expect(mockGetCustomer).not.toHaveBeenCalled();
  });

  test('uploads RETRACTION when gate is ON and prefers order_id alone (never sends both identifiers)', async () => {
    setConfiguredEnv();
    process.env.GATE_GOOGLE_ADS_CONVERSION_ADJUSTMENTS = 'true';

    const uploadMock = jest.fn().mockResolvedValue({
      results: [{ order_id: 'waves_completed_job:sr-303', adjustment_type: 'RETRACTION' }],
      partial_failure_error: null,
    });
    mockGetCustomer.mockReturnValue({
      conversionAdjustmentUploads: { uploadConversionAdjustments: uploadMock },
    });

    const out = await adjustments.retractConversion({
      orderId: 'waves_completed_job:sr-303',
      gclid: 'Cj0KCQiA-test-gclid',
      conversionDateTime: '2026-11-20T14:00:00Z',
      adjustmentDateTime: '2026-11-28T18:00:00Z',
    });

    expect(uploadMock).toHaveBeenCalledTimes(1);
    expect(uploadMock).toHaveBeenCalledWith({
      customer_id: '1234567890',
      partial_failure: true,
      validate_only: false,
      conversion_adjustments: [
        {
          conversion_action: 'customers/1234567890/conversionActions/987654321',
          adjustment_type: 'RETRACTION',
          adjustment_date_time: '2026-11-28 18:00:00+00:00',
          order_id: 'waves_completed_job:sr-303',
        },
      ],
    });
    expect(out.uploaded).toBe(true);
    expect(out.validated).toBe(false);
    expect(out.appliedCount).toBe(1);
    expect(out.failedCount).toBe(0);
    expect(out.partialFailureError).toBeNull();
  });

  test('falls back to gclid_date_time_pair when orderId is omitted', async () => {
    setConfiguredEnv();
    process.env.GATE_GOOGLE_ADS_CONVERSION_ADJUSTMENTS = 'true';

    const uploadMock = jest.fn().mockResolvedValue({
      results: [{ gclid_date_time_pair: { gclid: 'Cj0KCQiA-test-gclid' }, adjustment_type: 'RETRACTION' }],
      partial_failure_error: null,
    });
    mockGetCustomer.mockReturnValue({
      conversionAdjustmentUploads: { uploadConversionAdjustments: uploadMock },
    });

    const out = await adjustments.retractConversion({
      gclid: 'Cj0KCQiA-test-gclid',
      conversionDateTime: '2026-11-20T14:00:00-05:00',
      adjustmentDateTime: '2026-11-28T18:00:00Z',
    });

    expect(uploadMock).toHaveBeenCalledWith({
      customer_id: '1234567890',
      partial_failure: true,
      validate_only: false,
      conversion_adjustments: [
        {
          conversion_action: 'customers/1234567890/conversionActions/987654321',
          adjustment_type: 'RETRACTION',
          adjustment_date_time: '2026-11-28 18:00:00+00:00',
          gclid_date_time_pair: {
            gclid: 'Cj0KCQiA-test-gclid',
            conversion_date_time: '2026-11-20 19:00:00+00:00',
          },
        },
      ],
    });
    expect(out.uploaded).toBe(true);
    expect(out.appliedCount).toBe(1);
  });

  test('reports validateOnly separately from applied uploads and derives failedCount when rows fail', async () => {
    setConfiguredEnv();
    process.env.GATE_GOOGLE_ADS_CONVERSION_ADJUSTMENTS = 'true';

    const uploadMock = jest.fn()
      .mockResolvedValueOnce({ results: [], partial_failure_error: null })
      .mockResolvedValueOnce({
        results: [],
        partial_failure_error: {
          code: 3,
          message: 'One row invalid',
          details: [
            {
              errors: [
                { location: { field_path_elements: [{ field_name: 'conversion_adjustments', index: 1 }] } },
              ],
            },
          ],
        },
      })
      .mockResolvedValueOnce({
        // SDK decodes an empty protobuf result row with default adjustment_type='UNSPECIFIED'.
        results: [{ adjustment_type: 'UNSPECIFIED' }],
        partial_failure_error: { code: 3, message: 'CONVERSION_NOT_FOUND' },
      });
    mockGetCustomer.mockReturnValue({
      conversionAdjustmentUploads: { uploadConversionAdjustments: uploadMock },
    });

    const validatedOut = await adjustments.restateConversion({
      orderId: 'waves_completed_job:sr-404',
      adjustedValue: 1188,
      adjustmentDateTime: '2026-11-28T19:15:00Z',
      validateOnly: true,
    });
    expect(validatedOut.uploaded).toBe(false);
    expect(validatedOut.validated).toBe(true);
    expect(validatedOut.appliedCount).toBe(0);
    expect(validatedOut.failedCount).toBe(0);

    const partialValidateOut = await adjustments.uploadConversionAdjustments(
      [
        { adjustmentType: 'RETRACTION', orderId: 'waves_completed_job:ok', adjustmentDateTime: '2026-11-28T19:15:00Z' },
        { adjustmentType: 'RETRACTION', orderId: 'waves_completed_job:bad', adjustmentDateTime: '2026-11-28T19:15:00Z' },
      ],
      { validateOnly: true },
    );
    expect(partialValidateOut.uploaded).toBe(false);
    expect(partialValidateOut.validated).toBe(false);
    expect(partialValidateOut.count).toBe(2);
    expect(partialValidateOut.failedCount).toBe(1);

    const allFailedOut = await adjustments.restateConversion({
      orderId: 'waves_completed_job:sr-405',
      adjustedValue: 1188,
      adjustmentDateTime: '2026-11-28T19:15:00Z',
    });
    expect(allFailedOut.uploaded).toBe(false);
    expect(allFailedOut.validated).toBe(false);
    expect(allFailedOut.appliedCount).toBe(0);
    expect(allFailedOut.failedCount).toBe(1);
    expect(allFailedOut.partialFailureError).toEqual({ code: 3, message: 'CONVERSION_NOT_FOUND' });
  });

  test('prefers GOOGLE_ADS_DATA_MANAGER_CUSTOMER_ID to match data-manager.js destination account', async () => {
    setConfiguredEnv();
    process.env.GOOGLE_ADS_DATA_MANAGER_CUSTOMER_ID = '555-666-7777';

    const out = await adjustments.retractConversion({
      orderId: 'waves_completed_job:sr-dm-1',
      adjustmentDateTime: '2026-11-28T19:15:00Z',
    });

    expect(out.dryRun).toBe(true);
    expect(out.payload.customer_id).toBe('5556667777');
    expect(out.payload.conversion_adjustments[0].conversion_action).toBe(
      'customers/5556667777/conversionActions/987654321',
    );
  });

  test('treats explicit customerId with OAuth credentials as configured even when default env IDs are unset', async () => {
    process.env.GOOGLE_ADS_DEVELOPER_TOKEN = 'dev-tok';
    process.env.GOOGLE_ADS_CLIENT_ID = 'client-id';
    process.env.GOOGLE_ADS_CLIENT_SECRET = 'client-secret';
    process.env.GOOGLE_ADS_REFRESH_TOKEN = 'refresh-tok';

    const out = await adjustments.retractConversion({
      orderId: 'waves_completed_job:sr-explicit',
      customerId: '999-888-7777',
      conversionActionId: '123456',
      adjustmentDateTime: '2026-11-28T19:15:00Z',
    });

    expect(out.dryRun).toBe(true);
    expect(out.configured).toBe(true);
    expect(out.payload.customer_id).toBe('9998887777');
    expect(out.payload.conversion_adjustments[0].conversion_action).toBe(
      'customers/9998887777/conversionActions/123456',
    );
  });

  test('returns not_configured when gate is ON but credentials are missing', async () => {
    process.env.GATE_GOOGLE_ADS_CONVERSION_ADJUSTMENTS = 'true';

    const out = await adjustments.retractConversion({
      orderId: 'waves_completed_job:sr-505',
      conversionAction: 'customers/1234567890/conversionActions/987654321',
      adjustmentDateTime: '2026-11-28T19:15:00Z',
    });

    expect(out.uploaded).toBe(false);
    expect(out.reason).toBe('not_configured');
    expect(out.configured).toBe(false);
    expect(out.payload.customer_id).toBe('1234567890');
    expect(mockGetCustomer).not.toHaveBeenCalled();
  });

  test('decodes protobuf-encoded GoogleAdsFailure details on validateOnly partial failure', async () => {
    setConfiguredEnv();
    process.env.GATE_GOOGLE_ADS_CONVERSION_ADJUSTMENTS = 'true';
    const { errors: googleAdsErrors } = require('google-ads-api');
    const encodedFailure = googleAdsErrors.GoogleAdsFailure.encode({
      errors: [
        {
          message: 'Conversion not found',
          location: {
            field_path_elements: [{ field_name: 'conversion_adjustments', index: 1 }],
          },
        },
      ],
    }).finish();

    const uploadMock = jest.fn().mockResolvedValue({
      results: [],
      partial_failure_error: {
        code: 3,
        message: 'Partial failure',
        details: [{ value: Buffer.from(encodedFailure) }],
      },
    });
    mockGetCustomer.mockReturnValue({
      conversionAdjustmentUploads: { uploadConversionAdjustments: uploadMock },
    });

    const out = await adjustments.uploadConversionAdjustments(
      [
        { adjustmentType: 'RETRACTION', orderId: 'waves_completed_job:ok', adjustmentDateTime: '2026-11-28T19:15:00Z' },
        { adjustmentType: 'RETRACTION', orderId: 'waves_completed_job:bad', adjustmentDateTime: '2026-11-28T19:15:00Z' },
      ],
      { validateOnly: true },
    );

    expect(out.validated).toBe(false);
    expect(out.count).toBe(2);
    expect(out.failedCount).toBe(1);
  });

  test('validates bad inputs cleanly', async () => {
    setConfiguredEnv();

    await expect(adjustments.uploadConversionAdjustments([])).rejects.toMatchObject({ statusCode: 400 });
    await expect(adjustments.uploadConversionAdjustments([
      { adjustmentType: 'ENHANCEMENT', orderId: 'x' },
    ])).rejects.toMatchObject({ statusCode: 400 });
    await expect(adjustments.retractConversion({})).rejects.toMatchObject({ statusCode: 400 });
    await expect(adjustments.restateConversion({ orderId: 'x', adjustedValue: 0, adjustmentDateTime: '2026-11-28T15:30:00Z' })).rejects.toMatchObject({ statusCode: 400 });
    await expect(adjustments.restateConversion({ orderId: 'x', adjustedValue: 0.001, adjustmentDateTime: '2026-11-28T15:30:00Z' })).rejects.toMatchObject({ statusCode: 400 });
    await expect(adjustments.restateConversion({ orderId: 'x', adjustedValue: true, adjustmentDateTime: '2026-11-28T15:30:00Z' })).rejects.toMatchObject({ statusCode: 400 });
    await expect(adjustments.restateConversion({ orderId: 'x', adjustedValue: 500 })).rejects.toMatchObject({ statusCode: 400 });
    await expect(adjustments.uploadConversionAdjustments([
      { adjustmentType: 'RETRACTION', orderId: 'x', customerId: '1111111111', adjustmentDateTime: '2026-11-28T15:30:00Z' },
      { adjustmentType: 'RETRACTION', orderId: 'y', customerId: '2222222222', adjustmentDateTime: '2026-11-28T15:30:00Z' },
    ])).rejects.toMatchObject({ statusCode: 400 });
    await expect(adjustments.uploadConversionAdjustments([
      { adjustmentType: 'RETRACTION', orderId: 'x', adjustedValue: 100 },
    ])).rejects.toMatchObject({ statusCode: 400 });
    await expect(adjustments.retractConversion({
      orderId: 'x',
      adjustmentDateTime: 'not-a-date',
    })).rejects.toMatchObject({ statusCode: 400 });
    await expect(adjustments.retractConversion({
      orderId: 'x',
      adjustmentDateTime: '2026-11-28T15:30:00',
    })).rejects.toMatchObject({ statusCode: 400 });
  });

  test('wraps GoogleAdsFailure errors cleanly as 502', async () => {
    setConfiguredEnv();
    process.env.GATE_GOOGLE_ADS_CONVERSION_ADJUSTMENTS = 'true';
    mockGetCustomer.mockReturnValue({
      conversionAdjustmentUploads: {
        uploadConversionAdjustments: jest.fn().mockRejectedValue({
          errors: [{ message: 'CONVERSION_NOT_FOUND' }],
        }),
      },
    });

    await expect(adjustments.retractConversion({
      orderId: 'waves_completed_job:missing',
      adjustmentDateTime: '2026-11-28T20:00:00Z',
    })).rejects.toMatchObject({
      statusCode: 502,
      message: expect.stringContaining('CONVERSION_NOT_FOUND'),
    });
  });
});
