// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const maps = vi.hoisted(() => ({ state: { isLoaded: true, loadError: null } }));
const at = (lat, lng) => ({ latLng: { lat: () => lat, lng: () => lng } });
vi.mock('@react-google-maps/api', () => ({
  useJsApiLoader: () => maps.state,
  GoogleMap: ({ center, onClick, children }) => <div><button type="button" onClick={() => onClick(at(1, 2))}>{`map ${center.lat}`}</button>{children}</div>,
  Marker: ({ onDragEnd }) => <button type="button" onClick={() => onDragEnd(at(3, 4))}>pin</button>,
}));

const POINT = { lat: 27.5, lng: -82.5 };
async function show(key, props) {
  vi.stubEnv('VITE_GOOGLE_MAPS_API_KEY', key);
  const { default: PinMap } = await import('./PinMap');
  const onPick = vi.fn();
  return { onPick, ...render(<PinMap point={POINT} onPick={onPick} {...props} />) };
}

beforeEach(() => { vi.resetModules(); maps.state = { isLoaded: true, loadError: null }; });
afterEach(() => { cleanup(); vi.unstubAllEnvs(); });

it('a tap on the map or a dragged pin picks the point', async () => {
  const { onPick } = await show('key');
  fireEvent.click(screen.getByText('map 27.5'));
  fireEvent.click(screen.getByText('pin'));
  expect(onPick.mock.calls).toEqual([[{ lat: 1, lng: 2 }], [{ lat: 3, lng: 4 }]]);
});

it('a new entrance starts over the service area, with no pin yet', async () => {
  await show('key', { point: null });
  expect(screen.getByText('map 27.4467')).toBeTruthy();
  expect(screen.queryByText('pin')).toBeNull();
});

it('with no map to show nothing stands there: the point is typed', async () => {
  maps.state = { isLoaded: false, loadError: new Error('blocked') };
  expect((await show('key')).container.innerHTML).toBe('');
  cleanup();
  expect((await show('')).container.innerHTML).toBe('');
});
