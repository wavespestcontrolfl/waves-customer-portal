// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureEnRoutePhoneLocation, formatEnRouteGeoPosition } from './TechHomePage';

describe('TechHomePage en-route phone GPS fallback capture', () => {
  const origGeo = navigator.geolocation;

  afterEach(() => {
    vi.useRealTimers();
    if (origGeo === undefined) {
      delete navigator.geolocation;
    } else {
      Object.defineProperty(navigator, 'geolocation', {
        configurable: true,
        writable: true,
        value: origGeo,
      });
    }
  });

  it('formats valid coordinates and drops coarse or null-island readings', () => {
    const ts = Date.parse('2026-11-29T10:00:00.000Z');
    expect(formatEnRouteGeoPosition({
      coords: { latitude: 27.45, longitude: -82.41, accuracy: 22.4 },
      timestamp: ts,
    })).toEqual({
      lat: 27.45,
      lng: -82.41,
      accuracyMeters: 22,
      capturedAt: '2026-11-29T10:00:00.000Z',
    });

    expect(formatEnRouteGeoPosition({
      coords: { latitude: 27.45, longitude: -82.41, accuracy: 2500 },
      timestamp: ts,
    })).toBeNull();

    expect(formatEnRouteGeoPosition({
      coords: { latitude: 0, longitude: 0, accuracy: 10 },
      timestamp: ts,
    })).toBeNull();
  });

  it('resolves phone location when geolocation succeeds and null on error or missing API', async () => {
    delete navigator.geolocation;
    await expect(captureEnRoutePhoneLocation()).resolves.toBeNull();

    Object.defineProperty(navigator, 'geolocation', {
      configurable: true,
      writable: true,
      value: {
        getCurrentPosition: (success) => success({
          coords: { latitude: 27.45, longitude: -82.41, accuracy: 18 },
          timestamp: Date.parse('2026-11-29T10:00:00.000Z'),
        }),
      },
    });
    await expect(captureEnRoutePhoneLocation()).resolves.toEqual({
      lat: 27.45,
      lng: -82.41,
      accuracyMeters: 18,
      capturedAt: '2026-11-29T10:00:00.000Z',
    });

    Object.defineProperty(navigator, 'geolocation', {
      configurable: true,
      writable: true,
      value: {
        getCurrentPosition: (_success, error) => error(new Error('denied')),
      },
    });
    await expect(captureEnRoutePhoneLocation()).resolves.toBeNull();
  });

  it('settles null at the hard deadline if the permission prompt hangs', async () => {
    vi.useFakeTimers();
    Object.defineProperty(navigator, 'geolocation', {
      configurable: true,
      writable: true,
      value: {
        getCurrentPosition: () => {},
      },
    });
    const pending = captureEnRoutePhoneLocation();
    vi.advanceTimersByTime(1500);
    await expect(pending).resolves.toBeNull();
  });
});
