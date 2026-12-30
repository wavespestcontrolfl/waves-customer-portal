// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import ProductPhoto, { ProductPhotoById } from './ProductPhoto';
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

test('a tap shows the picture large; a tap, Close or Escape goes back, and the row under it never hears it', () => {
  const row = vi.fn();
  render(<div onClick={row}><ProductPhoto url="https://signed.example/a" size={40} enlarge="Arena 50 WDG" /></div>);
  const thumb = screen.getByRole('button', { name: 'Enlarge picture of Arena 50 WDG' });
  const ways = [
    () => fireEvent.click(screen.getByRole('dialog', { name: 'Arena 50 WDG' })),
    () => fireEvent.click(screen.getByRole('button', { name: 'Close' })),
    () => fireEvent.keyDown(document, { key: 'Escape' }),
  ];
  for (const goBack of ways) {
    fireEvent.click(thumb);
    expect(screen.getByRole('img', { name: 'Arena 50 WDG' }).getAttribute('src')).toBe('https://signed.example/a');
    goBack();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(thumb);
  }
  expect(row).not.toHaveBeenCalled();
});

test('without a name to show it stays a plain picture, safe inside a button', () => {
  render(<ProductPhoto url="https://signed.example/a" size={40} />);
  expect(screen.queryByRole('button')).toBeNull();
});

test('enlarging asks for the large picture and shows the small one until it comes, or if it never does', async () => {
  const small = 'data:image/webp;base64,c21hbGw=#acelepryn';
  const shown = () => screen.getByRole('img', { name: 'Acelepryn' }).getAttribute('src');
  fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ photo: 'data:image/webp;base64,bGFyZ2U=' }) });
  render(<ProductPhoto url={small} size={40} enlarge="Acelepryn" />);
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Enlarge picture of Acelepryn' }));
  expect(shown()).toBe(small);
  await waitFor(() => expect(shown()).toBe('data:image/webp;base64,bGFyZ2U='));
  expect(String(fetch.mock.calls[0][0])).toContain('/admin/inventory/photos?large=acelepryn');
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  fetch.mockRejectedValueOnce(new Error('offline'));
  fireEvent.click(screen.getByRole('button', { name: 'Enlarge picture of Acelepryn' }));
  await act(async () => {});
  expect(shown()).toBe(small);
});

test('nothing white is drawn behind a product, and it opens on white like its large picture', () => {
  render(<ProductPhoto url="https://signed.example/a" size={40} enlarge="Arena 50 WDG" />);
  const thumb = screen.getByRole('button', { name: 'Enlarge picture of Arena 50 WDG' });
  const picture = thumb.querySelector('img');
  expect(picture).toHaveProperty('style.background', '');
  expect(picture.className).toContain('product-photo');
  fireEvent.click(thumb);
  expect(screen.getByRole('dialog', { name: 'Arena 50 WDG' }).style.background).toBe('rgb(255, 255, 255)');
});
