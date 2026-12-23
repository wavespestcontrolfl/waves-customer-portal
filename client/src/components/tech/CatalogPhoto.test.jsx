// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';

vi.mock('../../utils/admin-fetch', () => ({ adminFetch: vi.fn() }));

let CatalogPhoto;
let adminFetch;
beforeEach(async () => {
  vi.resetModules();
  ({ adminFetch } = await import('../../utils/admin-fetch'));
  adminFetch.mockReset();
  ({ default: CatalogPhoto } = await import('./CatalogPhoto'));
});
afterEach(cleanup);

test('every product shares one read, and one with no picture takes no room', async () => {
  adminFetch.mockResolvedValue({ photos: { taurus: 'data:image/webp;base64,AA' } });
  const { container } = render(<><CatalogPhoto productId="taurus" /><CatalogPhoto productId="unknown" /></>);
  await waitFor(() => expect(container.querySelectorAll('img')).toHaveLength(1));
  expect(container.querySelector('img').alt).toBe('');
  expect(adminFetch).toHaveBeenCalledTimes(1);
});

test('a failed read shows no picture and is asked again by the next sheet', async () => {
  adminFetch.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ photos: { taurus: 'data:image/webp;base64,AA' } });
  const first = render(<CatalogPhoto productId="taurus" />);
  await waitFor(() => expect(adminFetch).toHaveBeenCalledTimes(1));
  expect(first.container.querySelector('img')).toBeNull();
  first.unmount();
  const next = render(<CatalogPhoto productId="taurus" />);
  await waitFor(() => expect(next.container.querySelector('img')).toBeTruthy());
});
