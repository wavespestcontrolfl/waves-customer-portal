// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PestPhotoStrip, PestPhotoThumb } from './PestPhotos';

const OURS = { id: 'ours', caption: null, photoUrl: 'https://photos.example/ours.jpg' };
const LIBRARY = { id: 'pic/1', caption: 'Pale legs', closeRelative: 'White-footed ant', author: 'Lee Sample', license: 'CC BY 4.0', licenseUrl: 'https://license.example/by', source: 'https://source.example/1' };
const picture = () => ({ ok: true, blob: async () => new Blob(['x']) });

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => picture()));
  URL.createObjectURL = vi.fn(() => 'blob:picture');
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('shows our own picture from its address, with no request and no credit', () => {
  const { container } = render(<><PestPhotoThumb photo={OURS} /><PestPhotoStrip photos={[OURS]} name="Ghost Ant" /></>);
  expect([...container.querySelectorAll('img')].map((img) => img.getAttribute('src'))).toEqual([OURS.photoUrl, OURS.photoUrl]);
  expect(fetch).not.toHaveBeenCalled();
  expect(screen.queryByText(/Photo:/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Enlarge photo: Ghost Ant' }));
  expect(screen.getByRole('dialog')).toBeVisible();
});

it('asks for a library picture, and gives its credit, its license and the relative it shows', async () => {
  const { container } = render(<PestPhotoStrip photos={[LIBRARY]} name="Ghost Ant" />);
  expect(await screen.findByRole('button', { name: 'Enlarge photo: Ghost Ant. Pale legs' })).toBeEnabled();
  expect(fetch.mock.calls[0][0]).toMatch(/\/api\/tech\/knowledge\/species-photos\/pic%2F1$/);
  expect(container.querySelector('img')).toHaveAttribute('src', 'blob:picture');
  expect(screen.getByText('Photo: Lee Sample. Resized.')).toBeVisible();
  expect(screen.getByText('Close relative shown: White-footed ant')).toBeVisible();
  expect(screen.getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')])).toEqual([['CC BY 4.0', LIBRARY.licenseUrl], ['Source', LIBRARY.source]]);
});

it('says when a picture was made by AI, with no credit or links', async () => {
  render(<PestPhotoStrip photos={[{ id: 'ai-1', caption: 'Tan stems on a high spot', aiMade: true }]} name="Mower Scalping" />);
  expect(await screen.findByRole('button', { name: /^Enlarge photo/ })).toBeEnabled();
  expect(screen.getByText('AI picture, not a real case.')).toBeVisible();
  expect(screen.queryByText(/Photo:/)).toBeNull();
  expect(screen.queryAllByRole('link')).toEqual([]);
});

it('tries a picture again when it is tapped after a failed load', async () => {
  fetch.mockRejectedValueOnce(new Error('offline'));
  render(<PestPhotoStrip photos={[LIBRARY]} name="Ghost Ant" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Photo did not load. Tap to try again.' }));
  await waitFor(() => expect(screen.getByRole('button', { name: /^Enlarge photo/ })).toBeEnabled());
  expect(fetch).toHaveBeenCalledTimes(2);
});
