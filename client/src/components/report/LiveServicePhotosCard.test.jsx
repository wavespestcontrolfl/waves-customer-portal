// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import LiveServicePhotosCard, { BottomFieldPhotosCard, shouldLiftServicePhotos } from './LiveServicePhotosCard';

afterEach(cleanup);

const SAMPLE_PHOTOS = [
  { id: 'p1', url: 'https://example.com/1.jpg', caption: 'Ants activity — Lanai / patio' },
  { id: 'p2', url: 'https://example.com/2.jpg', caption: 'Exterior perimeter treated' },
];

describe('LiveServicePhotosCard & BottomFieldPhotosCard', () => {
  test('lifts attached non-lawn photos once on live web reports and suppresses the bottom gallery', () => {
    const data = { serviceLine: 'pest', photos: SAMPLE_PHOTOS };
    expect(shouldLiftServicePhotos(data, 'live', false)).toBe(true);

    const { container } = render(
      <>
        <LiveServicePhotosCard data={data} mode="live" isLawnReport={false} />
        <BottomFieldPhotosCard data={data} mode="live" isLawnReport={false} />
      </>,
    );
    expect(screen.getByTestId('live-service-photos-card')).toBeTruthy();
    expect(screen.getByText("Photos from today's visit")).toBeTruthy();
    expect(screen.queryByText('Field photos')).toBeNull();
    expect(container.querySelectorAll('#photos')).toHaveLength(1);
    expect(screen.getByText('Ants activity — Lanai / patio')).toBeTruthy();
  });

  test('keeps PDF and static renders on the untouched bottom gallery', () => {
    const data = { serviceLine: 'pest', photos: SAMPLE_PHOTOS };
    expect(shouldLiftServicePhotos(data, 'pdf', false)).toBe(false);
    expect(shouldLiftServicePhotos(data, 'static', false)).toBe(false);

    const { container } = render(
      <>
        <LiveServicePhotosCard data={data} mode="pdf" isLawnReport={false} />
        <BottomFieldPhotosCard data={data} mode="pdf" isLawnReport={false} />
      </>,
    );
    expect(screen.queryByTestId('live-service-photos-card')).toBeNull();
    expect(screen.getByText('Field photos')).toBeTruthy();
    expect(container.querySelectorAll('#photos')).toHaveLength(1);
  });

  test('does not lift or duplicate when reportV2, rodentReportRefresh, or assessed lawn already owns photos', () => {
    expect(shouldLiftServicePhotos({ serviceLine: 'lawn', reportV2: {}, photos: SAMPLE_PHOTOS }, 'live', true)).toBe(false);
    expect(shouldLiftServicePhotos({ serviceLine: 'rodent', rodentReportRefresh: true, photos: SAMPLE_PHOTOS }, 'live', false)).toBe(false);
    expect(shouldLiftServicePhotos({ serviceLine: 'lawn', photos: SAMPLE_PHOTOS }, 'live', true)).toBe(false);
  });
});
