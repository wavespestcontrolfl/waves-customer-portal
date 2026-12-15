'use strict';

const { evaluateRainAfterTreatment } = require('../services/rain-after-treatment-proof');
const { RAINFAST_WATCH_LINE } = require('../services/service-report/lawn-rainfast-watch');

describe('rain-after-treatment-proof', () => {
  const products = [{ product_id: 'prod-1', product_name: 'Liquid Barrier' }];
  const frozenFacts = { 'prod-1': { name: 'Liquid Barrier', rainfastMinutes: 180 } };
  const baseArgs = {
    products,
    frozenFacts,
    completedAt: '2026-12-10T14:00:00.000Z',
    now: '2026-12-10T20:00:00.000Z',
    latitude: 27.3364,
    longitude: -82.5307,
  };

  test('flags rain_before_cure for office review using RAINFAST_WATCH_LINE and NEVER promises a free retreat', async () => {
    const fetchForecast = jest.fn(async () => ({
      status: 'ok',
      precipitationInTotalExact: 0.42,
      fetchedAt: '2026-12-10T19:00:00.000Z',
    }));
    const res = await evaluateRainAfterTreatment({ ...baseArgs, fetchForecast });
    expect(res).toMatchObject({
      status: 'rain_before_cure',
      needsOfficeReview: true,
      promiseFreeRetreat: false,
      customerNote: RAINFAST_WATCH_LINE,
    });
    expect(res.breaches).toHaveLength(1);
    expect(res.customerNote).not.toMatch(/free|re-?treat|return visit/i);
  });

  test('returns cured_before_rain when settled weather confirms < 0.25 in during rainfast window', async () => {
    const fetchForecast = jest.fn(async () => ({
      status: 'ok',
      precipitationInTotalExact: 0.05,
      fetchedAt: '2026-12-10T19:00:00.000Z',
    }));
    const res = await evaluateRainAfterTreatment({ ...baseArgs, fetchForecast });
    expect(res).toMatchObject({
      status: 'cured_before_rain',
      needsOfficeReview: false,
      promiseFreeRetreat: false,
    });
  });

  test('fails closed to unknown + needsOfficeReview when product rainfast, coordinates, or weather data are missing', async () => {
    expect(await evaluateRainAfterTreatment({ ...baseArgs, frozenFacts: null })).toMatchObject({
      status: 'unknown',
      reason: 'unknown_product_rainfast',
      needsOfficeReview: true,
      promiseFreeRetreat: false,
    });
    expect(await evaluateRainAfterTreatment({ ...baseArgs, latitude: null })).toMatchObject({
      status: 'unknown',
      reason: 'missing_coordinates',
      needsOfficeReview: true,
      promiseFreeRetreat: false,
    });
    const fetchForecast = jest.fn(async () => ({ status: 'error' }));
    expect(await evaluateRainAfterTreatment({ ...baseArgs, fetchForecast })).toMatchObject({
      status: 'unknown',
      reason: 'weather_unreadable',
      needsOfficeReview: true,
      promiseFreeRetreat: false,
    });
  });
});
