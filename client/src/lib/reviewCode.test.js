// @vitest-environment jsdom
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { REVIEW_CODE_URL, REVIEW_OFFICES, currentReviewCodeUrl, reviewCodeUrl } from './reviewCode';

const { WAVES_LOCATIONS } = createRequire(import.meta.url)('../../../server/config/locations.js');

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('review code for the nearest office', () => {
  it('knows the same offices and positions as the server', () => {
    expect(REVIEW_OFFICES).toEqual(WAVES_LOCATIONS.map(({ id, latitude, longitude }) => ({ id, latitude, longitude })));
  });

  it.each(REVIEW_OFFICES)('names $id when the phone is at that office', ({ id, latitude, longitude }) => {
    expect(reviewCodeUrl({ latitude, longitude, accuracy: 30 })).toBe(`${REVIEW_CODE_URL}?office=${id}`);
  });

  it('names no office when the phone is far away, the fix is rough, or there is none', () => {
    expect(reviewCodeUrl({ latitude: 27.95, longitude: -82.46, accuracy: 30 })).toBe(REVIEW_CODE_URL); // Tampa
    expect(reviewCodeUrl({ latitude: 27.5698, longitude: -82.4265, accuracy: 20000 })).toBe(REVIEW_CODE_URL);
    expect(reviewCodeUrl({ latitude: 27.5698, longitude: -82.4265 })).toBe(REVIEW_CODE_URL);
    expect(reviewCodeUrl(undefined)).toBe(REVIEW_CODE_URL);
  });

  it('shows the plain code when the phone refuses, has no location, or never answers', async () => {
    vi.stubGlobal('navigator', { geolocation: { getCurrentPosition: (_ok, no) => no(new Error('denied')) } });
    expect(await currentReviewCodeUrl()).toBe(REVIEW_CODE_URL);
    vi.stubGlobal('navigator', {});
    expect(await currentReviewCodeUrl()).toBe(REVIEW_CODE_URL);
    vi.useFakeTimers();
    vi.stubGlobal('navigator', { geolocation: { getCurrentPosition: () => {} } });
    const waiting = currentReviewCodeUrl();
    await vi.advanceTimersByTimeAsync(4000);
    expect(await waiting).toBe(REVIEW_CODE_URL);
  });
});
