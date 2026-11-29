const { parseEnRoutePhoneLocation } = require('../routes/tech-track').__private;

describe('tech-track parseEnRoutePhoneLocation', () => {
  test('accepts valid coordinates with optional accuracy and capturedAt', () => {
    expect(parseEnRoutePhoneLocation({
      lat: 27.45,
      lng: -82.41,
      accuracyMeters: 24,
      capturedAt: '2026-11-29T10:00:00.000Z',
    })).toEqual({
      lat: 27.45,
      lng: -82.41,
      accuracyMeters: 24,
      capturedAt: '2026-11-29T10:00:00.000Z',
    });

    expect(parseEnRoutePhoneLocation({ lat: '27.45', lng: '-82.41' })).toEqual({
      lat: 27.45,
      lng: -82.41,
    });
  });

  test('rejects missing, non-object, out-of-range, null-island, or coarse coordinates', () => {
    expect(parseEnRoutePhoneLocation(null)).toBeNull();
    expect(parseEnRoutePhoneLocation('27.45,-82.41')).toBeNull();
    expect(parseEnRoutePhoneLocation([27.45, -82.41])).toBeNull();
    expect(parseEnRoutePhoneLocation({ lat: 0, lng: 0 })).toBeNull();
    expect(parseEnRoutePhoneLocation({ lat: 95, lng: -82.41 })).toBeNull();
    expect(parseEnRoutePhoneLocation({ lat: 27.45, lng: -190 })).toBeNull();
    expect(parseEnRoutePhoneLocation({ lat: 27.45, lng: -82.41, accuracyMeters: 1500 })).toBeNull();
    expect(parseEnRoutePhoneLocation({ lat: 27.45, lng: -82.41, accuracyMeters: -5 })).toBeNull();
    expect(parseEnRoutePhoneLocation({ lat: 27.45, lng: -82.41, accuracyMeters: 'bad' })).toBeNull();
  });
});
