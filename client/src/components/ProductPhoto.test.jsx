// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { ProductPhotoById } from './ProductPhoto';
import { forgetProductPhotos } from '../lib/productPhotos';

const reply = (photos) => ({ ok: true, json: async () => ({ photos }) });
beforeEach(() => { forgetProductPhotos(); vi.stubGlobal('fetch', vi.fn(async () => reply({ a: 'https://signed.example/a', b: 'https://signed.example/b' }))); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

test('many products share one read, and one without a picture takes no room', async () => {
  const { container } = render(<><ProductPhotoById productId="a" size={44} /><ProductPhotoById productId="b" size={44} /><ProductPhotoById productId="c" size={44} /></>);
  await waitFor(() => expect(container.querySelectorAll('img')).toHaveLength(2));
  expect(fetch).toHaveBeenCalledTimes(1);
});

test('a failed read shows nothing, and the next screen asks again', async () => {
  fetch.mockRejectedValueOnce(new Error('offline'));
  const { container, unmount } = render(<ProductPhotoById productId="a" size={44} />);
  await act(async () => {});
  expect(container.innerHTML).toBe('');
  unmount();
  const next = render(<ProductPhotoById productId="a" size={44} />);
  await waitFor(() => expect(next.container.querySelector('img')).not.toBeNull());
});
