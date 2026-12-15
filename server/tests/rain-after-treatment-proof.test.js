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

  test('returns cured_before_rain only when enclosing full slot window confirms < 0.25 in; off-hour edge rain fails closed to unknown', async () => {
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

    // Off-hour visit 12:30-15:30: inner whole hours 13:00-15:00 had 0.10 in (no breach),
    // but enclosing full slots 12:00-16:00 had 0.35 in -> cannot prove dry -> unknown + office review
    const offHourFetch = jest.fn(async ({ from, to }) => ({
      status: 'ok',
      precipitationInTotalExact: (to.getTime() - from.getTime()) > 3 * 3600000 ? 0.35 : 0.1,
      fetchedAt: '2026-12-10T19:00:00.000Z',
    }));
    const uncertain = await evaluateRainAfterTreatment({
      ...baseArgs,
      completedAt: '2026-12-10T12:30:00.000Z',
      fetchForecast: offHourFetch,
    });
    expect(uncertain).toMatchObject({
      status: 'unknown',
      reason: 'weather_unreadable',
      needsOfficeReview: true,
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
