// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import RainRadar from './RainRadar';

let layers;
const map = { overlayMapTypes: { push: (layer) => layers.push(layer), removeAt: (at) => layers.splice(at, 1), getArray: () => layers } };
const press = () => fireEvent.click(screen.getByRole('button', { name: 'Rain' }));
const tile = () => layers[0].getTile({ x: 138, y: 215 }, 9, document);
const fail = (image) => act(() => { image.onerror(); });

beforeEach(() => {
  layers = [];
  vi.useFakeTimers({ now: new Date('2026-12-28T15:00:00Z') });
  vi.stubGlobal('google', { maps: { Size: class {} } });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it('is off until Rain is pressed, and off again when it is pressed again', () => {
  render(<RainRadar map={map} />);
  expect(layers).toHaveLength(0);
  press();
  expect(layers).toHaveLength(1);
  expect(tile().src).toContain('/nexrad-n0q-900913/9/138/215.png');
  expect(screen.getByRole('button', { name: 'Rain' })).toHaveAttribute('aria-pressed', 'true');
  press();
  expect(layers).toHaveLength(0);
});

it('takes the new picture every five minutes, in place of the old one', () => {
  render(<RainRadar map={map} />);
  press();
  const first = tile().src;
  act(() => { vi.advanceTimersByTime(4 * 60000); });
  expect(tile().src).toBe(first);
  act(() => { vi.advanceTimersByTime(60000); });
  expect(layers).toHaveLength(1);
  expect(tile().src).not.toBe(first);
});

it('says so when the radar does not load, takes it off the map, and tries again when pressed', () => {
  render(<RainRadar map={map} />);
  press();
  const image = tile();
  const first = image.src;
  fail(image);
  // One miss is asked for again before anything is said.
  expect(image.src).not.toBe(first);
  expect(screen.queryByRole('alert')).toBeNull();
  fail(image);
  expect(screen.getByRole('alert')).toHaveTextContent('The radar did not load.');
  expect(layers).toHaveLength(0);
  press();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(layers).toHaveLength(1);
});

it('says nothing about a picture that fails after Rain is off', () => {
  render(<RainRadar map={map} />);
  press();
  const image = tile();
  fail(image);
  press();
  fail(image);
  expect(screen.queryByRole('alert')).toBeNull();
});
